import crypto from "node:crypto";
import type { AuthState, PermissionMode, StructuredQuestion } from "@/lib/domain/types";
import {
  resolveEffectivePermissionMode,
  type DagNodeSpec,
  type DagPlanInput,
  type HarnessAgentSpec,
  type HarnessHistoryMessage,
  type HarnessTurnSummary,
  type HarnessWorkerSpec,
  type PendingApprovalItem,
  type ResolveRequestBody,
  type StartTurnRequest,
  type StartTurnResponse,
  type ToolName,
  type TurnOutcome,
} from "@/lib/harness/protocol";
import { taskSystemPrompt } from "@/lib/providers/prompts";
import type { TokenUsage } from "@/lib/providers/types";
import { BudgetManager } from "./budget";
import {
  archiveLargeToolOutput,
  compactLoopMessages,
  estimateLoopMessagesTokens,
} from "./compaction";
import { DagScheduler } from "./dag-scheduler";
import { SessionEventLog } from "./event-log";
import { callLlmTurn, type FetchLike, type LoopMessage } from "./llm-client";
import { formatMemoryPromptBlock, MemoryStore } from "./memory";
import { evaluatePermission, sanitizeArgsPreview } from "./permissions";
import { SandboxManager, type DockerExecFn } from "./sandbox";
import { executeBuiltinTool, resolveWithinWorkspace, toolSchemasForRole } from "./tools";
import { prepareTaskWorkspace } from "./workspaces";

export interface HarnessSecrets {
  keysByProvider: Record<string, string>;
  githubToken?: string;
}

export interface HarnessRuntimeOptions {
  workspaceRoot: string;
  dataDir: string;
  fetchImpl?: FetchLike;
  env?: Record<string, string | undefined>;
  githubApiBase?: string;
  allowLocalWebFetch?: boolean;
  dockerExecImpl?: DockerExecFn;
}

interface PendingRequestRecord {
  item: PendingApprovalItem;
  resolve: (body: ResolveRequestBody) => void;
  reject: (err: Error) => void;
}

interface ActiveTurnRecord {
  summary: HarnessTurnSummary;
  controller: AbortController;
  paused: boolean;
  resumeResolvers: (() => void)[];
  donePromise: Promise<TurnOutcome>;
}

function defaultLeadSystem(agent: HarnessAgentSpec, workers: HarnessWorkerSpec[]): string {
  const workerLines =
    workers.length === 0
      ? "目前宗门下暂无子弟，差事由你亲自办理。"
      : `你可以用 delegate_task 派单个子差事，或用 dispatch_parallel_plan 将复杂目标拆解为带依赖关系的 DAG 并行调度多位子弟（他们只向你禀报，不直接对用户发言）：\n${workers
          .map((w) => `- ${w.id}: ${w.name}（${w.duty || w.role}）`)
          .join("\n")}`;
  return [
    `你是宗门「${agent.name}」（宗主 / Lead）。职司：${agent.duty || "统领本宗，分派并复核。"}`,
    "你可以直接调用本机工作区与网络工具完成任务，也可以将专项子任务委派给子弟。",
    workerLines,
    "回答务必基于真实工具返回结果，不得编造文件、命令输出或接口返回值。",
  ].join("\n");
}

function defaultWorkerSystem(worker: HarnessWorkerSpec): string {
  return [
    taskSystemPrompt(worker.duty?.trim() || worker.role || "执行"),
    "你可以调用工具读取、修改工作区或检索资料，完成后向宗主提交结构化汇报。",
    "严禁编造未实际读取或执行的工具结果。",
  ].join("\n");
}

