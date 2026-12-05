import crypto from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  CreateMemoryInput,
  MemoryEntry,
  MemoryKind,
  MemorySource,
} from "@/lib/harness/protocol";

const SAFE_PROJECT_ID = /[^a-zA-Z0-9._-]/g;
const MAX_MEMORIES_PER_PROJECT = 200;
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{12,}/g,
  /ghp_[A-Za-z0-9]{16,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
];

interface PersistedMemoryFile {
  version: 1;
  projectId: string;
  entries: MemoryEntry[];
}

function sanitizeProjectId(projectId: string): string {
  const cleaned = projectId.replace(SAFE_PROJECT_ID, "_");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "default";
}

function redactMemoryText(text: string, knownSecrets: string[] = []): string {
  let out = text.trim();
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

function normalizeKind(raw: unknown): MemoryKind {
  if (raw === "rule" || raw === "preference" || raw === "pitfall" || raw === "architecture") {
    return raw;
  }
  return "rule";
}

function normalizeSource(raw: unknown): MemorySource {
  if (raw === "manual" || raw === "auto_approval_feedback" || raw === "auto_task_review") {
    return raw;
  }
  return "manual";
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = item.trim().slice(0, 32);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out.slice(0, 12);
}

/**
 * Extracts mixed English word tokens and Chinese character bigrams for
 * lightweight local retrieval with zero external embeddings or cloud dependencies.
 */
function tokenizeForRetrieval(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  const latin = lower.match(/[a-z0-9_./-]{2,}/g) ?? [];
  for (const word of latin) {
    tokens.add(word);
  }
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
  await rename(tmp, filePath);
}

export function formatMemoryPromptBlock(entries: MemoryEntry[]): string {
  if (entries.length === 0) return "";
  const kindLabel: Record<MemoryKind, string> = {
    rule: "规矩",
    preference: "偏好",
    pitfall: "避坑",
    architecture: "架构",
  };
  const lines = entries.map(
    (entry, idx) =>
      `${idx + 1}. [${kindLabel[entry.kind]}] ${entry.title}：${entry.content}${
        entry.tags.length > 0 ? `（标签：${entry.tags.join("、")}）` : ""
      }`,
  );
  return [
    "",
    "【宗门长期记忆与既有规矩（请务必遵守，避免重复踩坑）】",
    ...lines,
  ].join("\n");
}

export class MemoryStore {
  private readonly memoryDir: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.memoryDir = path.join(path.resolve(dataDir), "memory");
  }

  private filePathFor(projectId: string): string {
    return path.join(this.memoryDir, `${sanitizeProjectId(projectId)}.json`);
  }

  private async readEntries(projectId: string): Promise<MemoryEntry[]> {
    try {
      const raw = await readFile(this.filePathFor(projectId), "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedMemoryFile>;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.entries)) {
        return parsed.entries;
      }
    } catch {
      // No memory file yet
    }
    return [];
  }

  private async writeEntries(projectId: string, entries: MemoryEntry[]): Promise<void> {
    const bounded = entries.slice(-MAX_MEMORIES_PER_PROJECT);
    const payload: PersistedMemoryFile = {
      version: 1,
      projectId,
      entries: bounded,
    };
    const filePath = this.filePathFor(projectId);
    this.writeQueue = this.writeQueue.then(() => atomicWriteJson(filePath, payload));
    await this.writeQueue;
  }

  async list(projectId: string): Promise<MemoryEntry[]> {
    const entries = await this.readEntries(projectId);
    return [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async add(
    projectId: string,
    input: CreateMemoryInput,
    knownSecrets: string[] = [],
  ): Promise<MemoryEntry> {
    const title = redactMemoryText(String(input.title ?? ""), knownSecrets).slice(0, 120);
    const content = redactMemoryText(String(input.content ?? ""), knownSecrets).slice(0, 1200);
    if (!title || !content) {
      throw new Error("记忆标题与内容均不能为空。");
    }

    const entries = await this.readEntries(projectId);
    const now = new Date().toISOString();
    const normTitle = title.toLowerCase();
    const normContent = content.toLowerCase();
    const duplicate = entries.find(
      (item) =>
        item.title.toLowerCase() === normTitle && item.content.toLowerCase() === normContent,
    );
    if (duplicate) {
      duplicate.updatedAt = now;
      duplicate.tags = normalizeTags([...duplicate.tags, ...(input.tags ?? [])]);
      await this.writeEntries(projectId, entries);
      return { ...duplicate };
    }

    const entry: MemoryEntry = {
      id: `mem-${crypto.randomUUID()}`,
      projectId,
      kind: normalizeKind(input.kind),
      title,
      content,
      tags: normalizeTags(input.tags),
      source: normalizeSource(input.source),
      createdAt: now,
      updatedAt: now,
      useCount: 0,
    };
    entries.push(entry);
    await this.writeEntries(projectId, entries);
    return { ...entry };
  }

  async update(
    projectId: string,
    id: string,
    patch: Partial<Pick<MemoryEntry, "kind" | "title" | "content" | "tags">>,
    knownSecrets: string[] = [],
  ): Promise<MemoryEntry | null> {
    const entries = await this.readEntries(projectId);
    const target = entries.find((item) => item.id === id);
    if (!target) return null;

    if (patch.kind !== undefined) target.kind = normalizeKind(patch.kind);
    if (patch.title !== undefined) {
      const cleaned = redactMemoryText(String(patch.title), knownSecrets).slice(0, 120);
      if (cleaned) target.title = cleaned;
    }
    if (patch.content !== undefined) {
      const cleaned = redactMemoryText(String(patch.content), knownSecrets).slice(0, 1200);
      if (cleaned) target.content = cleaned;
    }
    if (patch.tags !== undefined) target.tags = normalizeTags(patch.tags);
    target.updatedAt = new Date().toISOString();

    await this.writeEntries(projectId, entries);
    return { ...target };
  }

  async remove(projectId: string, id: string): Promise<boolean> {
    const entries = await this.readEntries(projectId);
    const next = entries.filter((item) => item.id !== id);
    if (next.length === entries.length) return false;
    await this.writeEntries(projectId, next);
    return true;
  }

  async distillFromApprovalFeedback(params: {
    projectId: string;
    toolName: string;
    decision: "rejected" | "scope_changed";
    originalTitle: string;
    originalScope: string;
    newScope?: string;
    answerText?: string;
    knownSecrets?: string[];
  }): Promise<MemoryEntry | null> {
    const detail = (params.newScope || params.answerText || "").trim();
    const title =
      params.decision === "scope_changed"
        ? `范围约束：${params.originalTitle}`
        : `曾被驳回：${params.originalTitle}`;
    const content =
      params.decision === "scope_changed"
        ? `调用 ${params.toolName} 时用户改定了授权范围：${detail || params.originalScope}。后续同类操作需严格遵守此边界。`
        : `用户曾驳回 ${params.toolName}（原范围：${params.originalScope}）${detail ? `，补充说明：${detail}` : ""}。再次执行前务必确认替代方案或征询用户意见。`;

    return this.add(
      params.projectId,
      {
        kind: params.decision === "scope_changed" ? "rule" : "pitfall",
        title,
        content,
        tags: [params.toolName, params.decision === "scope_changed" ? "授权范围" : "审批避坑"],
        source: "auto_approval_feedback",
      },
      params.knownSecrets,
    );
  }

  async retrieveRelevant(
    projectId: string,
    query: string,
    limit = 6,
  ): Promise<MemoryEntry[]> {
    const entries = await this.readEntries(projectId);
    if (entries.length === 0) return [];

    const queryTokens = tokenizeForRetrieval(query);
    const kindWeight: Record<MemoryKind, number> = {
      rule: 1.35,
      pitfall: 1.25,
      architecture: 1.15,
      preference: 1.05,
    };

    const scored = entries.map((entry, idx) => {
      const entryTokens = tokenizeForRetrieval(
        `${entry.title} ${entry.content} ${entry.tags.join(" ")}`,
      );
      let overlap = 0;
      for (const tok of queryTokens) {
        if (entryTokens.has(tok)) overlap += 1;
      }
      const tagBoost = entry.tags.some((t) => query.toLowerCase().includes(t.toLowerCase())) ? 2 : 0;
      // Always include high-priority rules lightly even on short queries so core rules stick.
      const basePriority = entry.kind === "rule" || entry.kind === "pitfall" ? 0.6 : 0.2;
      const recency = (idx + 1) / (entries.length + 1) * 0.25;
      const score = (overlap + tagBoost + basePriority) * kindWeight[entry.kind] + recency;
      return { entry, score, overlap: overlap + tagBoost };
    });

    scored.sort((a, b) => b.score - a.score);
    const picked = scored
      .filter((item) => item.overlap > 0 || item.entry.kind === "rule" || item.entry.kind === "pitfall")
      .slice(0, Math.max(1, limit))
      .map((item) => item.entry);

    if (picked.length > 0) {
      const now = new Date().toISOString();
      const pickedIds = new Set(picked.map((p) => p.id));
      for (const item of entries) {
        if (pickedIds.has(item.id)) {
          item.useCount += 1;
          item.lastUsedAt = now;
        }
      }
      await this.writeEntries(projectId, entries);
    }

    return picked.map((entry) => ({ ...entry }));
  }
}
