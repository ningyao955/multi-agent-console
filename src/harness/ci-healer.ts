import crypto from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  CiHealAttemptRecord,
  CiHealPollResult,
  CiHealerConfig,
  CiHealerStatus,
} from "@/lib/harness/protocol";
import type { FetchLike } from "./llm-client";
import type { LocalKeyStore } from "./storage";
import { HARNESS_VERSION } from "./version";
import { prepareTaskWorkspace } from "./workspaces";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MIN_INTERVAL_SECONDS = 30;
const MAX_INTERVAL_SECONDS = 3600;
const MAX_STORED_RUN_IDS = 300;
const MAX_RECENT_ATTEMPTS = 40;

export const DEFAULT_CI_HEALER_CONFIG: CiHealerConfig = {
  enabled: false,
  projectId: "project-demo",
  repos: [],
  intervalSeconds: 180,
  maxAutoHealAttempts: 2,
  branchAllowlist: [],
};

interface PersistedCiHealerState {
  seenRunIds: number[];
  attemptsByBranch: Record<string, number>;
  recentAttempts: CiHealAttemptRecord[];
}

interface GitHubWorkflowRun {
  id?: number;
  name?: string;
  head_branch?: string;
  head_sha?: string;
  conclusion?: string | null;
  status?: string;
  html_url?: string;
  updated_at?: string;
}

interface GitHubWorkflowJob {
  id?: number;
  name?: string;
  conclusion?: string | null;
  steps?: Array<{
    name?: string;
    conclusion?: string | null;
    number?: number;
  }>;
}

export interface CiHealerOptions {
  dataDir: string;
  workspaceRoot?: string;
  keyStore: LocalKeyStore;
  fetchImpl?: FetchLike;
  githubApiBase?: string;
  env?: Record<string, string | undefined>;
  onHealTriggered?: (attempt: CiHealAttemptRecord, diagnosticPrompt: string) => Promise<void> | void;
  onEscalated?: (attempt: CiHealAttemptRecord) => Promise<void> | void;
}

function normalizeRepos(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");
    if (!REPO_PATTERN.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function normalizeBranches(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))];
}

function normalizeConfig(
  raw: Partial<CiHealerConfig> | null | undefined,
  base: CiHealerConfig = DEFAULT_CI_HEALER_CONFIG,
): CiHealerConfig {
  if (!raw || typeof raw !== "object") return { ...base, repos: [...base.repos], branchAllowlist: [...base.branchAllowlist] };
  const rawInterval = Number(raw.intervalSeconds);
  const intervalSeconds = Number.isFinite(rawInterval)
    ? Math.min(MAX_INTERVAL_SECONDS, Math.max(MIN_INTERVAL_SECONDS, Math.round(rawInterval)))
    : base.intervalSeconds;
  const rawMax = Number(raw.maxAutoHealAttempts);
  const maxAutoHealAttempts = Number.isFinite(rawMax)
    ? Math.min(5, Math.max(1, Math.round(rawMax)))
    : base.maxAutoHealAttempts;
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    projectId:
      typeof raw.projectId === "string" && raw.projectId.trim() ? raw.projectId.trim() : base.projectId,
    repos: raw.repos !== undefined ? normalizeRepos(raw.repos) : [...base.repos],
    intervalSeconds,
    maxAutoHealAttempts,
    branchAllowlist:
      raw.branchAllowlist !== undefined ? normalizeBranches(raw.branchAllowlist) : [...base.branchAllowlist],
  };
}

function redactSecret(text: string, secret: string | null | undefined): string {
  if (!secret || secret.length < 6) return text;
  return text.split(secret).join("[REDACTED]");
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
  await rename(tmp, filePath);
}

export class CiHealer {
  private readonly dataDir: string;
  private readonly workspaceRoot?: string;
  private readonly configPath: string;
  private readonly statePath: string;
  private readonly keyStore: LocalKeyStore;
  private readonly fetchImpl: FetchLike;
  private readonly apiBase: string;
  private readonly env?: Record<string, string | undefined>;
  private readonly onHealTriggered?: (
    attempt: CiHealAttemptRecord,
    diagnosticPrompt: string,
  ) => Promise<void> | void;
  private readonly onEscalated?: (attempt: CiHealAttemptRecord) => Promise<void> | void;

  private config: CiHealerConfig = { ...DEFAULT_CI_HEALER_CONFIG };
  private loaded = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<CiHealPollResult> | null = null;
  private lastPollAt?: string;
  private lastError: string | null = null;
  private totalPolls = 0;

