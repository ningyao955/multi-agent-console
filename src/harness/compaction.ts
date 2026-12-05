import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LoopMessage } from "./llm-client";

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const SAFE_SEGMENT_RE = /[^a-zA-Z0-9._-]/g;

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(SAFE_SEGMENT_RE, "_").slice(0, 64);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}

function redactList(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

/**
 * Deterministic lightweight token estimate for mixed Chinese / English / JSON text.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount * 0.72 + otherCount * 0.28);
}

export function estimateLoopMessagesTokens(systemPrompt: string, messages: LoopMessage[]): number {
  let total = estimateTextTokens(systemPrompt) + 32;
  for (const msg of messages) {
    total += 8 + estimateTextTokens(msg.content ?? "");
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      for (const call of msg.toolCalls) {
        total += 12 + estimateTextTokens(call.name) + estimateTextTokens(JSON.stringify(call.arguments ?? {}));
      }
    }
  }
  return total;
}

export interface ArchiveOutputResult {
  archived: boolean;
  artifactPath?: string;
  inlineContent: string;
  originalChars: number;
}

export async function archiveLargeToolOutput(params: {
  dataDir: string;
  projectId: string;
  turnId: string;
  step: number;
  toolName: string;
  output: string;
  maxInlineChars: number;
  secrets?: string[];
}): Promise<ArchiveOutputResult> {
  const cleanOutput = redactList(params.output, params.secrets ?? []);
  const maxChars = Math.max(500, params.maxInlineChars);
  if (cleanOutput.length <= maxChars) {
    return {
      archived: false,
      inlineContent: cleanOutput,
      originalChars: cleanOutput.length,
    };
  }

  const projectSeg = sanitizeSegment(params.projectId, "project");
  const turnSeg = sanitizeSegment(params.turnId, "turn");
  const toolSeg = sanitizeSegment(params.toolName, "tool");
  const artifactsDir = path.join(path.resolve(params.dataDir), "artifacts", projectSeg);
  await mkdir(artifactsDir, { recursive: true });
  const fileName = `${turnSeg}-s${params.step}-${toolSeg}-${Date.now()}.txt`;
  const artifactPath = path.join(artifactsDir, fileName);
  await writeFile(artifactPath, cleanOutput, "utf8");

  const headBudget = Math.floor(maxChars * 0.62);
  const tailBudget = Math.floor(maxChars * 0.28);
  const head = cleanOutput.slice(0, headBudget);
  const tail = cleanOutput.slice(-tailBudget);
  const inlineContent = [
    head,
    "",
    `…（中间省略 ${cleanOutput.length - headBudget - tailBudget} 字符；完整输出共 ${cleanOutput.length} 字符，已归档至 ${artifactPath}）…`,
    "",
    tail,
  ].join("\n");

  return {
    archived: true,
    artifactPath,
    inlineContent,
    originalChars: cleanOutput.length,
  };
}

export interface CompactionResult {
  compacted: boolean;
  messages: LoopMessage[];
  beforeTokens: number;
  afterTokens: number;
  droppedCount: number;
}

function summarizeDroppedMessages(dropped: LoopMessage[]): string {
  const userGoals: string[] = [];
  const toolLogs: string[] = [];
  const assistantNotes: string[] = [];
  const artifactRefs: string[] = [];

  for (const msg of dropped) {
    if (msg.role === "user") {
      const compact = msg.content.replace(/\s+/g, " ").trim().slice(0, 180);
      if (compact) userGoals.push(`- 用户交代：${compact}`);
    } else if (msg.role === "assistant") {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const names = msg.toolCalls.map((c) => c.name).join(", ");
        toolLogs.push(`- 发起工具：${names}`);
      }
      const compact = (msg.content ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
      if (compact) assistantNotes.push(`- 阶段结论：${compact}`);
    } else if (msg.role === "tool") {
      const artifactMatch = /已归档至\s+([^\s）)]+)/.exec(msg.content);
      if (artifactMatch?.[1]) {
        artifactRefs.push(`- 归档文件（${msg.name}）：${artifactMatch[1]}`);
      }
      const snippet = msg.content.replace(/\s+/g, " ").trim().slice(0, 140);
      toolLogs.push(`- 工具返回 [${msg.name}${msg.isError ? " 失败" : ""}]：${snippet}`);
    }
  }

  return [
    "<compacted_context_summary>",
    `以上已自动压缩 ${dropped.length} 条较早历史记录以节省上下文并保持专注：`,
    ...userGoals.slice(0, 6),
    ...assistantNotes.slice(-6),
    ...toolLogs.slice(-10),
    ...artifactRefs.slice(-6),
    "</compacted_context_summary>",
  ].join("\n");
}

/**
 * Keeps the original user prompt (index 0) and the latest `keepRecent` messages intact,
 * compacting middle messages into a single structured summary message when estimated
 * tokens exceed `thresholdTokens`.
 */
export function compactLoopMessages(params: {
  systemPrompt: string;
  messages: LoopMessage[];
  thresholdTokens: number;
  keepRecent?: number;
}): CompactionResult {
  const { systemPrompt, messages, thresholdTokens } = params;
  const beforeTokens = estimateLoopMessagesTokens(systemPrompt, messages);
  const keepRecent = Math.max(2, params.keepRecent ?? 4);

  if (beforeTokens <= thresholdTokens || messages.length <= keepRecent + 2) {
    return {
      compacted: false,
      messages,
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  // Ensure we don't split an assistant(toolCalls) message from its trailing tool results.
  let splitIndex = messages.length - keepRecent;
  while (splitIndex > 1 && messages[splitIndex]?.role === "tool") {
    splitIndex -= 1;
  }
  if (splitIndex <= 1) {
    return {
      compacted: false,
      messages,
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  const head = messages[0];
  const dropped = messages.slice(1, splitIndex);
  const tail = messages.slice(splitIndex);

  if (dropped.length === 0) {
    return {
      compacted: false,
      messages,
      beforeTokens,
      afterTokens: beforeTokens,
      droppedCount: 0,
    };
  }

  const summaryMessage: LoopMessage = {
    role: "user",
    content: summarizeDroppedMessages(dropped),
  };

  const nextMessages: LoopMessage[] = [head, summaryMessage, ...tail];
  const afterTokens = estimateLoopMessagesTokens(systemPrompt, nextMessages);
  return {
    compacted: true,
    messages: nextMessages,
    beforeTokens,
    afterTokens,
    droppedCount: dropped.length,
  };
}
