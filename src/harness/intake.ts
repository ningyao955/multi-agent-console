import crypto from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AuthorizationEnvelope } from "@/lib/domain/types";
import type {
  IntakeEventInput,
  IntakeLogEntry,
  IntakePolicy,
  IntakeProcessResult,
  ThreadRouteEntry,
} from "@/lib/harness/protocol";

export const DEFAULT_INTAKE_POLICY: IntakePolicy = {
  mode: "observe",
  policyVersion: "policy-v1",
  allowedAuthors: [],
  allowedRepos: [],
  ignoreAuthors: ["dependabot[bot]", "github-actions[bot]"],
  ignoreLabels: ["wontfix", "duplicate"],
  triggerKeywords: [],
  defaultMaxStep: "仅在差事独立工作区内分析与改稿并提交待复核；执行命令或对外写入须经批阅。",
};

function normalizePolicy(raw: Partial<IntakePolicy> | null | undefined): IntakePolicy {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_INTAKE_POLICY };
  return {
    mode: raw.mode === "auto" ? "auto" : "observe",
    policyVersion:
      typeof raw.policyVersion === "string" && raw.policyVersion.trim()
        ? raw.policyVersion.trim()
        : DEFAULT_INTAKE_POLICY.policyVersion,
    allowedAuthors: Array.isArray(raw.allowedAuthors)
      ? raw.allowedAuthors.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [],
    allowedRepos: Array.isArray(raw.allowedRepos)
      ? raw.allowedRepos.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [],
    ignoreAuthors: Array.isArray(raw.ignoreAuthors)
      ? raw.ignoreAuthors.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [...DEFAULT_INTAKE_POLICY.ignoreAuthors],
    ignoreLabels: Array.isArray(raw.ignoreLabels)
      ? raw.ignoreLabels.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [...DEFAULT_INTAKE_POLICY.ignoreLabels],
    triggerKeywords: Array.isArray(raw.triggerKeywords)
      ? raw.triggerKeywords.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [],
    defaultMaxStep:
      typeof raw.defaultMaxStep === "string" && raw.defaultMaxStep.trim()
        ? raw.defaultMaxStep.trim()
        : DEFAULT_INTAKE_POLICY.defaultMaxStep,
  };
}

export function evaluateIntakeRules(
  event: IntakeEventInput,
  policy: IntakePolicy,
): { matched: boolean; reason: string } {
  const authorLower = event.author.trim().toLowerCase();
  if (policy.ignoreAuthors.some((a) => a.trim().toLowerCase() === authorLower)) {
    return { matched: false, reason: `发起人 ${event.author} 在忽略名单中。` };
  }

  const labelsLower = new Set((event.labels ?? []).map((l) => l.trim().toLowerCase()));
  const ignoredLabel = policy.ignoreLabels.find((l) => labelsLower.has(l.trim().toLowerCase()));
  if (ignoredLabel) {
    return { matched: false, reason: `标签「${ignoredLabel}」在忽略名单中。` };
  }

  if (policy.allowedAuthors.length > 0) {
    const okAuthor = policy.allowedAuthors.some((a) => a.trim().toLowerCase() === authorLower);
    if (!okAuthor) {
      return { matched: false, reason: `发起人 ${event.author} 不在允许列表内。` };
    }
  }

  if (policy.allowedRepos.length > 0) {
    const repoLower = (event.repo ?? "").trim().toLowerCase();
    const okRepo = repoLower && policy.allowedRepos.some((r) => r.trim().toLowerCase() === repoLower);
    if (!okRepo) {
      return { matched: false, reason: `仓库 ${event.repo || "（未指定）"} 不在允许列表内。` };
    }
  }

  if (policy.triggerKeywords.length > 0) {
    const haystack = `${event.title}\n${event.body}`.toLowerCase();
    const hit = policy.triggerKeywords.find((kw) => haystack.includes(kw.trim().toLowerCase()));
    if (!hit) {
      return { matched: false, reason: "正文与标题未命中触发关键词。" };
    }
    return {
      matched: true,
      reason: `命中触发关键词「${hit}」（规则 ${policy.policyVersion}）。`,
    };
  }

  return {
    matched: true,
    reason: `来源 ${event.source} 符合规则 ${policy.policyVersion}。`,
  };
}

