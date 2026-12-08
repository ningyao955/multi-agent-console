import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  GitHubPollRunResult,
  GitHubPollerConfig,
  GitHubPollerStatus,
  IntakeEventInput,
  IntakeProcessResult,
} from "@/lib/harness/protocol";
import type { IntakeManager } from "./intake";
import type { FetchLike } from "./llm-client";
import type { LocalKeyStore } from "./storage";
import { HARNESS_VERSION } from "./version";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_SEEN_IDS = 500;
const MIN_INTERVAL_SECONDS = 30;
const MAX_INTERVAL_SECONDS = 3600;

export const DEFAULT_GITHUB_POLLER_CONFIG: GitHubPollerConfig = {
  enabled: false,
  projectId: "project-demo",
  repos: [],
  intervalSeconds: 120,
  includeIssues: true,
  includePullRequests: true,
  includeComments: true,
};

interface PollerCursorState {
  sinceByRepo: Record<string, string>;
  seenIds: string[];
}

interface GitHubIssueItem {
  number?: number;
  title?: string;
  body?: string | null;
  updated_at?: string;
  created_at?: string;
  user?: { login?: string } | null;
  labels?: Array<{ name?: string } | string>;
  pull_request?: Record<string, unknown>;
}

interface GitHubCommentItem {
  id?: number | string;
  body?: string | null;
  issue_url?: string;
  updated_at?: string;
  created_at?: string;
  user?: { login?: string } | null;
}

export interface GitHubPollerOptions {
  dataDir: string;
  intake: IntakeManager;
  keyStore: LocalKeyStore;
  fetchImpl?: FetchLike;
  githubApiBase?: string;
  env?: Record<string, string | undefined>;
  onProcessed?: (result: IntakeProcessResult, event: IntakeEventInput) => Promise<void> | void;
}

