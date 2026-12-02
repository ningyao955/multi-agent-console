import crypto from "node:crypto";
import type { AuthState, PermissionMode, StructuredQuestion } from "@/lib/domain/types";
import {
  resolveEffectivePermissionMode,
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
import { SessionEventLog } from "./event-log";
import { callLlmTurn, type FetchLike, type LoopMessage } from "./llm-client";
import { evaluatePermission, sanitizeArgsPreview } from "./permissions";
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
      : `你可以用 delegate_task 把子差事派给以下子弟（他们只向你禀报，不直接对用户发言）：\n${workers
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
    const systemPrompt =
      request.systemPrompt?.trim() ||
      (request.agent.projectRole === "lead"
        ? defaultLeadSystem(request.agent, workers)
        : defaultWorkerSystem(request.agent as HarnessWorkerSpec));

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
    const structuredQuestion =
      params.toolName === "ask_user_question" ? parseStructuredQuestion(params.args) : undefined;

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
    const messages: LoopMessage[] = [
      ...params.history.map((m) => ({ role: m.role, content: m.content }) as LoopMessage),
      { role: "user", content: params.userText },
    ];

    let totalUsage: TokenUsage | null = null;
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

        const result = await executeBuiltinTool(call.name, call.arguments, {
          workspaceRoot: params.workspaceRoot,
          fetchImpl: this.fetchImpl,
          githubApiBase: this.githubApiBase,
          githubToken: secrets.githubToken,
          allowLocalWebFetch: this.allowLocalWebFetch,
          signal: record.controller.signal,
        });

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
            summary: `${call.name} ${result.ok ? "执行完成" : "执行失败"}`,
            payload: { outputPreview: result.output.slice(0, 240) },
          },
          ephemeralSecretList,
        );

        messages.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: result.output,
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
}