async function atomicWriteJson(filePath: string, value: unknown) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, filePath);
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export class IntakeManager {
  readonly policyPath: string;
  readonly routesPath: string;
  readonly logPath: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.policyPath = path.join(dataDir, "intake-policy.json");
    this.routesPath = path.join(dataDir, "thread-routes.json");
    this.logPath = path.join(dataDir, "intake-log.ndjson");
  }

  private async enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async getPolicy(): Promise<IntakePolicy> {
    const raw = await readJsonSafe<Partial<IntakePolicy>>(this.policyPath);
    return normalizePolicy(raw);
  }

  async updatePolicy(patch: Partial<IntakePolicy>): Promise<IntakePolicy> {
    return this.enqueue(async () => {
      const current = await this.getPolicy();
      const next = normalizePolicy({ ...current, ...patch });
      await atomicWriteJson(this.policyPath, next);
      return next;
    });
  }

  async listRoutes(): Promise<ThreadRouteEntry[]> {
    const raw = await readJsonSafe<Record<string, ThreadRouteEntry>>(this.routesPath);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    return Object.values(raw);
  }

  private async readRoutesMap(): Promise<Record<string, ThreadRouteEntry>> {
    const raw = await readJsonSafe<Record<string, ThreadRouteEntry>>(this.routesPath);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return raw;
  }

  async readLog(limit = 50): Promise<IntakeLogEntry[]> {
    try {
      const text = await readFile(this.logPath, "utf8");
      const entries: IntakeLogEntry[] = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          entries.push(JSON.parse(trimmed) as IntakeLogEntry);
        } catch {
          // Skip malformed line
        }
      }
      return entries.slice(-limit);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      throw error;
    }
  }

  private async appendLog(entry: IntakeLogEntry): Promise<void> {
    await mkdir(path.dirname(this.logPath), { recursive: true });
    await appendFile(this.logPath, `${JSON.stringify(entry)}\n`, "utf8");
  }

  async processEvent(event: IntakeEventInput): Promise<IntakeProcessResult> {
    return this.enqueue(async () => {
      const now = new Date().toISOString();
      const policy = await this.getPolicy();
      const routes = await this.readRoutesMap();
      const existingRoute = routes[event.threadKey];

      if (existingRoute) {
        const reason = `话题 ${event.threadKey} 已绑定差事 ${existingRoute.taskId}，跳过规则重评直接送入原议题。`;
        const entry: IntakeLogEntry = {
          id: `intake-${crypto.randomUUID()}`,
          at: now,
          event,
          decision: "followup_direct",
          reason,
          policyVersion: existingRoute.policyVersion,
          taskId: existingRoute.taskId,
          sessionId: existingRoute.sessionId,
        };
        await this.appendLog(entry);
        return {
          decision: "followup_direct",
          reason,
          policyVersion: existingRoute.policyVersion,
          route: existingRoute,
          entry,
        };
      }

      const evaluation = evaluateIntakeRules(event, policy);
      if (!evaluation.matched) {
        const entry: IntakeLogEntry = {
          id: `intake-${crypto.randomUUID()}`,
          at: now,
          event,
          decision: "ignore",
          reason: evaluation.reason,
          policyVersion: policy.policyVersion,
        };
        await this.appendLog(entry);
        return {
          decision: "ignore",
          reason: evaluation.reason,
          policyVersion: policy.policyVersion,
          entry,
        };
      }

      const envelope: AuthorizationEnvelope = {
        reason: evaluation.reason,
        maxStep: policy.defaultMaxStep,
        policyVersion: policy.policyVersion,
        grantedAt: now,
        sourceThreadKey: event.threadKey,
      };

      if (policy.mode === "observe") {
        const reason = `观察模式：本来会接单（${evaluation.reason}）`;
        const entry: IntakeLogEntry = {
          id: `intake-${crypto.randomUUID()}`,
          at: now,
          event,
          decision: "would_accept",
          reason,
          policyVersion: policy.policyVersion,
          authorizationEnvelope: envelope,
        };
        await this.appendLog(entry);
        return {
          decision: "would_accept",
          reason,
          policyVersion: policy.policyVersion,
          authorizationEnvelope: envelope,
          entry,
        };
      }

      const taskId = `task-${crypto.randomUUID()}`;
      const sessionId = `session-${crypto.randomUUID()}`;
      const route: ThreadRouteEntry = {
        threadKey: event.threadKey,
        projectId: event.projectId,
        taskId,
        sessionId,
        policyVersion: policy.policyVersion,
        createdAt: now,
      };
      routes[event.threadKey] = route;
      await atomicWriteJson(this.routesPath, routes);

      const entry: IntakeLogEntry = {
        id: `intake-${crypto.randomUUID()}`,
        at: now,
        event,
        decision: "accept",
        reason: evaluation.reason,
        policyVersion: policy.policyVersion,
        taskId,
        sessionId,
        authorizationEnvelope: envelope,
      };
      await this.appendLog(entry);
      return {
        decision: "accept",
        reason: evaluation.reason,
        policyVersion: policy.policyVersion,
        route,
        authorizationEnvelope: envelope,
        entry,
      };
    });
  }
}