function normalizeRepos(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    if (!REPO_PATTERN.test(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function normalizeConfig(raw: Partial<GitHubPollerConfig> | null | undefined): GitHubPollerConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_GITHUB_POLLER_CONFIG };
  const rawInterval = Number(raw.intervalSeconds);
  const intervalSeconds = Number.isFinite(rawInterval)
    ? Math.min(MAX_INTERVAL_SECONDS, Math.max(MIN_INTERVAL_SECONDS, Math.round(rawInterval)))
    : DEFAULT_GITHUB_POLLER_CONFIG.intervalSeconds;

  return {
    enabled: raw.enabled === true,
    projectId:
      typeof raw.projectId === "string" && raw.projectId.trim()
        ? raw.projectId.trim()
        : DEFAULT_GITHUB_POLLER_CONFIG.projectId,
    repos: normalizeRepos(raw.repos),
    intervalSeconds,
    includeIssues: raw.includeIssues !== false,
    includePullRequests: raw.includePullRequests !== false,
    includeComments: raw.includeComments !== false,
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

function parseIssueNumberFromUrl(issueUrl: string | undefined): number | null {
  if (!issueUrl) return null;
  const match = /\/issues\/(\d+)(?:$|\?)/i.exec(issueUrl);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : null;
}

function extractLabels(raw: GitHubIssueItem["labels"]): string[] {
  if (!Array.isArray(raw)) return [];
  const labels: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) labels.push(item.trim());
    else if (item && typeof item === "object" && typeof item.name === "string" && item.name.trim()) {
      labels.push(item.name.trim());
    }
  }
  return labels;
}

export class GitHubPoller {
  private readonly configPath: string;
  private readonly statePath: string;
  private readonly intake: IntakeManager;
  private readonly keyStore: LocalKeyStore;
  private readonly fetchImpl: FetchLike;
  private readonly apiBase: string;
  private readonly env?: Record<string, string | undefined>;
  private readonly onProcessed?: (
    result: IntakeProcessResult,
    event: IntakeEventInput,
  ) => Promise<void> | void;

  private config: GitHubPollerConfig = { ...DEFAULT_GITHUB_POLLER_CONFIG };
  private loaded = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<GitHubPollRunResult> | null = null;
  private lastPollAt?: string;
  private lastSuccessAt?: string;
  private lastError: string | null = null;
  private totalPolls = 0;
  private processedCount = 0;
  private lastBatchCount = 0;

  constructor(options: GitHubPollerOptions) {
    const baseDir = path.resolve(options.dataDir);
    this.configPath = path.join(baseDir, "github-poller.json");
    this.statePath = path.join(baseDir, "github-poller-state.json");
    this.intake = options.intake;
    this.keyStore = options.keyStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBase = (options.githubApiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.env = options.env;
    this.onProcessed = options.onProcessed;
  }

  async loadConfig(): Promise<GitHubPollerConfig> {
    if (!this.loaded) {
      try {
        const raw = await readFile(this.configPath, "utf8");
        this.config = normalizeConfig(JSON.parse(raw) as Partial<GitHubPollerConfig>);
      } catch {
        this.config = { ...DEFAULT_GITHUB_POLLER_CONFIG };
      }
      this.loaded = true;
    }
    return { ...this.config, repos: [...this.config.repos] };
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

  async updateConfig(patch: Partial<GitHubPollerConfig>): Promise<GitHubPollerStatus> {
    const current = await this.loadConfig();
    this.config = normalizeConfig({ ...current, ...patch });
    await atomicWriteJson(this.configPath, this.config);
    this.rescheduleTimer();
    return this.getStatus();
  }

  private async resolveToken(): Promise<{ secret: string | null; tail: string | null }> {
    const stored = await this.keyStore.getSecret("github");
    if (stored && stored.trim()) {
      const tails = await this.keyStore.listTails();
      return {
        secret: stored.trim(),
        tail: tails.github?.tail ?? (stored.trim().length >= 8 ? stored.trim().slice(-4) : null),
      };
    }
    const envToken = (this.env ?? process.env).GITHUB_TOKEN?.trim();
    if (envToken) {
      return {
        secret: envToken,
        tail: envToken.length >= 8 ? envToken.slice(-4) : null,
      };
    }
    return { secret: null, tail: null };
  }

  async getStatus(): Promise<GitHubPollerStatus> {
    const config = await this.loadConfig();
    const token = await this.resolveToken();
    return {
      config,
      running: this.timer !== null,
      tokenPresent: Boolean(token.secret),
      tokenTail: token.tail,
      lastPollAt: this.lastPollAt,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      totalPolls: this.totalPolls,
      processedCount: this.processedCount,
      lastBatchCount: this.lastBatchCount,
    };
  }

  private async readCursorState(): Promise<PollerCursorState> {
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PollerCursorState>;
      return {
        sinceByRepo:
          parsed.sinceByRepo && typeof parsed.sinceByRepo === "object"
            ? { ...parsed.sinceByRepo }
            : {},
        seenIds: Array.isArray(parsed.seenIds)
          ? parsed.seenIds.filter((v): v is string => typeof v === "string")
          : [],
      };
    } catch {
      return { sinceByRepo: {}, seenIds: [] };
    }
  }

  private async writeCursorState(state: PollerCursorState): Promise<void> {
    const bounded: PollerCursorState = {
      sinceByRepo: state.sinceByRepo,
      seenIds: state.seenIds.slice(-MAX_SEEN_IDS),
    };
    await atomicWriteJson(this.statePath, bounded);
  }

  async pollNow(): Promise<GitHubPollRunResult> {
    if (this.inFlight) return this.inFlight;
    const run = this.executePoll().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async executePoll(): Promise<GitHubPollRunResult> {
    const config = await this.loadConfig();
    const token = await this.resolveToken();
    const cursor = await this.readCursorState();
    const seen = new Set(cursor.seenIds);
    const polledAt = new Date().toISOString();

    let fetchedItems = 0;
    let processedItems = 0;
    let acceptedCount = 0;
    let observedCount = 0;
    let followupCount = 0;
    let ignoredCount = 0;
    const errors: string[] = [];

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": `yishitang-harness/${HARNESS_VERSION}`,
    };
    if (token.secret) {
      headers.Authorization = `Bearer ${token.secret}`;
    }

    const handleCandidate = async (dedupeId: string, event: IntakeEventInput) => {
      fetchedItems += 1;
      if (seen.has(dedupeId)) return;
      const result = await this.intake.processEvent(event);
      seen.add(dedupeId);
      cursor.seenIds.push(dedupeId);
      processedItems += 1;
      if (result.decision === "accept") acceptedCount += 1;
      else if (result.decision === "would_accept") observedCount += 1;
      else if (result.decision === "followup_direct") followupCount += 1;
      else ignoredCount += 1;
      if (this.onProcessed) {
        await this.onProcessed(result, event);
      }
    };

    for (const repo of config.repos) {
      const since = cursor.sinceByRepo[repo];
      const sinceParam = since ? `&since=${encodeURIComponent(since)}` : "";
      let newestStamp = since ?? "";
      let repoHadError = false;

      if (config.includeIssues || config.includePullRequests) {
        try {
          const url = `${this.apiBase}/repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=20${sinceParam}`;
          const res = await this.fetchImpl(url, {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) {
            repoHadError = true;
            errors.push(`${repo} issues HTTP ${res.status}`);
          } else {
            const list = (await res.json()) as unknown;
            if (Array.isArray(list)) {
              for (const rawItem of list as GitHubIssueItem[]) {
                const number = typeof rawItem.number === "number" ? rawItem.number : null;
                if (!number) continue;
                const isPr = Boolean(rawItem.pull_request);
                if (isPr && !config.includePullRequests) continue;
                if (!isPr && !config.includeIssues) continue;
                const stamp = rawItem.updated_at || rawItem.created_at || "";
                if (stamp && stamp > newestStamp) newestStamp = stamp;
                const dedupeId = `${isPr ? "pr" : "issue"}:${repo}#${number}@${stamp}`;
                await handleCandidate(dedupeId, {
                  projectId: config.projectId,
                  source: isPr ? "github_pr" : "github_issue",
                  threadKey: `github:${repo}#${number}`,
                  repo,
                  author: rawItem.user?.login?.trim() || "unknown",
                  title: (rawItem.title ?? "").trim() || `${repo}#${number}`,
                  body: (rawItem.body ?? "").trim() || (rawItem.title ?? "").trim() || `${repo}#${number}`,
                  labels: extractLabels(rawItem.labels),
                });
              }
            }
          }
        } catch (error) {
          repoHadError = true;
          const msg = error instanceof Error ? error.message : String(error);
          errors.push(`${repo} issues: ${redactSecret(msg, token.secret)}`);
        }
      }

      if (config.includeComments) {
        try {
          const url = `${this.apiBase}/repos/${repo}/issues/comments?sort=updated&direction=desc&per_page=20${sinceParam}`;
          const res = await this.fetchImpl(url, {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) {
            repoHadError = true;
            errors.push(`${repo} comments HTTP ${res.status}`);
          } else {
            const list = (await res.json()) as unknown;
            if (Array.isArray(list)) {
              for (const comment of list as GitHubCommentItem[]) {
                const number = parseIssueNumberFromUrl(comment.issue_url);
                if (!number || comment.id == null) continue;
                const stamp = comment.updated_at || comment.created_at || "";
                if (stamp && stamp > newestStamp) newestStamp = stamp;
                const body = (comment.body ?? "").trim();
                if (!body) continue;
                const dedupeId = `comment:${repo}#${number}:${comment.id}@${stamp}`;
                await handleCandidate(dedupeId, {
                  projectId: config.projectId,
                  source: "github_comment",
                  threadKey: `github:${repo}#${number}`,
                  repo,
                  author: comment.user?.login?.trim() || "unknown",
                  title: `评论 ${repo}#${number}：${body.slice(0, 60)}`,
                  body,
                });
              }
            }
          }
        } catch (error) {
          repoHadError = true;
          const msg = error instanceof Error ? error.message : String(error);
          errors.push(`${repo} comments: ${redactSecret(msg, token.secret)}`);
        }
      }

      if (!repoHadError) {
        cursor.sinceByRepo[repo] = newestStamp || polledAt;
      }
    }

    await this.writeCursorState(cursor);

    this.totalPolls += 1;
    this.processedCount += processedItems;
    this.lastBatchCount = processedItems;
    this.lastPollAt = polledAt;
    if (errors.length === 0) {
      this.lastSuccessAt = polledAt;
      this.lastError = null;
    } else {
      this.lastError = errors.join("；");
    }

    const status = await this.getStatus();
    return {
      polledAt,
      reposChecked: config.repos.length,
      fetchedItems,
      processedItems,
      acceptedCount,
      observedCount,
      followupCount,
      ignoredCount,
      errors,
      status,
    };
  }
}