  constructor(options: CiHealerOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.workspaceRoot = options.workspaceRoot ? path.resolve(options.workspaceRoot) : undefined;
    this.configPath = path.join(this.dataDir, "ci-healer.json");
    this.statePath = path.join(this.dataDir, "ci-healer-state.json");
    this.keyStore = options.keyStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBase = (options.githubApiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.env = options.env;
    this.onHealTriggered = options.onHealTriggered;
    this.onEscalated = options.onEscalated;
  }

  async loadConfig(): Promise<CiHealerConfig> {
    if (!this.loaded) {
      try {
        const raw = await readFile(this.configPath, "utf8");
        this.config = normalizeConfig(JSON.parse(raw) as Partial<CiHealerConfig>);
      } catch {
        this.config = { ...DEFAULT_CI_HEALER_CONFIG };
      }
      this.loaded = true;
    }
    return {
      ...this.config,
      repos: [...this.config.repos],
      branchAllowlist: [...this.config.branchAllowlist],
    };
  }

  async start(): Promise<void> {
    await this.loadConfig();
    this.rescheduleTimer();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private rescheduleTimer(): void {
    this.stop();
    if (!this.config.enabled || this.config.repos.length === 0) return;
    this.timer = setInterval(() => {
      void this.pollNow();
    }, this.config.intervalSeconds * 1000);
    this.timer.unref?.();
  }

  async updateConfig(patch: Partial<CiHealerConfig>): Promise<CiHealerStatus> {
    const current = await this.loadConfig();
    this.config = normalizeConfig(patch, current);
    await atomicWriteJson(this.configPath, this.config);
    this.rescheduleTimer();
    return this.getStatus();
  }

  private async resolveToken(): Promise<string | null> {
    const stored = await this.keyStore.getSecret("github");
    if (stored && stored.trim()) return stored.trim();
    const envToken = (this.env ?? process.env).GITHUB_TOKEN?.trim();
    return envToken || null;
  }

  private async readState(): Promise<PersistedCiHealerState> {
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedCiHealerState>;
      return {
        seenRunIds: Array.isArray(parsed.seenRunIds)
          ? parsed.seenRunIds.filter((v): v is number => typeof v === "number")
          : [],
        attemptsByBranch:
          parsed.attemptsByBranch && typeof parsed.attemptsByBranch === "object"
            ? { ...parsed.attemptsByBranch }
            : {},
        recentAttempts: Array.isArray(parsed.recentAttempts) ? parsed.recentAttempts : [],
      };
    } catch {
      return { seenRunIds: [], attemptsByBranch: {}, recentAttempts: [] };
    }
  }

  private async writeState(state: PersistedCiHealerState): Promise<void> {
    const bounded: PersistedCiHealerState = {
      seenRunIds: state.seenRunIds.slice(-MAX_STORED_RUN_IDS),
      attemptsByBranch: state.attemptsByBranch,
      recentAttempts: state.recentAttempts.slice(-MAX_RECENT_ATTEMPTS),
    };
    await atomicWriteJson(this.statePath, bounded);
  }

  async resetAttempts(branchKey?: string): Promise<CiHealerStatus> {
    const state = await this.readState();
    if (branchKey && branchKey.trim()) {
      delete state.attemptsByBranch[branchKey.trim()];
    } else {
      state.attemptsByBranch = {};
    }
    await this.writeState(state);
    return this.getStatus();
  }

  async getStatus(): Promise<CiHealerStatus> {
    const [config, token, state] = await Promise.all([
      this.loadConfig(),
      this.resolveToken(),
      this.readState(),
    ]);
    return {
      config,
      running: this.timer !== null,
      tokenPresent: Boolean(token),
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      totalPolls: this.totalPolls,
      attemptsByBranch: { ...state.attemptsByBranch },
      recentAttempts: [...state.recentAttempts].reverse(),
    };
  }

  async pollNow(): Promise<CiHealPollResult> {
    if (this.inFlight) return this.inFlight;
    const run = this.executePoll().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async fetchFailureDiagnosis(
    repo: string,
    runId: number,
    headers: Record<string, string>,
    token: string | null,
  ): Promise<string> {
    try {
      const jobsUrl = `${this.apiBase}/repos/${repo}/actions/runs/${runId}/jobs?per_page=10`;
      const res = await this.fetchImpl(jobsUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        return `Workflow run #${runId} 失败（未能拉取 jobs 明细，HTTP ${res.status}）`;
      }
      const data = (await res.json()) as { jobs?: GitHubWorkflowJob[] };
      const failedJobs = (data.jobs ?? []).filter(
        (job) => job.conclusion === "failure" || job.conclusion === "timed_out",
      );
      if (failedJobs.length === 0) {
        return `Workflow run #${runId} 失败`;
      }
      const parts: string[] = [];
      for (const job of failedJobs.slice(0, 3)) {
        const failedSteps = (job.steps ?? [])
          .filter((s) => s.conclusion === "failure")
          .map((s) => s.name || `step #${s.number ?? "?"}`);
        let logExcerpt = "";
        if (typeof job.id === "number") {
          try {
            const logRes = await this.fetchImpl(
              `${this.apiBase}/repos/${repo}/actions/jobs/${job.id}/logs`,
              { method: "GET", headers, signal: AbortSignal.timeout(10_000) },
            );
            if (logRes.ok) {
              const rawLog = redactSecret(await logRes.text(), token);
              const tail = rawLog.trim().slice(-1000);
              if (tail) logExcerpt = `\n日志尾部：\n${tail}`;
            }
          } catch {
            // Optional log tail fetch; continue with job/step diagnosis
          }
        }
        parts.push(
          `Job「${job.name ?? job.id}」失败${
            failedSteps.length > 0 ? `（失败步骤：${failedSteps.join(" / ")}）` : ""
          }${logExcerpt}`,
        );
      }
      return redactSecret(parts.join("\n"), token).slice(0, 2400);
    } catch (error) {
      const msg = redactSecret(error instanceof Error ? error.message : String(error), token);
      return `Workflow run #${runId} 失败（诊断拉取异常：${msg}）`;
    }
  }

  private async executePoll(): Promise<CiHealPollResult> {
    const config = await this.loadConfig();
    const token = await this.resolveToken();
    const state = await this.readState();
    const seenSet = new Set(state.seenRunIds);
    const polledAt = new Date().toISOString();

    let failedRunsFound = 0;
    let healsTriggered = 0;
    let escalatedCount = 0;
    const errors: string[] = [];

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": `yishitang-ci-healer/${HARNESS_VERSION}`,
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    for (const repo of config.repos) {
      try {
        const runsUrl = `${this.apiBase}/repos/${repo}/actions/runs?status=failure&per_page=10`;
        const res = await this.fetchImpl(runsUrl, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          errors.push(`${repo} actions/runs HTTP ${res.status}`);
          continue;
        }
        const payload = (await res.json()) as { workflow_runs?: GitHubWorkflowRun[] };
        const runs = Array.isArray(payload.workflow_runs) ? payload.workflow_runs : [];

        for (const run of runs) {
          const runId = typeof run.id === "number" ? run.id : null;
          if (!runId || seenSet.has(runId)) continue;
          const branch = (run.head_branch || "main").trim();
          if (
            config.branchAllowlist.length > 0 &&
            !config.branchAllowlist.includes(branch)
          ) {
            continue;
          }

          failedRunsFound += 1;
          seenSet.add(runId);
          state.seenRunIds.push(runId);

          const branchKey = `${repo}:${branch}`;
          const prevAttempts = state.attemptsByBranch[branchKey] ?? 0;
          const failureSummary = await this.fetchFailureDiagnosis(repo, runId, headers, token);
          const workflowName = (run.name || "CI").trim();
          const headSha = (run.head_sha || "").slice(0, 12);

          if (prevAttempts >= config.maxAutoHealAttempts) {
            escalatedCount += 1;
            const escalated: CiHealAttemptRecord = {
              id: `cih-${crypto.randomUUID().slice(0, 8)}`,
              repo,
              runId,
              workflowName,
              branch,
              headSha,
              attemptNumber: prevAttempts,
              maxAttempts: config.maxAutoHealAttempts,
              status: "escalated",
              failureSummary: `已达自动自愈上限（${prevAttempts}/${config.maxAutoHealAttempts}），停止自动重试并升级人工处理。\n${failureSummary}`,
              at: polledAt,
            };
            state.recentAttempts.push(escalated);
            if (this.onEscalated) {
              await this.onEscalated(escalated);
            }
            continue;
          }

          const attemptNumber = prevAttempts + 1;
          state.attemptsByBranch[branchKey] = attemptNumber;

          let workspaceDir: string | undefined;
          let workspaceBranch: string | undefined;
          if (this.workspaceRoot) {
            const ws = await prepareTaskWorkspace({
              dataDir: this.dataDir,
              taskId: `ci-heal-${runId}`,
              sourceWorkspaceRoot: this.workspaceRoot,
              branchPrefix: "yishitang/ci-heal",
            });
            workspaceDir = ws.workspaceDir;
            workspaceBranch = ws.branchName;
          }

          const record: CiHealAttemptRecord = {
            id: `cih-${crypto.randomUUID().slice(0, 8)}`,
            repo,
            runId,
            workflowName,
            branch,
            headSha,
            attemptNumber,
            maxAttempts: config.maxAutoHealAttempts,
            status: "dispatched",
            failureSummary,
            workspaceDir,
            workspaceBranch,
            at: polledAt,
          };
          state.recentAttempts.push(record);
          healsTriggered += 1;

          const diagnosticPrompt = [
            `[CI 自动诊断与自愈 第 ${attemptNumber}/${config.maxAutoHealAttempts} 轮]`,
            `仓库：${repo} · 分支：${branch} · 提交：${headSha || "HEAD"} · Workflow：${workflowName} (#${runId})`,
            `失败诊断：\n${failureSummary}`,
            "请按闭环步骤处理：1) 定位根因；2) 在隔离工作区修改代码；3) 运行本地测试确认通过；4) 汇总修改内容，推送前提交批阅。",
          ].join("\n\n");

          if (this.onHealTriggered) {
            await this.onHealTriggered(record, diagnosticPrompt);
          }
        }
      } catch (error) {
        const msg = redactSecret(error instanceof Error ? error.message : String(error), token);
        errors.push(`${repo} CI 轮询异常：${msg}`);
      }
    }

    await this.writeState(state);
    this.totalPolls += 1;
    this.lastPollAt = polledAt;
    this.lastError = errors.length > 0 ? errors.join("；").slice(0, 300) : null;

    return {
      polledAt,
      reposChecked: config.repos.length,
      failedRunsFound,
      healsTriggered,
      escalatedCount,
      errors,
      status: await this.getStatus(),
    };
  }
}