function parseStructuredQuestion(args: Record<string, unknown>): StructuredQuestion | undefined {
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!question) return undefined;
  const rawOptions = Array.isArray(args.options) ? args.options : [];
  const options = rawOptions
    .map((item, idx) => {
      if (!item || typeof item !== "object") return null;
      const rec = item as Record<string, unknown>;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      if (!label) return null;
      const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `opt-${idx + 1}`;
      const description =
        typeof rec.description === "string" && rec.description.trim()
          ? rec.description.trim()
          : undefined;
      return { id, label, ...(description ? { description } : {}) };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
  return {
    question,
    options: options.length > 0 ? options : [{ id: "confirm", label: "继续" }],
    allowCustom: args.allowCustom === true,
  };
}

function sumUsage(a: TokenUsage | null, b: TokenUsage | null): TokenUsage | null {
  if (!a && !b) return null;
  return {
    inputTokens: (a?.inputTokens ?? 0) + (b?.inputTokens ?? 0),
    outputTokens: (a?.outputTokens ?? 0) + (b?.outputTokens ?? 0),
  };
}

function secretValuesList(secrets: HarnessSecrets): string[] {
  const list = Object.values(secrets.keysByProvider).filter((v) => v.length >= 6);
  if (secrets.githubToken && secrets.githubToken.length >= 6) {
    list.push(secrets.githubToken);
  }
  return list;
}

function clearSecrets(secrets: HarnessSecrets) {
  for (const key of Object.keys(secrets.keysByProvider)) {
    secrets.keysByProvider[key] = "";
    delete secrets.keysByProvider[key];
  }
  secrets.githubToken = undefined;
}

export class HarnessRuntime {
  readonly eventLog: SessionEventLog;
  readonly budget: BudgetManager;
  readonly memory: MemoryStore;
  readonly sandbox: SandboxManager;
  readonly dag: DagScheduler;
  readonly workspaceRoot: string;
  readonly dataDir: string;
  private readonly fetchImpl?: FetchLike;
  private readonly env?: Record<string, string | undefined>;
  private readonly githubApiBase?: string;
  private readonly allowLocalWebFetch?: boolean;
  private readonly turns = new Map<string, ActiveTurnRecord>();
  private readonly pendingRequests = new Map<string, PendingRequestRecord>();

  constructor(options: HarnessRuntimeOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.dataDir = options.dataDir;
    this.eventLog = new SessionEventLog(options.dataDir);
    this.budget = new BudgetManager(options.dataDir);
    this.memory = new MemoryStore(options.dataDir);
    this.sandbox = new SandboxManager(options.dataDir, {
      dockerExecImpl: options.dockerExecImpl,
    });
    this.dag = new DagScheduler({
      dataDir: options.dataDir,
      workspaceRoot: options.workspaceRoot,
      onUpdate: async (dagState) => {
        const done = dagState.nodes.filter((n) => n.status === "completed").length;
        await this.eventLog.append({
          id: `evt-${crypto.randomUUID()}`,
          type: "item.started",
          sessionId: dagState.sessionId,
          turnId: `dag-${dagState.dagId}`,
          projectId: dagState.projectId,
          agentId: "dag-scheduler",
          taskId: dagState.taskId,
          at: dagState.updatedAt,
          itemKind: "status",
          status:
            dagState.status === "completed"
              ? "completed"
              : dagState.status === "failed" || dagState.status === "cancelled"
                ? "failed"
                : "running",
          toolName: "dispatch_parallel_plan",
          summary: `并行计划「${dagState.title}」：${done}/${dagState.nodes.length} 完成（${dagState.status}）`,
          payload: { dagState },
        });
      },
    });
    this.fetchImpl = options.fetchImpl;
    this.env = options.env;
    this.githubApiBase = options.githubApiBase;
    this.allowLocalWebFetch = options.allowLocalWebFetch;
  }

  listTurns(): HarnessTurnSummary[] {
    return [...this.turns.values()].map((entry) => ({ ...entry.summary }));
  }

  listPendingRequests(): PendingApprovalItem[] {
    return [...this.pendingRequests.values()].map((entry) => ({ ...entry.item }));
  }

  async waitForTurn(turnId: string): Promise<TurnOutcome | null> {
    const entry = this.turns.get(turnId);
    if (!entry) return null;
    return entry.donePromise;
  }

  async startTurn(
    request: StartTurnRequest,
    secretsInput: HarnessSecrets,
  ): Promise<StartTurnResponse> {
    if (request.agent.model.channel !== "api_key") {
      throw new Error("本机引擎仅支持 HTTP API 模型（api_key），不接入本机 CLI。");
    }
    const providerKey = secretsInput.keysByProvider[request.agent.model.provider]?.trim();
    if (!providerKey) {
      throw new Error(`缺少 ${request.agent.model.provider} 的 API Key，请在通联页填写后重试。`);
    }

    const secrets: HarnessSecrets = {
      keysByProvider: { ...secretsInput.keysByProvider },
      githubToken: secretsInput.githubToken,
    };
    const ephemeralSecretList = secretValuesList(secrets);

    const turnId = `turn-${crypto.randomUUID()}`;
    const startedAt = new Date().toISOString();
    const permissionMode = resolveEffectivePermissionMode(
      request.permissionMode,
      request.agent.permissionMode,
    );
    const controller = new AbortController();

    const summary: HarnessTurnSummary = {
      turnId,
      sessionId: request.sessionId,
      projectId: request.projectId,
      agentId: request.agent.id,
      taskId: request.taskId,
      status: "running",
      permissionMode,
      startedAt,
      updatedAt: startedAt,
    };

    const record: ActiveTurnRecord = {
      summary,
      controller,
      paused: false,
      resumeResolvers: [],
      donePromise: Promise.resolve("completed"),
    };
    this.turns.set(turnId, record);

    let turnWorkspace = this.workspaceRoot;
    let workspaceInfo: Awaited<ReturnType<typeof prepareTaskWorkspace>> | null = null;
    if (request.workspaceDir) {
      turnWorkspace = resolveWithinWorkspace(this.workspaceRoot, request.workspaceDir);
    } else if (request.taskId) {
      workspaceInfo = await prepareTaskWorkspace({
        dataDir: this.dataDir,
        taskId: request.taskId,
        sourceWorkspaceRoot: this.workspaceRoot,
      });
      turnWorkspace = workspaceInfo.workspaceDir;
    }

    if (workspaceInfo) {
      await this.eventLog.append(
        {
          id: `evt-${crypto.randomUUID()}`,
          type: "item.started",
          sessionId: request.sessionId,
          turnId,
          projectId: request.projectId,
          agentId: request.agent.id,
          taskId: request.taskId,
          at: startedAt,
          itemKind: "status",
          status: "completed",
          summary:
            workspaceInfo.mode === "git_worktree" && workspaceInfo.branchName
              ? `已检出独立分支工作区：${workspaceInfo.branchName}`
              : `已分配独立隔离工作区：${workspaceInfo.workspaceDir}`,
          payload: {
            workspaceDir: workspaceInfo.workspaceDir,
            workspaceMode: workspaceInfo.mode,
            workspaceBranch: workspaceInfo.branchName,
          },
        },
        ephemeralSecretList,
      );
    }

    await this.eventLog.append(
      {
        id: `evt-${crypto.randomUUID()}`,
        type: "item.started",
        sessionId: request.sessionId,
        turnId,
        projectId: request.projectId,
        agentId: request.agent.id,
        taskId: request.taskId,
        at: startedAt,
        itemKind: "user_message",
        status: "completed",
        summary: request.userText,
        payload: { text: request.userText },
      },
      ephemeralSecretList,
    );

    const workers = request.workers ?? [];
    const baseSystemPrompt =
      request.systemPrompt?.trim() ||
      (request.agent.projectRole === "lead"
        ? defaultLeadSystem(request.agent, workers)
        : defaultWorkerSystem(request.agent as HarnessWorkerSpec));

    const relevantMemories = await this.memory.retrieveRelevant(
      request.projectId,
      request.userText,
      6,
    );
    const systemPrompt = `${baseSystemPrompt}${formatMemoryPromptBlock(relevantMemories)}`;
    if (relevantMemories.length > 0) {
      await this.eventLog.append(
        {
          id: `evt-${crypto.randomUUID()}`,
          type: "item.started",
          sessionId: request.sessionId,
          turnId,
          projectId: request.projectId,
          agentId: request.agent.id,
          taskId: request.taskId,
          at: new Date().toISOString(),
          itemKind: "status",
          status: "completed",
          summary: `已自动注入 ${relevantMemories.length} 条宗门长期记忆`,
          payload: {
            memoryIds: relevantMemories.map((m) => m.id),
            memoryTitles: relevantMemories.map((m) => m.title),
          },
        },
        ephemeralSecretList,
      );
    }

    record.donePromise = this.runAgentLoop({
      record,
      request,
      agent: request.agent,
      workers,
      sessionId: request.sessionId,
      systemPrompt,
      userText: request.userText,
      history: request.history ?? [],
      permissionMode,
      workspaceRoot: turnWorkspace,
      secrets,
      ephemeralSecretList,
      isSubTurn: false,
    })
      .then((res) => res.outcome)
      .catch(async (error) => {
        const at = new Date().toISOString();
        record.summary.status = "failed";
        record.summary.updatedAt = at;
        await this.eventLog.append(
          {
            id: `evt-${crypto.randomUUID()}`,
            type: "turn.completed",
            sessionId: request.sessionId,
            turnId,
            projectId: request.projectId,
            agentId: request.agent.id,
            taskId: request.taskId,
            at,
            outcome: "failed",
            usage: null,
            error: {
              code: "network",
              httpStatus: null,
              message: error instanceof Error ? error.message : "运行异常",
            },
          },
          ephemeralSecretList,
        );
        return "failed" as TurnOutcome;
      })
      .finally(() => {
        clearSecrets(secrets);
      });

    return {
      turnId,
      sessionId: request.sessionId,
      status: "running",
      permissionMode,
    };
  }

  async pauseTurn(turnId: string): Promise<HarnessTurnSummary | null> {
    const entry = this.turns.get(turnId);
    if (!entry) return null;
    if (entry.summary.status !== "running" && entry.summary.status !== "awaiting_approval") {
      return { ...entry.summary };
    }
    entry.paused = true;
    const at = new Date().toISOString();
    entry.summary.status = "paused";
    entry.summary.updatedAt = at;
    await this.eventLog.append({
      id: `evt-${crypto.randomUUID()}`,
      type: "item.started",
      sessionId: entry.summary.sessionId,
      turnId,
      projectId: entry.summary.projectId,
      agentId: entry.summary.agentId,
      taskId: entry.summary.taskId,
      at,
      itemKind: "status",
      status: "paused",
      summary: "已暂停本轮执行。",
    });
    return { ...entry.summary };
  }

  async resumeTurn(turnId: string): Promise<HarnessTurnSummary | null> {
    const entry = this.turns.get(turnId);
    if (!entry) return null;
    if (!entry.paused) return { ...entry.summary };
    entry.paused = false;
    const at = new Date().toISOString();
    entry.summary.status = "running";
    entry.summary.updatedAt = at;
    await this.eventLog.append({
      id: `evt-${crypto.randomUUID()}`,
      type: "item.started",
      sessionId: entry.summary.sessionId,
      turnId,
      projectId: entry.summary.projectId,
      agentId: entry.summary.agentId,
      taskId: entry.summary.taskId,
      at,
      itemKind: "status",
      status: "resumed",
      summary: "已恢复继续执行。",
    });
    const waiters = entry.resumeResolvers.splice(0, entry.resumeResolvers.length);
    for (const resolve of waiters) resolve();
    return { ...entry.summary };
  }

  async cancelTurn(turnId: string): Promise<HarnessTurnSummary | null> {
    const entry = this.turns.get(turnId);
    if (!entry) return null;
    entry.paused = false;
    entry.controller.abort();
    const waiters = entry.resumeResolvers.splice(0, entry.resumeResolvers.length);
    for (const resolve of waiters) resolve();
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      if (pending.item.turnId === turnId) {
        this.pendingRequests.delete(reqId);
        pending.reject(new Error("cancelled"));
      }
    }
    entry.summary.status = "cancelled";
    entry.summary.updatedAt = new Date().toISOString();
    return { ...entry.summary };
  }

  resolveRequest(requestId: string, body: ResolveRequestBody): PendingApprovalItem | null {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) return null;
    this.pendingRequests.delete(requestId);
    pending.resolve(body);
    return pending.item;
  }

  private async waitIfPaused(record: ActiveTurnRecord): Promise<void> {
    if (!record.paused || record.controller.signal.aborted) return;
    await new Promise<void>((resolve) => {
      record.resumeResolvers.push(resolve);
    });
  }

  private async waitForApproval(params: {
    record: ActiveTurnRecord;
    sessionId: string;
    projectId: string;
    agentId: string;
    taskId?: string;
    toolName: ToolName;
    toolCallId: string;
    args: Record<string, unknown>;
    permissionMode: PermissionMode;
    requireCommandApproval?: boolean;
    ephemeralSecretList: string[];
  }): Promise<
    | { decision: Exclude<AuthState, "pending">; scope?: string; selectedOptionId?: string; answerText?: string }
    | { cancelled: true }
  > {
    const perm = evaluatePermission(params.toolName, params.args, params.permissionMode, {
      requireCommandApproval: params.requireCommandApproval,
    });
    if (perm.decision === "allow") {
      return { decision: "approved" };
    }

    const requestId = `req-${crypto.randomUUID()}`;
    const at = new Date().toISOString();
    const argsPreview = sanitizeArgsPreview(params.args);
    const structuredQuestion: StructuredQuestion | undefined =
      params.toolName === "ask_user_question"
        ? parseStructuredQuestion(params.args)
        : params.toolName === "budget_override"
          ? {
              question: String(params.args.reason ?? "当前 Token 用量已达硬熔断上限，请拍板是否放行："),
              options: [
                {
                  id: "raise_50",
                  label: "追加 50% 预算并继续",
                  description: "临时上调本轮/本差事限额 50%",
                },
                {
                  id: "allow_once",
                  label: "仅放行本次模型调用",
                  description: "只放行下一次模型调用",
                },
                {
                  id: "abort",
                  label: "立即停止本轮",
                  description: "不再继续消耗 Token",
                },
              ],
              allowCustom: false,
            }
          : undefined;

    const item: PendingApprovalItem = {
      requestId,
      sessionId: params.sessionId,
      turnId: params.record.summary.turnId,
      projectId: params.projectId,
      agentId: params.agentId,
      taskId: params.taskId,
      toolName: params.toolName,
      toolCallId: params.toolCallId,
      risk: perm.risk,
      actionType: perm.actionType,
      title: perm.title,
      summary: perm.summary,
      scope: perm.scope,
      impact: perm.impact,
      argsPreview,
      ...(structuredQuestion ? { structuredQuestion } : {}),
      createdAt: at,
    };

    params.record.summary.status = "awaiting_approval";
    params.record.summary.updatedAt = at;

    const resolutionPromise = new Promise<ResolveRequestBody>((resolve, reject) => {
      this.pendingRequests.set(requestId, { item, resolve, reject });
    });

    await this.eventLog.append(
      {
        id: `evt-${crypto.randomUUID()}`,
        type: "request.opened",
        sessionId: params.sessionId,
        turnId: params.record.summary.turnId,
        projectId: params.projectId,
        agentId: params.agentId,
        taskId: params.taskId,
        at,
        requestId,
        toolName: params.toolName,
        toolCallId: params.toolCallId,
        risk: perm.risk,
        actionType: perm.actionType,
        title: perm.title,
        summary: perm.summary,
        scope: perm.scope,
        impact: perm.impact,
        argsPreview,
        ...(structuredQuestion ? { structuredQuestion } : {}),
      },
      params.ephemeralSecretList,
    );

    try {
      const resolution = await resolutionPromise;
      const resolvedAt = new Date().toISOString();
      if (!params.record.paused) {
        params.record.summary.status = "running";
      }
      params.record.summary.updatedAt = resolvedAt;
      await this.eventLog.append(
        {
          id: `evt-${crypto.randomUUID()}`,
          type: "request.resolved",
          sessionId: params.sessionId,
          turnId: params.record.summary.turnId,
          projectId: params.projectId,
          agentId: params.agentId,
          taskId: params.taskId,
          at: resolvedAt,
          requestId,
          decision: resolution.decision,
          scope: resolution.scope,
          ...(resolution.selectedOptionId ? { selectedOptionId: resolution.selectedOptionId } : {}),
          ...(resolution.answerText ? { answerText: resolution.answerText } : {}),
          resolvedBy: "user",
        },
        params.ephemeralSecretList,
      );
      if (
        (resolution.decision === "rejected" || resolution.decision === "scope_changed") &&
        params.toolName !== "budget_override" &&
        params.toolName !== "ask_user_question"
      ) {
        try {
          await this.memory.distillFromApprovalFeedback({
            projectId: params.projectId,
            toolName: params.toolName,
            decision: resolution.decision,
            originalTitle: perm.title,
            originalScope: perm.scope,
            newScope: resolution.scope,
            answerText: resolution.answerText,
            knownSecrets: params.ephemeralSecretList,
          });
        } catch {
          // Never fail turn resolution if memory persistence throws
        }
      }
      return resolution;
    } catch {
      return { cancelled: true };
    }
  }

  private async runAgentLoop(params: {
    record: ActiveTurnRecord;
    request: StartTurnRequest;
    agent: HarnessAgentSpec;
    workers: HarnessWorkerSpec[];
    sessionId: string;
    systemPrompt: string;
    userText: string;
    history: HarnessHistoryMessage[];
    permissionMode: PermissionMode;
    workspaceRoot: string;
    secrets: HarnessSecrets;
    ephemeralSecretList: string[];
    isSubTurn: boolean;
  }): Promise<{ outcome: TurnOutcome; finalText: string; usage: TokenUsage | null }> {
    const { record, request, agent, workers, sessionId, permissionMode, secrets, ephemeralSecretList } = params;
    const turnId = record.summary.turnId;
    const maxSteps = Math.min(Math.max(request.maxSteps ?? 12, 1), 30);
    const tools = toolSchemasForRole(agent.projectRole);
    let messages: LoopMessage[] = [
      ...params.history.map((m) => ({ role: m.role, content: m.content }) as LoopMessage),
      { role: "user", content: params.userText },
    ];

    let totalUsage: TokenUsage | null = null;
    let turnTokensSpent = 0;
    let turnLimitOverride: number | undefined;
    let taskLimitOverride: number | undefined;
    let dailyLimitOverride: number | undefined;
    let lastText = "";

    const finishTurn = async (
      outcome: TurnOutcome,
      finalText: string,
      error?: { code: "no_key" | "bad_key_format" | "incomplete" | "auth_failed" | "bad_base_url" | "model_not_found" | "bad_request" | "rate_limited" | "timeout" | "network" | "server_error" | "console_unreachable"; httpStatus?: number | null; retryAfterMs?: number; message: string },
    ) => {
      const at = new Date().toISOString();
      if (!params.isSubTurn) {
        record.summary.status = outcome;
        record.summary.updatedAt = at;
        await this.eventLog.append(
          {
            id: `evt-${crypto.randomUUID()}`,
            type: "turn.completed",
            sessionId,
            turnId,
            projectId: request.projectId,
            agentId: agent.id,
            taskId: request.taskId,
            at,
            outcome,
            finalText,
            usage: totalUsage,
            ...(error ? { error } : {}),
          },
          ephemeralSecretList,
        );
      }
      return { outcome, finalText, usage: totalUsage };
    };

    for (let step = 0; step < maxSteps; step += 1) {
      await this.waitIfPaused(record);
      if (record.controller.signal.aborted) {
        return finishTurn("cancelled", "本轮执行已中止。");
      }

      const apiKey = secrets.keysByProvider[agent.model.provider]?.trim() ?? "";
      if (!apiKey) {
        return finishTurn("failed", `缺少 ${agent.model.provider} API Key。`, {
          code: "no_key",
          httpStatus: 401,
          message: `在通联里填 ${agent.model.provider} 的密钥。`,
        });
      }

      // 1. Automatic Context Compaction before model invocation
      const budgetSnap = await this.budget.getSnapshot(request.projectId);
      const compacted = compactLoopMessages({
        systemPrompt: params.systemPrompt,
        messages,
        thresholdTokens: budgetSnap.policy.compactionThresholdTokens,
      });
      if (compacted.compacted) {
        messages = compacted.messages;
        await this.budget.recordCompaction(request.projectId);
        await this.eventLog.append(
          {
            id: `evt-${crypto.randomUUID()}`,
            type: "item.started",
            sessionId,
            turnId,
            projectId: request.projectId,
            agentId: agent.id,
            taskId: request.taskId,
            at: new Date().toISOString(),
            itemKind: "status",
            status: "completed",
            summary: `已自动压缩上下文：约 ${compacted.beforeTokens} → ${compacted.afterTokens} tokens（归并 ${compacted.droppedCount} 条历史）`,
            payload: {
              beforeTokens: compacted.beforeTokens,
              afterTokens: compacted.afterTokens,
              droppedCount: compacted.droppedCount,
            },
          },
          ephemeralSecretList,
        );
      }

      // 2. Runtime Hard Budget Circuit-Breaker BEFORE every model call
      const estimatedNextTokens = estimateLoopMessagesTokens(params.systemPrompt, messages);
      const preCheck = await this.budget.checkPreCall({
        projectId: request.projectId,
        taskId: request.taskId,
        turnTokensSpent,
        estimatedNextTokens,
        turnLimitOverride,
        taskLimitOverride,
        dailyLimitOverride,
      });
      if (!preCheck.ok) {
        const budgetDecision = await this.waitForApproval({
          record,
          sessionId,
          projectId: request.projectId,
          agentId: agent.id,
          taskId: request.taskId,
          toolName: "budget_override",
          toolCallId: `budget-${turnId}-${step}`,
          args: {
            scope: preCheck.scope ?? "turn",
            spent: preCheck.spent ?? 0,
            projected: preCheck.projected ?? 0,
            limit: preCheck.limit ?? 0,
            reason: preCheck.reason ?? "Token 预算触达熔断上限",
          },
          permissionMode,
          ephemeralSecretList,
        });
        if ("cancelled" in budgetDecision) {
          return finishTurn("cancelled", "本轮执行已中止。");
        }
        if (
          budgetDecision.decision === "rejected" ||
          budgetDecision.selectedOptionId === "abort"
        ) {
          return finishTurn("rejected", preCheck.reason ?? "运行时预算熔断：用户选择停止本轮执行。");
        }
        const bumpRatio = budgetDecision.selectedOptionId === "raise_50" ? 1.5 : 1.0;
        const baseLimit = preCheck.limit ?? estimatedNextTokens;
        const nextLimit = Math.max(
          Math.ceil(baseLimit * bumpRatio),
          (preCheck.projected ?? baseLimit) + 25_000,
        );
        if (preCheck.scope === "turn") turnLimitOverride = nextLimit;
        else if (preCheck.scope === "task") taskLimitOverride = nextLimit;
        else if (preCheck.scope === "daily") dailyLimitOverride = nextLimit;
      }

      const llm = await callLlmTurn(
        {
          provider: agent.model.provider,
          modelId: agent.model.modelId,
          apiKey,
          system: params.systemPrompt,
          messages,
          tools,
          maxOutputTokens: request.maxOutputTokens,
          timeoutMs: request.timeoutMs,
        },
        {
          fetchImpl: this.fetchImpl,
          env: this.env,
          signal: record.controller.signal,
        },
      );

      if (record.controller.signal.aborted) {
        return finishTurn("cancelled", "本轮执行已中止。");
      }

      totalUsage = sumUsage(totalUsage, llm.usage);
      if (llm.usage) {
        turnTokensSpent += (llm.usage.inputTokens ?? 0) + (llm.usage.outputTokens ?? 0);
        await this.budget.recordUsage(request.projectId, request.taskId, llm.usage);
      }

      if (!llm.ok) {
        const errMsg = llm.error?.message ?? "模型调用失败";
        return finishTurn("failed", errMsg, llm.error);
      }

      if (llm.text) lastText = llm.text;

      if (llm.toolCalls.length === 0) {
        if (!params.isSubTurn) {
          await this.eventLog.append(
            {
              id: `evt-${crypto.randomUUID()}`,
              type: "item.started",
              sessionId,
              turnId,
              projectId: request.projectId,
              agentId: agent.id,
              taskId: request.taskId,
              at: new Date().toISOString(),
              itemKind: "assistant_message",
              status: "completed",
              summary: llm.text.slice(0, 160) || "完成回复",
              payload: { text: llm.text },
            },
            ephemeralSecretList,
          );
        }
        return finishTurn("completed", llm.text);
      }

      messages.push({
        role: "assistant",
        content: llm.text,
        toolCalls: llm.toolCalls,
      });

      for (const call of llm.toolCalls) {
        await this.waitIfPaused(record);
        if (record.controller.signal.aborted) {
          return finishTurn("cancelled", "本轮执行已中止。");
        }

        await this.eventLog.append(
          {
            id: `evt-${crypto.randomUUID()}`,
            type: "item.started",
            sessionId,
            turnId,
            projectId: request.projectId,
            agentId: agent.id,
            taskId: request.taskId,
            at: new Date().toISOString(),
            itemKind: "tool_call",
            status: "running",
            toolName: call.name,
            toolCallId: call.id,
            summary: `${agent.name} 调用工具 ${call.name}`,
            payload: { args: sanitizeArgsPreview(call.arguments) },
          },
          ephemeralSecretList,
        );

        const approval = await this.waitForApproval({
          record,
          sessionId,
          projectId: request.projectId,
          agentId: agent.id,
          taskId: request.taskId,
          toolName: call.name,
          toolCallId: call.id,
          args: call.arguments,
          permissionMode,
          requireCommandApproval: Boolean(request.taskId),
          ephemeralSecretList,
        });

        if ("cancelled" in approval) {
          return finishTurn("cancelled", "本轮执行已中止。");
        }

        if (approval.decision === "rejected") {
          await this.eventLog.append(
            {
              id: `evt-${crypto.randomUUID()}`,
              type: "item.started",
              sessionId,
              turnId,
              projectId: request.projectId,
              agentId: agent.id,
              taskId: request.taskId,
              at: new Date().toISOString(),
              itemKind: "tool_result",
              status: "failed",
              toolName: call.name,
              toolCallId: call.id,
              summary: `用户驳回了 ${call.name}，停止执行。`,
            },
            ephemeralSecretList,
          );
          return finishTurn("rejected", "用户已驳回该工具调用，本轮停止。");
        }

        if (approval.decision === "scope_changed") {
          const note = `用户修改了授权范围：${approval.scope ?? "（未填）"}。原工具调用未执行，请按新范围调整方案或直接禀报。`;
          await this.eventLog.append(
            {
              id: `evt-${crypto.randomUUID()}`,
              type: "item.started",
              sessionId,
              turnId,
              projectId: request.projectId,
              agentId: agent.id,
              taskId: request.taskId,
              at: new Date().toISOString(),
              itemKind: "tool_result",
              status: "completed",
              toolName: call.name,
              toolCallId: call.id,
              summary: `已按新范围回传给 ${agent.name}。`,
            },
            ephemeralSecretList,
          );
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: note,
            isError: true,
          });
          continue;
        }

        if (call.name === "delegate_task") {
          const delegated = await this.runDelegation({
            record,
            request,
            lead: agent,
            workers,
            callArgs: call.arguments,
            toolCallId: call.id,
            leadSessionId: sessionId,
            inheritedMode: permissionMode,
            workspaceRoot: params.workspaceRoot,
            secrets,
            ephemeralSecretList,
          });
          totalUsage = sumUsage(totalUsage, delegated.usage);
          if (delegated.outcome === "rejected") {
            return finishTurn("rejected", "子弟执行期间授权被驳回，本轮停止。");
          }
          if (delegated.outcome === "cancelled") {
            return finishTurn("cancelled", "本轮执行已中止。");
          }
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: delegated.output,
            isError: delegated.outcome === "failed",
          });
          continue;
        }

        if (call.name === "ask_user_question") {
          const answerSummary = [
            approval.selectedOptionId ? `选项ID：${approval.selectedOptionId}` : "",
            approval.answerText ? `用户答复：${approval.answerText}` : "",
            approval.scope ? `范围补充：${approval.scope}` : "",
          ]
            .filter(Boolean)
            .join("；") || "用户已确认继续。";
          await this.eventLog.append(
            {
              id: `evt-${crypto.randomUUID()}`,
              type: "item.started",
              sessionId,
              turnId,
              projectId: request.projectId,
              agentId: agent.id,
              taskId: request.taskId,
              at: new Date().toISOString(),
              itemKind: "tool_result",
              status: "completed",
              toolName: call.name,
              toolCallId: call.id,
              summary: `用户已拍板：${answerSummary}`,
            },
            ephemeralSecretList,
          );
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: answerSummary,
          });
          continue;
        }

        if (call.name === "dispatch_parallel_plan") {
          const dagOutcome = await this.runParallelDag({
            record,
            request,
            lead: agent,
            workers,
            callArgs: call.arguments,
            toolCallId: call.id,
            leadSessionId: sessionId,
            inheritedMode: permissionMode,
            secrets,
            ephemeralSecretList,
          });
          totalUsage = sumUsage(totalUsage, dagOutcome.usage);
          if (dagOutcome.outcome === "cancelled") {
            return finishTurn("cancelled", "本轮执行已中止。");
          }
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: dagOutcome.output,
            isError: dagOutcome.outcome === "failed",
          });
          continue;
        }

        if (call.name === "budget_override") {
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: "预算放行已完成。",
          });
          continue;
        }

        if (call.name === "merge_dag_branches") {
          const dagId = String(call.arguments.dagId ?? "").trim();
          const merged = dagId ? await this.dag.mergeRun(dagId) : null;
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: merged?.mergeResult?.message ?? `未找到可合并的并行计划 ${dagId || "（空）"}。`,
            isError: !merged?.mergeResult?.ok,
          });
          continue;
        }

        const sandboxConfig = await this.sandbox.getConfig();
        const result = await executeBuiltinTool(call.name, call.arguments, {
          workspaceRoot: params.workspaceRoot,
          fetchImpl: this.fetchImpl,
          githubApiBase: this.githubApiBase,
          githubToken: secrets.githubToken,
          allowLocalWebFetch: this.allowLocalWebFetch,
          signal: record.controller.signal,
          sandboxConfig,
          dockerProbe: () => this.sandbox.probeDocker(),
          baseEnv: this.env,
        });

        const archived = await archiveLargeToolOutput({
          dataDir: this.dataDir,
          projectId: request.projectId,
          turnId,
          step,
          toolName: call.name,
          output: result.output,
          maxInlineChars: budgetSnap.policy.maxInlineToolChars,
          secrets: ephemeralSecretList,
        });
        if (archived.archived) {
          await this.budget.recordArtifactArchived(request.projectId);
        }

        await this.eventLog.append(
          {
            id: `evt-${crypto.randomUUID()}`,
            type: "item.started",
            sessionId,
            turnId,
            projectId: request.projectId,
            agentId: agent.id,
            taskId: request.taskId,
            at: new Date().toISOString(),
            itemKind: "tool_result",
            status: result.ok ? "completed" : "failed",
            toolName: call.name,
            toolCallId: call.id,
            summary: `${call.name} ${result.ok ? "执行完成" : "执行失败"}${archived.archived ? "（超长输出已归档）" : ""}`,
            payload: {
              outputPreview: archived.inlineContent.slice(0, 240),
              ...(archived.artifactPath ? { artifactPath: archived.artifactPath } : {}),
            },
          },
          ephemeralSecretList,
        );

        messages.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: archived.inlineContent,
          isError: !result.ok,
        });
      }
    }

    return finishTurn("completed", lastText || "已达单轮最大工具步数，暂告一段落。");
  }

  private async runDelegation(params: {
    record: ActiveTurnRecord;
    request: StartTurnRequest;
    lead: HarnessAgentSpec;
    workers: HarnessWorkerSpec[];
    callArgs: Record<string, unknown>;
    toolCallId: string;
    leadSessionId: string;
    inheritedMode: PermissionMode;
    workspaceRoot: string;
    secrets: HarnessSecrets;
    ephemeralSecretList: string[];
  }): Promise<{ outcome: TurnOutcome; output: string; usage: TokenUsage | null }> {
    const { lead, workers, callArgs, leadSessionId, inheritedMode, ephemeralSecretList } = params;
    if (lead.projectRole !== "lead") {
      return { outcome: "failed", output: "只有宗主才能派活给子弟。", usage: null };
    }
    const workerId = String(callArgs.workerId ?? "").trim();
    const goal = String(callArgs.goal ?? "").trim();
    const outOfScope = String(callArgs.outOfScope ?? "").trim();
    const artifact = String(callArgs.artifact ?? "方案").trim();

    const worker = workers.find((w) => w.id === workerId);
    if (!worker || worker.projectRole !== "worker" || worker.canTalkToUser !== false || worker.reportsTo !== lead.id) {
      return {
        outcome: "failed",
        output: `无法派活：未找到隶属宗主 ${lead.id} 的子弟 ${workerId || "（空）"}。`,
        usage: null,
      };
    }
    if (worker.model.channel !== "api_key") {
      return {
        outcome: "failed",
        output: `子弟 ${worker.name} 必须绑定 HTTP API 模型（api_key）。`,
        usage: null,
      };
    }
    const workerKey = params.secrets.keysByProvider[worker.model.provider]?.trim();
    if (!workerKey) {
      return {
        outcome: "failed",
        output: `子弟 ${worker.name} 缺少 ${worker.model.provider} 的 API Key。`,
        usage: null,
      };
    }

    const effectiveWorkerMode = resolveEffectivePermissionMode(
      undefined,
      worker.permissionMode,
      inheritedMode,
    );

    await this.eventLog.append(
      {
        id: `evt-${crypto.randomUUID()}`,
        type: "item.started",
        sessionId: leadSessionId,
        turnId: params.record.summary.turnId,
        projectId: params.request.projectId,
        agentId: lead.id,
        taskId: params.request.taskId,
        at: new Date().toISOString(),
        itemKind: "delegation",
        status: "running",
        toolName: "delegate_task",
        toolCallId: params.toolCallId,
        summary: `${lead.name} 派活给 ${worker.name}：${goal}`,
        payload: {
          workerId: worker.id,
          workerName: worker.name,
          goal,
          permissionMode: effectiveWorkerMode,
        },
      },
      ephemeralSecretList,
    );

    const workerUserPrompt = [
      `目标：${goal}`,
      `不做什么：${outOfScope || "（无）"}`,
      `负责人：${lead.name}`,
      `输出模板：${artifact}`,
      "完成标准：对照目标与边界自查，向宗主提交真实可核验的结果。",
    ].join("\n");

    let workerWorkspace = params.workspaceRoot;
    let workerWorkspaceBranch: string | undefined;
    if (params.request.taskId && callArgs.isolateBranch === true) {
      const subWs = await prepareTaskWorkspace({
        dataDir: this.dataDir,
        taskId: `${params.request.taskId}-${worker.id}`,
        sourceWorkspaceRoot: this.workspaceRoot,
      });
      workerWorkspace = subWs.workspaceDir;
      workerWorkspaceBranch = subWs.branchName;
    }

    const workerSessionId = `sub-${params.toolCallId}`;
    const result = await this.runAgentLoop({
      record: params.record,
      request: params.request,
      agent: worker,
      workers: [],
      sessionId: workerSessionId,
      systemPrompt: defaultWorkerSystem(worker),
      userText: workerUserPrompt,
      history: [],
      permissionMode: effectiveWorkerMode,
      workspaceRoot: workerWorkspace,
      secrets: params.secrets,
      ephemeralSecretList,
      isSubTurn: true,
    });

    await this.eventLog.append(
      {
        id: `evt-${crypto.randomUUID()}`,
        type: "item.started",
        sessionId: leadSessionId,
        turnId: params.record.summary.turnId,
        projectId: params.request.projectId,
        agentId: worker.id,
        taskId: params.request.taskId,
        at: new Date().toISOString(),
        itemKind: "worker_report",
        status: result.outcome === "completed" ? "completed" : "failed",
        toolCallId: params.toolCallId,
        summary: `${worker.name} 向 ${lead.name} 禀报：${result.finalText.slice(0, 120)}`,
        payload: {
          workerId: worker.id,
          workerName: worker.name,
          reportsTo: lead.id,
          outcome: result.outcome,
          report: result.finalText,
          ...(workerWorkspaceBranch ? { workspaceBranch: workerWorkspaceBranch } : {}),
        },
      },
      ephemeralSecretList,
    );

    return {
      outcome: result.outcome,
      output: result.finalText,
      usage: result.usage,
    };
  }

  private async runParallelDag(params: {
    record: ActiveTurnRecord;
    request: StartTurnRequest;
    lead: HarnessAgentSpec;
    workers: HarnessWorkerSpec[];
    callArgs: Record<string, unknown>;
    toolCallId: string;
    leadSessionId: string;
    inheritedMode: PermissionMode;
    secrets: HarnessSecrets;
    ephemeralSecretList: string[];
  }): Promise<{ outcome: TurnOutcome; output: string; usage: TokenUsage | null }> {
    const { lead, workers, callArgs, leadSessionId, inheritedMode, ephemeralSecretList } = params;
    if (lead.projectRole !== "lead") {
      return { outcome: "failed", output: "只有宗主才能发起并行 DAG 调度。", usage: null };
    }

    const rawNodes = Array.isArray(callArgs.nodes) ? callArgs.nodes : [];
    const nodes: DagNodeSpec[] = rawNodes
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item, idx) => ({
        id: String(item.id ?? `node-${idx + 1}`).trim(),
        title: String(item.title ?? item.goal ?? `节点 ${idx + 1}`).trim(),
        workerId: String(item.workerId ?? "").trim(),
        goal: String(item.goal ?? "").trim(),
        outOfScope: typeof item.outOfScope === "string" ? item.outOfScope.trim() : undefined,
        artifact: typeof item.artifact === "string" ? item.artifact.trim() : undefined,
        dependsOn: Array.isArray(item.dependsOn)
          ? item.dependsOn.map((d) => String(d).trim()).filter(Boolean)
          : [],
        isolateBranch: item.isolateBranch !== false,
      }));

    const plan: DagPlanInput = {
      projectId: params.request.projectId,
      sessionId: leadSessionId,
      taskId: params.request.taskId,
      title: String(callArgs.title ?? "并行子弟协作计划").trim(),
      maxConcurrency: typeof callArgs.maxConcurrency === "number" ? callArgs.maxConcurrency : 3,
      // Default to false: leave isolated worktree branches for review unless explicitly requested AND approved.
      autoMerge: callArgs.autoMerge === true,
      nodes,
    };

    let aggUsage: TokenUsage | null = null;
    try {
      const finalState = await this.dag.executePlan(
        plan,
        async ({ dagId, node, workspaceDir, workspaceBranch, upstreamOutputs }) => {
          const worker = workers.find((w) => w.id === node.workerId);
          if (
            !worker ||
            worker.projectRole !== "worker" ||
            worker.canTalkToUser !== false ||
            worker.reportsTo !== lead.id
          ) {
            return {
              ok: false,
              output: `未找到隶属宗主 ${lead.id} 的子弟 ${node.workerId}`,
              error: `无效子弟 ${node.workerId}`,
            };
          }
          if (worker.model.channel !== "api_key" || !params.secrets.keysByProvider[worker.model.provider]?.trim()) {
            return {
              ok: false,
              workerName: worker.name,
              output: `子弟 ${worker.name} 未配置可用的 HTTP API 密钥。`,
              error: "缺少 API Key",
            };
          }

          const effectiveWorkerMode = resolveEffectivePermissionMode(
            undefined,
            worker.permissionMode,
            inheritedMode,
          );
          const upstreamSection =
            Object.keys(upstreamOutputs).length > 0
              ? [
                  "【上游子弟前置成果】",
                  ...Object.entries(upstreamOutputs).map(([depId, text]) => `- [${depId}]: ${text}`),
                ].join("\n")
              : "";

          const workerMemories = await this.memory.retrieveRelevant(
            params.request.projectId,
            node.goal,
            4,
          );
          const workerSystem = `${defaultWorkerSystem(worker)}${formatMemoryPromptBlock(workerMemories)}`;
          const workerPrompt = [
            `并行计划节点：${node.id}（${node.title}）`,
            `目标：${node.goal}`,
            `不做什么：${node.outOfScope || "（无）"}`,
            `输出模板：${node.artifact || "方案"}`,
            workspaceBranch ? `隔离分支：${workspaceBranch}` : "",
            upstreamSection,
          ]
            .filter(Boolean)
            .join("\n");

          const res = await this.runAgentLoop({
            record: params.record,
            request: params.request,
            agent: worker,
            workers: [],
            sessionId: `dag-${dagId}-${node.id}`,
            systemPrompt: workerSystem,
            userText: workerPrompt,
            history: [],
            permissionMode: effectiveWorkerMode,
            workspaceRoot: workspaceDir,
            secrets: params.secrets,
            ephemeralSecretList,
            isSubTurn: true,
          });
          aggUsage = sumUsage(aggUsage, res.usage);

          await this.eventLog.append(
            {
              id: `evt-${crypto.randomUUID()}`,
              type: "item.started",
              sessionId: leadSessionId,
              turnId: params.record.summary.turnId,
              projectId: params.request.projectId,
              agentId: worker.id,
              taskId: params.request.taskId,
              at: new Date().toISOString(),
              itemKind: "worker_report",
              status: res.outcome === "completed" ? "completed" : "failed",
              toolCallId: `${params.toolCallId}:${node.id}`,
              summary: `[DAG:${node.id}] ${worker.name} 禀报：${res.finalText.slice(0, 120)}`,
              payload: {
                dagId,
                nodeId: node.id,
                workerId: worker.id,
                workerName: worker.name,
                outcome: res.outcome,
                report: res.finalText,
                ...(workspaceBranch ? { workspaceBranch } : {}),
              },
            },
            ephemeralSecretList,
          );

          return {
            ok: res.outcome === "completed",
            workerName: worker.name,
            output: res.finalText,
            error: res.outcome === "completed" ? undefined : res.finalText,
          };
        },
        params.record.controller.signal,
        {
          beforeMerge: async ({ dagId, branches, repoRoot }) => {
            const targetIntegrationBranch = `yishitang/dag-${dagId}`;
            const approval = await this.waitForApproval({
              record: params.record,
              sessionId: leadSessionId,
              projectId: params.request.projectId,
              agentId: lead.id,
              taskId: params.request.taskId,
              toolName: "merge_dag_branches",
              toolCallId: `${params.toolCallId}:merge`,
              args: {
                dagId,
                branches,
                targetIntegrationBranch,
                repoRoot,
              },
              permissionMode: inheritedMode,
              ephemeralSecretList,
            });
            if ("cancelled" in approval) {
              return { approved: false, reason: "本轮执行已中止，未合并子弟分支。" };
            }
            if (approval.decision === "approved") {
              return { approved: true };
            }
            if (approval.decision === "scope_changed") {
              return {
                approved: false,
                reason: `用户调整了合并范围（${approval.scope ?? "未填"}），已跳过自动合并，分支已保留：${branches.join(", ")}。`,
              };
            }
            return {
              approved: false,
              reason: `用户已驳回分支合并，已保留 ${branches.length} 条子弟分支供人工核对：${branches.join(", ")}。`,
            };
          },
        },
      );

      const lines = [
        `并行计划「${finalState.title}」（${finalState.dagId}）状态：${finalState.status}`,
        ...finalState.nodes.map(
          (n) =>
            `- [${n.id}] ${n.title}（${n.workerName ?? n.workerId}）：${n.status}${
              n.workspaceBranch ? ` · 分支 ${n.workspaceBranch}` : ""
            }${n.output ? `\n  回报：${n.output.slice(0, 400)}` : n.error ? `\n  原因：${n.error}` : ""}`,
        ),
        finalState.mergeResult ? `分支集成：${finalState.mergeResult.message}` : "",
      ].filter(Boolean);

      return {
        outcome:
          finalState.status === "cancelled"
            ? "cancelled"
            : finalState.status === "failed"
              ? "failed"
              : "completed",
        output: lines.join("\n"),
        usage: aggUsage,
      };
    } catch (error) {
      return {
        outcome: "failed",
        output: error instanceof Error ? error.message : "并行计划调度失败",
        usage: aggUsage,
      };
    }
  }
}
