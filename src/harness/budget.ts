import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BudgetPolicy, BudgetSnapshot } from "@/lib/harness/protocol";
import type { TokenUsage } from "@/lib/providers/types";

export const DEFAULT_BUDGET_POLICY: BudgetPolicy = {
  enabled: true,
  maxTokensPerTurn: 120_000,
  maxTokensPerTask: 300_000,
  maxTokensPerDay: 1_500_000,
  compactionThresholdTokens: 24_000,
  maxInlineToolChars: 6_000,
};

interface PersistedProjectBudget {
  policy: BudgetPolicy;
  dateKey: string;
  dailyTokensUsed: number;
  taskTokensUsed: Record<string, number>;
  compactionCount: number;
  archivedArtifactsCount: number;
  updatedAt: string;
}

interface PersistedBudgetFile {
  version: 1;
  projects: Record<string, PersistedProjectBudget>;
}

export interface BudgetCheckResult {
  ok: boolean;
  scope?: "turn" | "task" | "daily";
  spent?: number;
  projected?: number;
  limit?: number;
  reason?: string;
}

function todayKey(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeBudgetPolicy(
  raw: Partial<BudgetPolicy> | null | undefined,
  base: BudgetPolicy = DEFAULT_BUDGET_POLICY,
): BudgetPolicy {
  if (!raw || typeof raw !== "object") return { ...base };
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    maxTokensPerTurn: clampInt(raw.maxTokensPerTurn, base.maxTokensPerTurn, 1_000, 10_000_000),
    maxTokensPerTask: clampInt(raw.maxTokensPerTask, base.maxTokensPerTask, 1_000, 50_000_000),
    maxTokensPerDay: clampInt(raw.maxTokensPerDay, base.maxTokensPerDay, 1_000, 200_000_000),
    compactionThresholdTokens: clampInt(
      raw.compactionThresholdTokens,
      base.compactionThresholdTokens,
      2_000,
      2_000_000,
    ),
    maxInlineToolChars: clampInt(raw.maxInlineToolChars, base.maxInlineToolChars, 500, 100_000),
  };
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
  await rename(tmp, filePath);
}

export class BudgetManager {
  private readonly filePath: string;
  private cache: PersistedBudgetFile | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(path.resolve(dataDir), "budgets.json");
  }

  private async loadFile(): Promise<PersistedBudgetFile> {
    if (this.cache) return this.cache;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedBudgetFile>;
      if (parsed && parsed.version === 1 && parsed.projects && typeof parsed.projects === "object") {
        this.cache = { version: 1, projects: { ...parsed.projects } };
        return this.cache;
      }
    } catch {
      // Fresh store
    }
    this.cache = { version: 1, projects: {} };
    return this.cache;
  }

  private ensureEntry(file: PersistedBudgetFile, projectId: string): PersistedProjectBudget {
    const today = todayKey();
    const existing = file.projects[projectId];
    if (!existing) {
      const created: PersistedProjectBudget = {
        policy: { ...DEFAULT_BUDGET_POLICY },
        dateKey: today,
        dailyTokensUsed: 0,
        taskTokensUsed: {},
        compactionCount: 0,
        archivedArtifactsCount: 0,
        updatedAt: new Date().toISOString(),
      };
      file.projects[projectId] = created;
      return created;
    }
    existing.policy = normalizeBudgetPolicy(existing.policy);
    if (existing.dateKey !== today) {
      existing.dateKey = today;
      existing.dailyTokensUsed = 0;
    }
    if (!existing.taskTokensUsed || typeof existing.taskTokensUsed !== "object") {
      existing.taskTokensUsed = {};
    }
    return existing;
  }

  private async persist(file: PersistedBudgetFile): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(file)) as PersistedBudgetFile;
    this.writeQueue = this.writeQueue.then(() => atomicWriteJson(this.filePath, snapshot));
    await this.writeQueue;
  }

  async getSnapshot(projectId: string): Promise<BudgetSnapshot> {
    const file = await this.loadFile();
    const entry = this.ensureEntry(file, projectId);
    return {
      projectId,
      policy: { ...entry.policy },
      dateKey: entry.dateKey,
      dailyTokensUsed: entry.dailyTokensUsed,
      taskTokensUsed: { ...entry.taskTokensUsed },
      compactionCount: entry.compactionCount,
      archivedArtifactsCount: entry.archivedArtifactsCount,
      updatedAt: entry.updatedAt,
    };
  }

  async updatePolicy(projectId: string, patch: Partial<BudgetPolicy>): Promise<BudgetSnapshot> {
    const file = await this.loadFile();
    const entry = this.ensureEntry(file, projectId);
    entry.policy = normalizeBudgetPolicy(patch, entry.policy);
    entry.updatedAt = new Date().toISOString();
    await this.persist(file);
    return this.getSnapshot(projectId);
  }

  async resetDailyUsage(projectId: string): Promise<BudgetSnapshot> {
    const file = await this.loadFile();
    const entry = this.ensureEntry(file, projectId);
    entry.dateKey = todayKey();
    entry.dailyTokensUsed = 0;
    entry.updatedAt = new Date().toISOString();
    await this.persist(file);
    return this.getSnapshot(projectId);
  }

  async checkPreCall(params: {
    projectId: string;
    taskId?: string;
    turnTokensSpent: number;
    estimatedNextTokens: number;
    turnLimitOverride?: number;
    taskLimitOverride?: number;
    dailyLimitOverride?: number;
  }): Promise<BudgetCheckResult> {
    const file = await this.loadFile();
    const entry = this.ensureEntry(file, params.projectId);
    if (!entry.policy.enabled) {
      return { ok: true };
    }

    const turnLimit = params.turnLimitOverride ?? entry.policy.maxTokensPerTurn;
    const projectedTurn = params.turnTokensSpent + Math.max(0, params.estimatedNextTokens);
    if (params.turnTokensSpent >= turnLimit || projectedTurn > turnLimit) {
      return {
        ok: false,
        scope: "turn",
        spent: params.turnTokensSpent,
        projected: projectedTurn,
        limit: turnLimit,
        reason: `单轮预算已触达熔断阈值（已用 ${params.turnTokensSpent} / 预计 ${projectedTurn}，上限 ${turnLimit} tokens）`,
      };
    }

    if (params.taskId) {
      const taskSpent = entry.taskTokensUsed[params.taskId] ?? 0;
      const taskLimit = params.taskLimitOverride ?? entry.policy.maxTokensPerTask;
      const projectedTask = taskSpent + Math.max(0, params.estimatedNextTokens);
      if (taskSpent >= taskLimit || projectedTask > taskLimit) {
        return {
          ok: false,
          scope: "task",
          spent: taskSpent,
          projected: projectedTask,
          limit: taskLimit,
          reason: `单差事预算已触达熔断阈值（已用 ${taskSpent} / 预计 ${projectedTask}，上限 ${taskLimit} tokens）`,
        };
      }
    }

    const dailyLimit = params.dailyLimitOverride ?? entry.policy.maxTokensPerDay;
    const projectedDaily = entry.dailyTokensUsed + Math.max(0, params.estimatedNextTokens);
    if (entry.dailyTokensUsed >= dailyLimit || projectedDaily > dailyLimit) {
      return {
        ok: false,
        scope: "daily",
        spent: entry.dailyTokensUsed,
        projected: projectedDaily,
        limit: dailyLimit,
        reason: `宗门当日预算已触达熔断阈值（当日已用 ${entry.dailyTokensUsed} / 预计 ${projectedDaily}，上限 ${dailyLimit} tokens）`,
      };
    }

    return { ok: true };
  }

  async recordUsage(
    projectId: string,
    taskId: string | undefined,
    usage: TokenUsage | null | undefined,
  ): Promise<void> {
    if (!usage) return;
    const total = Math.max(0, Math.round((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)));
    if (total <= 0) return;
    const file = await this.loadFile();
    const entry = this.ensureEntry(file, projectId);
    entry.dailyTokensUsed += total;
    if (taskId) {
      entry.taskTokensUsed[taskId] = (entry.taskTokensUsed[taskId] ?? 0) + total;
    }
    entry.updatedAt = new Date().toISOString();
    await this.persist(file);
  }

  async recordCompaction(projectId: string): Promise<void> {
    const file = await this.loadFile();
    const entry = this.ensureEntry(file, projectId);
    entry.compactionCount += 1;
    entry.updatedAt = new Date().toISOString();
    await this.persist(file);
  }

  async recordArtifactArchived(projectId: string): Promise<void> {
    const file = await this.loadFile();
    const entry = this.ensureEntry(file, projectId);
    entry.archivedArtifactsCount += 1;
    entry.updatedAt = new Date().toISOString();
    await this.persist(file);
  }
}
