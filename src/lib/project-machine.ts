import type {
  Agent,
  AuthorizationEnvelope,
  AuthRequest,
  PermissionMode,
  Role,
  Session,
  SessionMessage,
  StructuredQuestion,
  Task,
  User,
} from "./domain/types";
import type {
  HarnessEvent,
  HarnessStatus,
  HarnessTurnSummary,
  PendingApprovalItem,
} from "./harness/protocol";
import {
  DEFAULT_CHECK_INTERVAL,
  availabilityHint,
  disableAllMonitors,
  dispatchBlockReason,
  isBotOffline,
  isConsoleUnreachable,
  isoHoursAgo,
  monitorEnabled,
  restoreMonitors,
  type Alert,
  type CheckError,
  type CiFailure,
  type Escalation,
  type ModelBinding,
  type MonitorConfig,
  type MonitorEvent,
  type MonitorThreshold,
  type MonitorType,
  type Project,
  type ResumeMap,
  type RuntimeFault,
  type TraceEntry,
  type WatchdogMessage,
} from "./domain/project";
import { evaluateMonitors, type Finding } from "./monitors/evaluate";
import { availabilityForCode, ERROR_TEXT, IMMEDIATE_OFFLINE_CODES } from "./providers/errors";
import {
  APPROVAL,
  APPROVE,
  LEAD,
  MARKED_DRIFT,
  MONITOR_LABEL,
  NOTIFY_LEAD,
  PATROL_EVENT,
  REJECT,
  NOTIFY_USER,
  TRACE_NOTIFY,
  SCAN_WHILE_CLOSED,
  TRACE_WATCHDOG_BACK,
  TRACE_WATCHDOG_DOWN,
  WATCHDOG,
  WORKER,
} from "./ui-terms";
import {
  FIXED_WATCHDOG_REPLY,
  screenWatchdogOutput,
} from "./providers/prompts";
import type { InvokeResult, TokenUsage } from "./providers/types";
import { specializeCliRef } from "./providers";

export interface MachineState {
  users: User[];
  agents: Agent[];
  tasks: Task[];
  auths: AuthRequest[];
  sessions: Session[];
  messages: SessionMessage[];
  projects: Project[];
  alerts: Alert[];
  events: MonitorEvent[];
  traces: TraceEntry[];
  watchdogMessages: WatchdogMessage[];
  faults: RuntimeFault[];
  ciFailures: CiFailure[];
  emittedKeys: string[];
  usage: Record<string, number>;
  /** Calls that returned no token counts. Persisted. Not an estimate. */
  usageUnknownCalls?: Record<string, number>;
  /** In-memory only. A reload starts this empty. */
  callFailures?: Record<string, number>;
  /** One banner when the credentials route itself cannot be reached. */
  consoleBanner?: string | null;
  monitorResume: Record<string, ResumeMap>;
  dispatchError: string | null;
  notice: { projectId: string; text: string } | null;
  selectedSessionId: string | null;
  submitAttempted?: boolean;
  harnessStatus?: HarnessStatus;
  harnessEvents?: HarnessEvent[];
  activeTurns?: Record<string, HarnessTurnSummary>;
}

export interface BotDraft {
  name: string;
  duty: string;
  model: ModelBinding;
}

export interface CreateProjectInput {
  projectId?: string;
  name: string;
  goal: string;
  ownerUserId: string;
  lead: BotDraft;
  workers: BotDraft[];
  watchdogEnabled: boolean;
  watchdogModel: ModelBinding;
  checkInterval: string;
  escalation: Escalation;
  monitors: MonitorConfig[];
  resume: ResumeMap;
}

export type ProjectAction =
  | { type: "create-project"; input: CreateProjectInput }
  | { type: "delete-project"; projectId: string }
  | { type: "set-watchdog-enabled"; projectId: string; enabled: boolean }
  | { type: "set-monitor-enabled"; projectId: string; monitorType: MonitorType; enabled: boolean }
  | {
      type: "patch-monitor";
      projectId: string;
      monitorType: MonitorType;
      threshold: MonitorThreshold;
      source: string;
    }
  | { type: "patch-watchdog"; projectId: string; checkInterval?: string; escalation?: Escalation }
  | { type: "acknowledge-alert"; id: string }
  | { type: "watchdog-send"; projectId: string; text: string }
  | { type: "scan-monitors"; projectId: string }
  | { type: "scan-quiet"; projectId: string }
  | { type: "scan-all-quiet" }
  | { type: "construct-monitor"; projectId: string; monitorType: MonitorType }
  | { type: "mark-drift"; taskId: string }
  | {
      type: "apply-availability";
      updates: {
        agentId: string;
        availability: ModelBinding["availability"];
        checkedAt: string;
        checkError?: CheckError | null;
      }[];
      blockIds: string[];
    }
  | {
      type: "recover-agent";
      agentId: string;
      availability: ModelBinding["availability"];
      checkedAt: string;
      checkError?: CheckError | null;
    }
  | { type: "set-agent-model"; agentId: string; model: ModelBinding; usage?: TokenUsage | null }
  | { type: "watchdog-mock-reply"; projectId: string }
  | {
      type: "settle-model-call";
      projectId: string;
      agentId: string;
      taskId?: string;
      kind: "watchdog" | "task";
      result: InvokeResult;
    }
  | {
      type: "apply-credential-probe";
      probe:
        | { ok: true; configured: { credentialRef: string; configured: boolean }[] }
        | { ok: false };
    }
  | { type: "retry-task"; taskId: string }
  | {
      type: "record-check";
      projectId: string;
      agentId: string;
      latencyMs: number;
      usage: TokenUsage | null;
    }
  | { type: "add-usage"; projectId: string; amount: number }
  | { type: "simulate-ci"; projectId: string }
  | { type: "clear-notice" }
  | { type: "set-agent-permission-mode"; agentId: string; permissionMode: PermissionMode }
  | { type: "set-session-permission-mode"; sessionId: string; permissionMode: PermissionMode }
  | { type: "set-harness-status"; status: HarnessStatus }
  | { type: "harness-event"; event: HarnessEvent }
  | { type: "sync-harness-pending"; requests: PendingApprovalItem[] }
  | { type: "update-turn-summary"; turn: HarnessTurnSummary }
  | {
      type: "accept-intake-task";
      projectId: string;
      taskId: string;
      sessionId: string;
      title: string;
      body: string;
      author: string;
      sourceThreadKey: string;
      authorizationEnvelope: AuthorizationEnvelope;
      at: string;
    }
  | {
      type: "append-followup-message";
      sessionId: string;
      author: string;
      body: string;
      at: string;
    };

function nowIso(): string {
  return new Date().toISOString();
}

function uid(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function dutyRole(duty: string): Role {
  if (duty.includes("调研") || duty.includes("研究")) return "研究";
  if (duty.includes("质检") || duty.includes("审")) return "审阅";
  if (duty.includes("市场") || duty.includes("协调") || duty.includes("负责")) return "协调";
  return "执行";
}

function stampBinding(model: ModelBinding, agentId: string): ModelBinding {
  return {
    provider: model.provider,
    modelId: model.modelId,
    channel: model.channel,
    credentialRef:
      model.channel === "cli" ? specializeCliRef(model.credentialRef, agentId) : model.credentialRef,
    availability: model.availability,
    checkedAt: model.checkedAt,
    checkError: model.checkError ?? null,
    checkLatencyMs: model.checkLatencyMs,
  };
}

function replaceProject<T extends MachineState>(state: T, project: Project): T {
  return {
    ...state,
    projects: state.projects.map((item) => (item.id === project.id ? project : item)),
  };
}

function evalInput(state: MachineState, projectId: string, now: string) {
  return {
    tasks: state.tasks,
    auths: state.auths,
    agents: state.agents,
    sessions: state.sessions,
    messages: state.messages,
    faults: state.faults,
    ciFailures: state.ciFailures,
    usage: state.usage[projectId] ?? 0,
    usageUnknown: state.usageUnknownCalls?.[projectId] ?? 0,
    now,
  };
}

function deliver<T extends MachineState>(state: T, project: Project, findings: Finding[], now: string): T {
  if (!project.watchdog.enabled) return state;
  const fresh = findings.filter((finding) => !state.emittedKeys.includes(finding.key));
  if (fresh.length === 0) return state;

  const lead = state.agents.find((agent) => agent.id === project.leadAgentId);
  const watchdog = state.agents.find((agent) => agent.id === project.watchdog.agentId);
  let sessions = state.sessions;
  let messages = state.messages;
  let watchdogMessages = state.watchdogMessages;
  let traces = state.traces;
  let alerts = state.alerts;
  let events = state.events;
  const keys = [...state.emittedKeys];
  const notifyUser =
    project.watchdog.escalation === "notify_user" || project.watchdog.escalation === "both";
  const notifyLead =
    project.watchdog.escalation === "notify_lead" || project.watchdog.escalation === "both";
  const watchdogDown = isBotOffline(watchdog);

  let leadSessionId: string | null = null;
  if (!watchdogDown && notifyLead && lead) {
    const inbox = ensureLeadInbox(sessions, project, now);
    sessions = inbox.sessions;
    leadSessionId = inbox.sessionId;
  }

  for (const finding of fresh) {
    keys.push(finding.key);
    events = [
      ...events,
      {
        id: uid("event"),
        projectId: project.id,
        ruleType: finding.type,
        message: finding.message,
        createdAt: now,
        subjectId: finding.subjectId,
      },
    ];
    alerts = [
      {
        id: uid("alert"),
        projectId: project.id,
        ruleType: finding.type,
        message: finding.message,
        createdAt: now,
        acknowledged: false,
        subjectId: finding.subjectId,
      },
      ...alerts,
    ];
    const notice = `${PATROL_EVENT}：${finding.message}只作进度、异常或${MONITOR_LABEL.drift}提醒，不对工作内容下结论，也不改${APPROVAL}。`;
    if (watchdogDown) {
      const downNote =
        finding.subjectId === project.watchdog.agentId
          ? `${TRACE_WATCHDOG_DOWN}${finding.message}`
          : `巡查记录了：${finding.message}`;
      traces = [
        ...traces,
        {
          id: uid("trace"),
          projectId: project.id,
          at: now,
          kind: "notify",
          actorId: "monitor",
          summary: downNote,
        },
      ];
      continue;
    }
    if (notifyUser) {
      watchdogMessages = [
        ...watchdogMessages,
        { id: uid("wd"), projectId: project.id, at: now, from: "watchdog", body: notice },
      ];
    }
    if (notifyLead && lead && leadSessionId) {
      messages = [
        ...messages,
        {
          id: uid("msg"),
          sessionId: leadSessionId,
          kind: "note",
          role: "Watchdog",
          authorName: watchdog?.name ?? WATCHDOG,
          at: now,
          body: notice,
          fresh: true,
        },
      ];
      sessions = sessions.map((session) =>
        session.id === leadSessionId
          ? { ...session, updatedAt: now, unread: true, preview: finding.message }
          : session,
      );
    }
    const who = [notifyUser ? NOTIFY_USER : null, notifyLead ? NOTIFY_LEAD : null].filter(Boolean).join("与");
    traces = [
      ...traces,
      {
        id: uid("trace"),
        projectId: project.id,
        at: now,
        kind: "notify",
        actorId: project.watchdog.agentId,
        summary: `${TRACE_NOTIFY}${who}：${finding.message}`,
      },
    ];
  }

  return {
    ...state,
    sessions,
    messages,
    watchdogMessages,
    traces,
    alerts,
    events,
    emittedKeys: keys,
  };
}

function ensureLeadInbox(sessions: Session[], project: Project, now: string) {
  const existing = sessions.find(
    (session) => session.projectId === project.id && session.channel === "lead",
  );
  if (existing) return { sessions, sessionId: existing.id };
  const session: Session = {
    id: `session-lead-${project.id}`,
    title: LEAD,
    taskId: "",
    projectId: project.id,
    channel: "lead",
    updatedAt: now,
    unread: true,
    preview: `${WATCHDOG}的提醒会记在这里。`,
  };
  return { sessions: [session, ...sessions], sessionId: session.id };
}

function scan<T extends MachineState>(
  state: T,
  project: Project,
  now: string,
  only?: MonitorType,
): T {
  const findings = evaluateMonitors(project, evalInput(state, project.id, now)).filter(
    (finding) => !only || finding.type === only,
  );
  return deliver(state, project, findings, now);
}

function monitorsAreOff(project: Project): boolean {
  return !project.watchdog.enabled || project.monitors.every((monitor) => !monitor.enabled);
}

export function applyProjectAction<T extends MachineState>(state: T, action: ProjectAction): T {
  switch (action.type) {
    case "create-project":
      return createProject(state, action.input);
    case "delete-project":
      return deleteProject(state, action.projectId);
    case "set-watchdog-enabled":
      return setWatchdog(state, action.projectId, action.enabled);
    case "set-monitor-enabled":
      return setMonitor(state, action.projectId, action.monitorType, action.enabled);
    case "patch-monitor":
      return patchMonitor(state, action);
    case "patch-watchdog":
      return patchWatchdog(state, action);
    case "acknowledge-alert":
      return {
        ...state,
        alerts: state.alerts.map((alert) =>
          alert.id === action.id ? { ...alert, acknowledged: true } : alert,
        ),
      };
    case "watchdog-send":
      return sendToWatchdog(state, action.projectId, action.text);
    case "watchdog-mock-reply":
      return watchdogMockReply(state, action.projectId);
    case "settle-model-call":
      return settleModelCall(state, action);
    case "apply-credential-probe":
      return applyCredentialProbe(state, action.probe);
    case "retry-task":
      return retryTask(state, action.taskId);
    case "record-check":
      return recordCheck(state, action);
    case "scan-monitors":
      return runScan(state, action.projectId, false);
    case "scan-quiet":
      return runScan(state, action.projectId, true);
    case "scan-all-quiet": {
      let next: T = state;
      for (const project of state.projects) {
        next = runScan(next, project.id, true);
      }
      return next;
    }
    case "construct-monitor":
      return constructMonitor(state, action.projectId, action.monitorType);
    case "mark-drift":
      return markDrift(state, action.taskId);
    case "apply-availability":
      return applyAvailability(state, action.updates, action.blockIds);
    case "recover-agent":
      return recoverAgent(state, action.agentId, action.availability, action.checkedAt, action.checkError);
    case "set-agent-model":
      return setAgentModel(state, action.agentId, action.model, action.usage ?? null);
    case "add-usage":
      return addUsage(state, action.projectId, action.amount);
    case "simulate-ci":
      return simulateCi(state, action.projectId);
    case "clear-notice":
      return { ...state, notice: null };
    case "set-agent-permission-mode":
      return {
        ...state,
        agents: state.agents.map((agent) =>
          agent.id === action.agentId ? { ...agent, permissionMode: action.permissionMode } : agent,
        ),
      };
    case "set-session-permission-mode":
      return {
        ...state,
        sessions: state.sessions.map((session) =>
          session.id === action.sessionId
            ? { ...session, permissionMode: action.permissionMode }
            : session,
        ),
      };
    case "set-harness-status":
      return { ...state, harnessStatus: action.status };
    case "harness-event":
      return applyHarnessEvent(state, action.event);
    case "sync-harness-pending":
      return syncHarnessPending(state, action.requests);
    case "update-turn-summary":
      return {
        ...state,
        activeTurns: {
          ...(state.activeTurns ?? {}),
          [action.turn.turnId]: action.turn,
        },
      };
    case "accept-intake-task": {
      const project = state.projects.find((p) => p.id === action.projectId);
      const lead = state.agents.find((a) => a.id === project?.leadAgentId);
      const task: Task = {
        id: action.taskId,
        goal: action.title,
        role: "协调",
        ownerId: project?.ownerUserId ?? state.users[0]?.id ?? "user-duty",
        artifact: "方案",
        agentId: lead?.id ?? "",
        status: "active",
        updatedAt: action.at,
        lastReportAt: action.at,
        parallel: false,
        projectId: action.projectId,
        authorizationEnvelope: action.authorizationEnvelope,
        sourceThreadKey: action.sourceThreadKey,
      };
      const session: Session = {
        id: action.sessionId,
        title: action.title,
        taskId: action.taskId,
        projectId: action.projectId,
        channel: "work",
        updatedAt: action.at,
        unread: true,
        preview: action.body.slice(0, 80) || action.title,
      };
      const message: SessionMessage = {
        id: uid("msg"),
        sessionId: action.sessionId,
        kind: "directive",
        role: "负责人",
        authorName: action.author,
        at: action.at,
        body: `${action.title}\n\n${action.body}`,
        fresh: true,
      };
      return {
        ...state,
        tasks: state.tasks.some((t) => t.id === task.id) ? state.tasks : [task, ...state.tasks],
        sessions: state.sessions.some((s) => s.id === session.id)
          ? state.sessions
          : [session, ...state.sessions],
        messages: [...state.messages, message],
      };
    }
    case "append-followup-message": {
      const msg: SessionMessage = {
        id: uid("msg"),
        sessionId: action.sessionId,
        kind: "directive",
        role: "负责人",
        authorName: action.author,
        at: action.at,
        body: action.body,
        fresh: true,
      };
      return {
        ...state,
        messages: [...state.messages, msg],
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId
            ? { ...s, updatedAt: action.at, unread: true, preview: action.body.slice(0, 80) }
            : s,
        ),
      };
    }
    default:
      return state;
  }
}

export function isProjectAction(action: { type: string }): action is ProjectAction {
  return (
    action.type === "create-project" ||
    action.type === "delete-project" ||
    action.type === "set-watchdog-enabled" ||
    action.type === "set-monitor-enabled" ||
    action.type === "patch-monitor" ||
    action.type === "patch-watchdog" ||
    action.type === "acknowledge-alert" ||
    action.type === "watchdog-send" ||
    action.type === "watchdog-mock-reply" ||
    action.type === "settle-model-call" ||
    action.type === "apply-credential-probe" ||
    action.type === "retry-task" ||
    action.type === "record-check" ||
    action.type === "scan-monitors" ||
    action.type === "scan-quiet" ||
    action.type === "scan-all-quiet" ||
    action.type === "construct-monitor" ||
    action.type === "mark-drift" ||
    action.type === "apply-availability" ||
    action.type === "recover-agent" ||
    action.type === "set-agent-model" ||
    action.type === "add-usage" ||
    action.type === "simulate-ci" ||
    action.type === "clear-notice" ||
    action.type === "set-agent-permission-mode" ||
    action.type === "set-session-permission-mode" ||
    action.type === "set-harness-status" ||
    action.type === "harness-event" ||
    action.type === "sync-harness-pending" ||
    action.type === "update-turn-summary" ||
    action.type === "accept-intake-task" ||
    action.type === "append-followup-message"
  );
}

function deleteProject<T extends MachineState>(state: T, projectId: string): T {
  if (!state.projects.some((project) => project.id === projectId)) return state;

  const removedSessionIds = new Set(
    state.sessions.filter((session) => session.projectId === projectId).map((session) => session.id),
  );
  const removedAgentIds = new Set(
    state.agents.filter((agent) => agent.projectId === projectId).map((agent) => agent.id),
  );

  const nextSessions = state.sessions.filter((session) => session.projectId !== projectId);
  const nextUsage = { ...state.usage };
  delete nextUsage[projectId];

  const nextUsageUnknown = state.usageUnknownCalls ? { ...state.usageUnknownCalls } : undefined;
  if (nextUsageUnknown) delete nextUsageUnknown[projectId];

  const nextMonitorResume = { ...state.monitorResume };
  delete nextMonitorResume[projectId];

  const nextCallFailures = state.callFailures
    ? Object.fromEntries(
        Object.entries(state.callFailures).filter(([agentId]) => !removedAgentIds.has(agentId)),
      )
    : undefined;

  const nextActiveTurns = state.activeTurns
    ? Object.fromEntries(
        Object.entries(state.activeTurns).filter(([, turn]) => turn.projectId !== projectId),
      )
    : undefined;

  return {
    ...state,
    projects: state.projects.filter((project) => project.id !== projectId),
    agents: state.agents.filter((agent) => agent.projectId !== projectId),
    tasks: state.tasks.filter((task) => task.projectId !== projectId),
    auths: state.auths.filter((auth) => auth.projectId !== projectId),
    sessions: nextSessions,
    messages: state.messages.filter((message) => !removedSessionIds.has(message.sessionId)),
    alerts: state.alerts.filter((alert) => alert.projectId !== projectId),
    events: state.events.filter((event) => event.projectId !== projectId),
    traces: state.traces.filter((trace) => trace.projectId !== projectId),
    watchdogMessages: state.watchdogMessages.filter((msg) => msg.projectId !== projectId),
    faults: state.faults.filter((fault) => fault.projectId !== projectId),
    ciFailures: state.ciFailures.filter((failure) => failure.projectId !== projectId),
    usage: nextUsage,
    ...(nextUsageUnknown ? { usageUnknownCalls: nextUsageUnknown } : {}),
    ...(nextCallFailures ? { callFailures: nextCallFailures } : {}),
    monitorResume: nextMonitorResume,
    notice: state.notice?.projectId === projectId ? null : state.notice,
    selectedSessionId:
      state.selectedSessionId && removedSessionIds.has(state.selectedSessionId)
        ? nextSessions[0]?.id ?? null
        : state.selectedSessionId,
    ...(state.harnessEvents
      ? { harnessEvents: state.harnessEvents.filter((event) => event.projectId !== projectId) }
      : {}),
    ...(nextActiveTurns ? { activeTurns: nextActiveTurns } : {}),
  };
}

function createProject<T extends MachineState>(state: T, input: CreateProjectInput): T {
  const name = input.name.trim();
  const goal = input.goal.trim();
  if (!name || !goal) {
    return { ...state, notice: { projectId: "", text: "填写项目名和一句话目标。" } };
  }
  if (input.lead.model.availability !== "ok") return state;
  if (input.workers.some((worker) => worker.model.availability !== "ok")) return state;
  if (input.watchdogEnabled && input.watchdogModel.availability !== "ok") return state;

  const now = nowIso();
  const projectId = input.projectId ?? uid("project");
  const leadId = uid("agent");
  const workerIds = input.workers.map(() => uid("agent"));
  const watchdogId = uid("agent");

  let monitors = input.monitors.map((monitor) => ({
    ...monitor,
    threshold: { ...monitor.threshold },
  }));
  let resume = { ...input.resume };
  if (!input.watchdogEnabled && monitors.some((monitor) => monitor.enabled)) {
    const disabled = disableAllMonitors(monitors);
    monitors = disabled.monitors;
    resume = disabled.resume;
  }

  const lead: Agent = {
    id: leadId,
    name: input.lead.name.trim() || LEAD,
    role: dutyRole(input.lead.duty),
    duty: input.lead.duty.trim() || "项目负责人",
    projectId,
    projectRole: "lead",
    model: stampBinding(input.lead.model, leadId),
    canTalkToUser: true,
    runtime: "ready",
  };
  const workers: Agent[] = input.workers.map((worker, index) => {
    const id = workerIds[index] ?? uid("agent");
    return {
      id,
      name: worker.name.trim() || `${WORKER} ${index + 1}`,
      role: dutyRole(worker.duty),
      duty: worker.duty.trim() || "执行",
      projectId,
      projectRole: "worker",
      model: stampBinding(worker.model, id),
      reportsTo: leadId,
      canTalkToUser: false,
      runtime: "ready",
    };
  });
  const watchdog: Agent = {
    id: watchdogId,
    name: WATCHDOG,
    role: "审阅",
    duty: "只谈进度、异常和偏航",
    projectId,
    projectRole: "watchdog",
    model: stampBinding(input.watchdogModel, watchdogId),
    canTalkToUser: true,
    runtime: "ready",
  };
  const project: Project = {
    id: projectId,
    name,
    goal,
    ownerUserId: input.ownerUserId,
    leadAgentId: leadId,
    workerAgentIds: workers.map((worker) => worker.id),
    watchdog: {
      enabled: input.watchdogEnabled,
      agentId: watchdogId,
      checkInterval: input.checkInterval.trim() || DEFAULT_CHECK_INTERVAL,
      escalation: input.escalation,
    },
    monitors,
    status: "active",
    createdAt: now,
  };
  const sessionId = uid("session");
  const workerLine =
    workers.length === 0
      ? `目前没有${WORKER}，差事由我办理。`
      : `${WORKER} ${workers.length} 个，都向我禀报，不直接对你发言。`;
  const body = `宗门「${name}」已建立。所求：${goal}。我是这个宗门的${LEAD}，事情直接跟我说。${workerLine}`;
  const session: Session = {
    id: sessionId,
    title: LEAD,
    taskId: "",
    projectId,
    channel: "lead",
    updatedAt: now,
    unread: true,
    preview: body,
  };
  const message: SessionMessage = {
    id: uid("msg"),
    sessionId,
    kind: "note",
    role: "负责人",
    authorName: lead.name,
    at: now,
    body,
    fresh: true,
  };

  const checkTraces = [lead, ...workers, watchdog]
    .filter((agent) => agent.model?.channel === "api_key")
    .map((agent) => ({
      id: uid("trace"),
      projectId,
      at: now,
      kind: "check" as const,
      actorId: agent.id,
      summary: checkSummary(agent, "成功", agent.model?.checkLatencyMs ?? 0, null),
    }));

  return {
    ...state,
    projects: [project, ...state.projects],
    agents: [...state.agents, lead, ...workers, watchdog],
    traces: [...state.traces, ...checkTraces],
    sessions: [session, ...state.sessions],
    messages: [...state.messages, message],
    monitorResume: { ...state.monitorResume, [projectId]: resume },
    selectedSessionId: sessionId,
    notice: {
      projectId,
      text: input.watchdogEnabled
        ? `宗门已建立。${LEAD}发来第一条消息。`
        : `宗门已建立。${WATCHDOG}关闭，巡查全部停用。`,
    },
  };
}

function setWatchdog<T extends MachineState>(state: T, projectId: string, enabled: boolean): T {
  const project = state.projects.find((item) => item.id === projectId);
  if (!project || project.watchdog.enabled === enabled) return state;
  const resume = { ...(state.monitorResume[projectId] ?? {}) };
  let monitors = project.monitors;
  if (!enabled) {
    const disabled = disableAllMonitors(monitors);
    monitors = disabled.monitors;
    Object.assign(resume, disabled.resume);
  } else {
    monitors = restoreMonitors(monitors, resume);
  }
  const next = replaceProject(state, {
    ...project,
    monitors,
    watchdog: { ...project.watchdog, enabled },
  });
  return {
    ...next,
    monitorResume: { ...state.monitorResume, [projectId]: resume },
    notice: {
      projectId,
      text: enabled
        ? `${WATCHDOG}已重新开启。巡查恢复到关闭前的勾选。`
        : `${WATCHDOG}已关闭。巡查全部停用，不能单独打开。关闭后无人盯进度与异常，期间不产生巡查事件。`,
    },
  } as T;
}

function setMonitor<T extends MachineState>(
  state: T,
  projectId: string,
  monitorType: MonitorType,
  enabled: boolean,
): T {
  const project = state.projects.find((item) => item.id === projectId);
  if (!project) return state;
  if (!project.watchdog.enabled) {
    return {
      ...state,
      notice: { projectId, text: `${WATCHDOG}已关闭，巡查不能单独打开。` },
    };
  }
  const current = project.monitors.find((monitor) => monitor.type === monitorType);
  if (!current) return state;
  if (enabled && monitorType === "ci" && !current.threshold.repo) {
    return { ...state, notice: { projectId, text: "CI 需要先在高级里绑定仓库，否则不能启用。" } };
  }
  if (enabled && monitorType === "cost" && !(current.threshold.budget && current.threshold.budget > 0)) {
    return { ...state, notice: { projectId, text: "成本监测需要先设置预算，否则不能启用。" } };
  }
  const monitors = project.monitors.map((monitor) =>
    monitor.type === monitorType ? { ...monitor, enabled } : monitor,
  );
  return replaceProject(state, { ...project, monitors });
}

function patchMonitor<T extends MachineState>(
  state: T,
  action: Extract<ProjectAction, { type: "patch-monitor" }>,
): T {
  const project = state.projects.find((item) => item.id === action.projectId);
  if (!project) return state;
  const monitors = project.monitors.map((monitor) => {
    if (monitor.type !== action.monitorType) return monitor;
    const enabled =
      action.monitorType === "ci" && !action.threshold.repo
        ? false
        : action.monitorType === "cost" && !(action.threshold.budget && action.threshold.budget > 0)
          ? false
          : monitor.enabled;
    return { ...monitor, enabled, threshold: { ...action.threshold }, source: action.source };
  });
  return replaceProject(state, { ...project, monitors });
}

function patchWatchdog<T extends MachineState>(
  state: T,
  action: Extract<ProjectAction, { type: "patch-watchdog" }>,
): T {
  const project = state.projects.find((item) => item.id === action.projectId);
  if (!project) return state;
  return replaceProject(state, {
    ...project,
    watchdog: {
      ...project.watchdog,
      checkInterval: action.checkInterval?.trim() || project.watchdog.checkInterval,
      escalation: action.escalation ?? project.watchdog.escalation,
    },
  });
}

function sendToWatchdog<T extends MachineState>(state: T, projectId: string, text: string): T {
  const project = state.projects.find((item) => item.id === projectId);
  const trimmed = text.trim();
  if (!project || !trimmed) return state;
  if (!project.watchdog.enabled) {
    return {
      ...state,
      notice: { projectId, text: `${WATCHDOG}已关闭，不能对话，也不会把消息推送给你。` },
    };
  }
  const watchdog = state.agents.find((agent) => agent.id === project.watchdog.agentId);
  if (isConsoleUnreachable(watchdog)) {
    return {
      ...state,
      notice: { projectId, text: "服务端不可达，暂时不能对话。" },
    };
  }
  if (chatClosed(watchdog)) {
    return {
      ...state,
      notice: { projectId, text: `${WATCHDOG}不可用，暂时不能对话。` },
    };
  }
  const now = nowIso();
  const lead = state.agents.find((agent) => agent.id === project.leadAgentId);
  const forwarded = `你对${WATCHDOG}说：「${trimmed}」。${WATCHDOG}原样转来，没有派差。`;
  const inbox = ensureLeadInbox(state.sessions, project, now);
  const userMessage: WatchdogMessage = {
    id: uid("wd"),
    projectId,
    at: now,
    from: "user",
    body: trimmed,
  };
  const leadNote: SessionMessage = {
    id: uid("msg"),
    sessionId: inbox.sessionId,
    kind: "note",
    role: "Watchdog",
    authorName: watchdog?.name ?? WATCHDOG,
    at: now,
    body: forwarded,
    fresh: true,
  };
  return {
    ...state,
    sessions: inbox.sessions.map((session) =>
      session.id === inbox.sessionId
        ? { ...session, updatedAt: now, unread: true, preview: forwarded }
        : session,
    ),
    messages: [...state.messages, leadNote],
    watchdogMessages: [...state.watchdogMessages, userMessage],
    traces: [
      ...state.traces,
      {
        id: uid("trace"),
        projectId,
        at: now,
        kind: "forward",
        actorId: project.watchdog.agentId,
        summary: `${WATCHDOG}把你的需求转给${LEAD}，没有派差。原文：${trimmed}`,
      },
    ],
    selectedSessionId: inbox.sessionId,
    notice: {
      projectId,
      text: lead
        ? `已转给${LEAD}。行迹里有这次转交。${WATCHDOG}没有派差记录。`
        : "已记录转交。",
    },
  };
}

function runScan<T extends MachineState>(state: T, projectId: string, quiet: boolean): T {
  const project = state.projects.find((item) => item.id === projectId);
  if (!project) return state;
  if (monitorsAreOff(project)) {
    if (quiet) return state;
    return {
      ...state,
      notice: {
        projectId,
        text: SCAN_WHILE_CLOSED,
      },
    };
  }
  const now = nowIso();
  const before = state.events.length;
  const next = scan(state, project, now);
  const added = next.events.length - before;
  if (quiet) return next;
  return {
    ...next,
    notice: {
      projectId,
      text: added > 0 ? `检查完成，新产生 ${added} 条${PATROL_EVENT}。` : `检查完成，没有新的${PATROL_EVENT}。`,
    },
  };
}

function constructMonitor<T extends MachineState>(
  state: T,
  projectId: string,
  monitorType: MonitorType,
): T {
  const project = state.projects.find((item) => item.id === projectId);
  if (!project) return state;
  if (!project.watchdog.enabled || !monitorEnabled(project, monitorType)) {
    return {
      ...state,
      notice: {
        projectId,
        text: `${WATCHDOG}已关闭或这项巡查未启用，不产生巡查事件。`,
      },
    };
  }
  const now = nowIso();
  let next: T = state;
  if (monitorType === "progress") next = addProgressCase(next, project, now);
  else if (monitorType === "drift") next = addDriftCase(next, project, now);
  else if (monitorType === "auth_pending") next = addAuthCase(next, project, now, "pending");
  else if (monitorType === "outbound") next = addAuthCase(next, project, now, "send");
  else if (monitorType === "error") next = addErrorCase(next, project, now);
  else if (monitorType === "ci") return simulateCi(state, projectId);
  else if (monitorType === "cost") return addUsage(state, projectId, 0);
  const before = next.events.length;
  const scanned = scan(next, project, now, monitorType);
  const added = scanned.events.length - before;
  return {
    ...scanned,
    notice: {
      projectId,
      text:
        added > 0
          ? `已按规则触发「${monitorType}」，新事件 ${added} 条。模型没有被更换，${APPROVAL}也没有被${APPROVE}或${REJECT}。`
          : "条件已写入，但这条规则没有新事件。",
    },
  };
}

function baseTask(project: Project, now: string, goal: string): Task {
  return {
    id: uid("task"),
    goal,
    role: "执行",
    ownerId: project.ownerUserId,
    artifact: "纪要",
    agentId: project.leadAgentId,
    status: "active",
    updatedAt: now,
    parallel: false,
    projectId: project.id,
    lastReportAt: now,
    outOfScope: "",
    driftMarked: false,
  };
}

function addProgressCase<T extends MachineState>(state: T, project: Project, now: string): T {
  const stale = isoHoursAgo(now, 3);
  const task = baseTask(project, stale, "构造：进行中且超过 2 小时没有新回报");
  task.lastReportAt = stale;
  return { ...state, tasks: [task, ...state.tasks] };
}

function addDriftCase<T extends MachineState>(state: T, project: Project, now: string): T {
  const task = baseTask(project, now, "构造：回报碰到不做什么");
  task.outOfScope = "不承诺上线日期";
  const sessionId = uid("session");
  const session: Session = {
    id: sessionId,
    title: `${MONITOR_LABEL.drift}构造`,
    taskId: task.id,
    projectId: project.id,
    channel: "work",
    updatedAt: now,
    unread: false,
    preview: "回报里写了不承诺上线日期。",
  };
  const message: SessionMessage = {
    id: uid("msg"),
    sessionId,
    kind: "report",
    role: "执行",
    authorName: "构造回报",
    at: now,
    conclusion: "草稿里写了不承诺上线日期。",
    points: ["这句话落在任务单「不做什么」里。"],
    source: { label: "构造回报" },
  };
  return {
    ...state,
    tasks: [task, ...state.tasks],
    sessions: [session, ...state.sessions],
    messages: [...state.messages, message],
  };
}

function addAuthCase<T extends MachineState>(
  state: T,
  project: Project,
  now: string,
  kind: "pending" | "send",
): T {
  const task = baseTask(project, now, kind === "send" ? "构造：对外发送" : "构造：待批超时");
  task.status = "pending_auth";
  const auth: AuthRequest = {
    id: uid("auth"),
    title: kind === "send" ? "构造：对外发送草稿" : "构造：待批超过 1 小时",
    summary:
      kind === "send"
        ? "新出现的外发待批，还没超过待批时限。"
        : `停在待批上，用来核对超时巡查。${WATCHDOG}不能${APPROVE}它。`,
    risk: kind === "send" ? "high" : "low",
    requesterId: project.ownerUserId,
    taskId: task.id,
    createdAt: kind === "send" ? now : isoHoursAgo(now, 2),
    state: "pending",
    scope: kind === "send" ? "发给外部收件人。" : "只读，不外发。",
    impact: kind === "send" ? "收件人会看到草稿。" : "不外发。",
    projectId: project.id,
    actionType: kind === "send" ? "send" : "other",
  };
  return { ...state, tasks: [task, ...state.tasks], auths: [auth, ...state.auths] };
}

function addErrorCase<T extends MachineState>(state: T, project: Project, now: string): T {
  const lead = state.agents.find((agent) => agent.id === project.leadAgentId);
  const fault: RuntimeFault = {
    id: uid("fault"),
    projectId: project.id,
    agentId: project.leadAgentId,
    at: now,
    message: `${lead?.name ?? LEAD} 模型调用失败。模型仍为 ${lead?.model?.modelId ?? "未绑定"}，没有自动更换。`,
  };
  return { ...state, faults: [...state.faults, fault] };
}

function markDrift<T extends MachineState>(state: T, taskId: string): T {
  const task = state.tasks.find((item) => item.id === taskId);
  // The console user is a seat, not a lead or QA operator, so this action is not role-gated.
  if (!task) return state;
  const now = nowIso();
  const tasks = state.tasks.map((item) =>
    item.id === taskId ? { ...item, driftMarked: true, updatedAt: now } : item,
  );
  const next = { ...state, tasks };
  const project = state.projects.find((item) => item.id === task.projectId);
  if (!project || !monitorEnabled(project, "drift")) {
    return {
      ...next,
      notice: { projectId: task.projectId, text: `${MARKED_DRIFT}。巡查未启用，所以没有产生事件。` },
    };
  }
  const before = next.events.length;
  const scanned = scan(next, project, now, "drift");
  return {
    ...scanned,
    notice: {
      projectId: project.id,
      text:
        scanned.events.length > before
          ? "已标为偏离所求，巡查产出了偏离事件。"
          : `${MARKED_DRIFT}。`,
    },
  };
}

function applyAvailability<T extends MachineState>(
  state: T,
  updates: {
    agentId: string;
    availability: ModelBinding["availability"];
    checkedAt: string;
    checkError?: CheckError | null;
  }[],
  blockIds: string[],
): T {
  const now = nowIso();
  const blockSet = new Set(blockIds);
  const agents = state.agents.map((agent) => {
    const update = updates.find((item) => item.agentId === agent.id);
    if (!agent.model || !update) return agent;
    return {
      ...agent,
      runtime: blockSet.has(agent.id) ? ("blocked" as const) : agent.runtime,
        model: {
        provider: agent.model.provider,
        modelId: agent.model.modelId,
        channel: agent.model.channel,
        credentialRef: agent.model.credentialRef,
        availability: update.availability,
        checkedAt: update.checkedAt,
        checkError:
          update.checkError !== undefined
            ? update.checkError
            : update.availability === "ok"
              ? null
              : agent.model.checkError ?? null,
        checkLatencyMs: agent.model.checkLatencyMs,
      },
    };
  });
  const tasks = state.tasks.map((task) => {
    if (task.status !== "active" || !blockSet.has(task.agentId)) return task;
    return { ...task, status: "blocked" as const, updatedAt: now };
  });
  let next: T = { ...state, agents, tasks };
  const projectIds = new Set<string>();
  for (const id of blockIds) {
    const agent = agents.find((item) => item.id === id);
    if (agent?.projectId) projectIds.add(agent.projectId);
  }
  let noticeText = "已更新可用性。模型没有自动更换。";
  for (const projectId of projectIds) {
    const project = next.projects.find((item) => item.id === projectId);
    if (!project) continue;
    if (!monitorEnabled(project, "error")) {
      noticeText =
        "门人已受阻，进行中的差事已改为受阻。模型没有自动更换。巡查未启用，所以没有产生巡查事件。";
      continue;
    }
    const before = next.events.length;
    next = scan(next, project, now, "error");
    const added = next.events.length - before;
    noticeText =
      added > 0
        ? "门人已受阻，进行中的差事已改为受阻，并产生了运行出错事件。模型没有自动更换。"
        : "门人已受阻。模型没有自动更换。";
  }
  const projectId = [...projectIds][0] ?? "";
  return { ...next, notice: projectId ? { projectId, text: noticeText } : next.notice };
}

function withCheckedModelTrace<T extends MachineState>(
  state: T,
  agent: Agent,
  model: ModelBinding,
  usage: TokenUsage | null,
): T {
  const now = model.checkedAt || nowIso();
  const outcome = model.availability === "ok" ? "成功" : model.checkError?.code ?? "未通过";
  let next: T = {
    ...state,
    traces: [
      ...state.traces,
      {
        id: uid("trace"),
        projectId: agent.projectId ?? "",
        at: now,
        kind: "check" as const,
        actorId: agent.id,
        summary: checkSummary({ ...agent, model }, outcome, model.checkLatencyMs ?? 0, usage),
      },
    ],
  };
  const project = state.projects.find((item) => item.id === agent.projectId);
  if (usage && project) next = addTokens(next, project, usage, now);
  return next;
}

function setAgentModel<T extends MachineState>(
  state: T,
  agentId: string,
  model: ModelBinding,
  usage: TokenUsage | null,
): T {
  const agent = state.agents.find((item) => item.id === agentId);
  if (!agent) return state;
  const credentialRef = model.channel === "cli" ? specializeCliRef(model.credentialRef, agentId) : model.credentialRef;
  const checked: ModelBinding = {
    provider: model.provider,
    modelId: model.modelId,
    channel: model.channel,
    credentialRef,
    availability: model.availability,
    checkedAt: model.checkedAt,
    checkError: model.checkError ?? null,
    checkLatencyMs: model.checkLatencyMs,
  };
  const next = withCheckedModelTrace(state, agent, checked, usage);
  if (checked.availability !== "ok") {
    return {
      ...next,
      agents: next.agents.map((item) =>
        item.id === agentId
          ? {
              ...item,
              modelSwitchAttempt: {
                provider: checked.provider,
                modelId: checked.modelId,
                channel: checked.channel,
                credentialRef: checked.credentialRef,
                checkError: checked.checkError,
              },
            }
          : item,
      ),
      notice: {
        projectId: agent.projectId ?? "",
        text: `没有改成 ${checked.modelId}。当前模型仍是 ${agent.model?.modelId ?? "未绑定"}。`,
      },
    };
  }
  const binding: ModelBinding = { ...checked, checkError: null };
  const project = next.projects.find((item) => item.id === agent.projectId);
  const watchdogBack =
    agent.projectRole === "watchdog" &&
    agent.runtime === "blocked" &&
    project != null &&
    monitorEnabled(project, "error");
  return {
    ...next,
    agents: next.agents.map((item) =>
      item.id === agentId ? { ...item, runtime: "ready" as const, model: binding, modelSwitchAttempt: null } : item,
    ),
    emittedKeys: next.emittedKeys.filter((key) => key !== `error:agent:${agentId}`),
    consoleBanner: null,
    traces: watchdogBack
      ? [
          ...next.traces,
          {
            id: uid("trace"),
            projectId: agent.projectId ?? "",
            at: binding.checkedAt,
            kind: "notify" as const,
            actorId: "monitor",
            summary: TRACE_WATCHDOG_BACK,
          },
        ]
      : next.traces,
    notice: {
      projectId: agent.projectId ?? "",
      text: `已改用 ${binding.modelId}。被受阻的差事不会自动开跑，需要重新派差。`,
    },
  };
}

function recoverAgent<T extends MachineState>(
  state: T,
  agentId: string,
  availability: ModelBinding["availability"],
  checkedAt: string,
  checkError?: CheckError | null,
): T {
  const agent = state.agents.find((item) => item.id === agentId);
  if (!agent?.model) return state;
  const agents = state.agents.map((item) => {
    if (item.id !== agentId || !item.model) return item;
    return {
      ...item,
      runtime: availability === "ok" ? ("ready" as const) : ("blocked" as const),
      model: {
        provider: item.model.provider,
        modelId: item.model.modelId,
        channel: item.model.channel,
        credentialRef: item.model.credentialRef,
        availability,
        checkedAt,
        checkError: availability === "ok" ? null : checkError ?? item.model.checkError ?? null,
      },
    };
  });
  const project = state.projects.find((item) => item.id === agent.projectId);
  const trulyReady = agent.runtime === "blocked" && availability === "ok";
  const emittedKeys = trulyReady
    ? state.emittedKeys.filter((key) => key !== `error:agent:${agent.id}`)
    : state.emittedKeys;
  const watchdogBack = agent.projectRole === "watchdog" && trulyReady && project != null && monitorEnabled(project, "error");
  const traces = watchdogBack
    ? [
        ...state.traces,
        {
          id: uid("trace"),
          projectId: agent.projectId ?? "",
          at: checkedAt,
          kind: "notify" as const,
          actorId: "monitor",
          summary: TRACE_WATCHDOG_BACK,
        },
      ]
    : state.traces;
  const readyNote =
    agent.projectRole === "watchdog"
      ? `重新查验通过。模型仍为 ${agent.model.modelId}。可以对话了。`
      : `重新查验通过。模型仍为 ${agent.model.modelId}。被受阻的差事不会自动开跑，需要重新派差。`;
  return {
    ...state,
    agents,
    traces,
    emittedKeys,
    consoleBanner: availability === "ok" ? null : state.consoleBanner,
    notice: {
      projectId: agent.projectId ?? "",
      text:
        availability === "ok"
          ? readyNote
          : `仍然不可用。${availabilityHint({ ...agent.model, availability, checkedAt, checkError: checkError ?? agent.model.checkError })}模型没有被更换。`,
    },
  };
}

function chatClosed(agent: { runtime?: "ready" | "blocked"; model?: { availability: string; checkError?: { code: string } | null } } | undefined): boolean {
  if (!agent) return true;
  if (agent.runtime === "blocked") return true;
  return agent.model != null && agent.model.availability !== "ok";
}

function addUsage<T extends MachineState>(state: T, projectId: string, amount: number): T {
  const project = state.projects.find((item) => item.id === projectId);
  if (!project) return state;
  const cost = project.monitors.find((monitor) => monitor.type === "cost");
  if (!cost?.threshold.budget) {
    return { ...state, notice: { projectId, text: "先在高级里设置预算，成本监测才能启用。" } };
  }
  const usage = { ...state.usage, [projectId]: (state.usage[projectId] ?? 0) + amount };
  const traced = {
    ...state,
    usage,
    traces: [
      ...state.traces,
      {
        id: uid("trace"),
        projectId,
        at: nowIso(),
        kind: "notify" as const,
        actorId: "monitor",
        summary: `构造用量：记入 ${amount} token。`,
      },
    ],
  };
  const next = traced;
  if (!monitorEnabled(project, "cost")) {
    return { ...next, notice: { projectId, text: "用量已记下。成本监测未启用，所以没有产生事件。" } };
  }
  const before = next.events.length;
  const scanned = scan(next, project, nowIso(), "cost");
  return {
    ...scanned,
    notice: {
      projectId,
      text: scanned.events.length > before ? "用量越过预算比例，已产生成本事件。" : "用量已记下，尚未越过阈值。",
    },
  };
}

function simulateCi<T extends MachineState>(state: T, projectId: string): T {
  const project = state.projects.find((item) => item.id === projectId);
  if (!project) return state;
  const ci = project.monitors.find((monitor) => monitor.type === "ci");
  if (!ci?.threshold.repo) {
    return { ...state, notice: { projectId, text: "先绑定仓库，CI 监测才能启用。" } };
  }
  if (!monitorEnabled(project, "ci")) {
    return { ...state, notice: { projectId, text: "CI 监测未启用，不产生事件。" } };
  }
  const now = nowIso();
  const failure: CiFailure = { id: uid("ci"), projectId, repo: ci.threshold.repo, at: now };
  const next = { ...state, ciFailures: [...state.ciFailures, failure] };
  const before = next.events.length;
  const scanned = scan(next, project, now, "ci");
  return {
    ...scanned,
    notice: {
      projectId,
      text: scanned.events.length > before ? "已模拟 CI 失败并产生事件。" : "没有新的 CI 事件。",
    },
  };
}

/** Fail-fast when the chosen bot cannot take the task. Does not change the model. */
export function guardDispatch<T extends MachineState>(state: T, task: Task): { state: T; ok: boolean } {
  const agent = state.agents.find((item) => item.id === task.agentId);
  const reason = dispatchBlockReason(agent);
  if (!reason) return { state, ok: true };
  const now = nowIso();
  let next: T = { ...state, dispatchError: reason, submitAttempted: true };
  const project = state.projects.find((item) => item.id === task.projectId);
  if (project && agent && monitorEnabled(project, "error") && !isConsoleUnreachable(agent)) {
    const fault: RuntimeFault = {
      id: uid("fault"),
      projectId: project.id,
      agentId: agent.id,
      at: now,
      message: `派差校验失败：${reason}`,
    };
    next = { ...next, faults: [...next.faults, fault] };
    const before = next.events.length;
    next = scan(next, project, now, "error");
    if (next.events.length === before) {
      next = {
        ...next,
        notice: { projectId: project.id, text: `提交被拒：${reason}` },
      };
    }
  }
  return { state: next, ok: false };
}

/** Event-driven checks: a task becomes active, an approval is opened or resolved, or a report arrives. */
export function autoScan<T extends MachineState>(prev: T, next: T): T {
  const projectIds = new Set<string>();
  for (const task of next.tasks) {
    const before = prev.tasks.find((item) => item.id === task.id);
    if ((!before || before.status !== "active") && task.status === "active") {
      projectIds.add(task.projectId);
    }
  }
  for (const auth of next.auths) {
    const before = prev.auths.find((item) => item.id === auth.id);
    if (!before && auth.state === "pending") projectIds.add(auth.projectId);
    if (before && before.state === "pending" && auth.state !== "pending") {
      projectIds.add(auth.projectId);
    }
  }
  if (next.messages.length !== prev.messages.length) {
    const seen = new Set(prev.messages.map((message) => message.id));
    for (const message of next.messages) {
      if (seen.has(message.id) || message.kind !== "report") continue;
      const session = next.sessions.find((item) => item.id === message.sessionId);
      if (session?.projectId) projectIds.add(session.projectId);
    }
  }
  let scanned = next;
  for (const projectId of projectIds) {
    scanned = applyProjectAction(scanned, { type: "scan-quiet", projectId });
  }
  return scanned;
}

function failuresOf(state: MachineState, agentId: string): number {
  return state.callFailures?.[agentId] ?? 0;
}

function withFailures<T extends MachineState>(state: T, agentId: string, count: number): T {
  return { ...state, callFailures: { ...(state.callFailures ?? {}), [agentId]: count } };
}

function checkSummary(agent: Agent, outcome: string, latencyMs: number, usage: TokenUsage | null): string {
  const model = agent.model;
  const usageText = usage ? `用量 ${usage.inputTokens + usage.outputTokens}` : "用量不计";
  return `可用性检查 ${agent.name} ${model?.provider ?? ""} ${model?.modelId ?? ""} ${model?.credentialRef ?? ""} 结果 ${outcome} 尝试 1 耗时 ${latencyMs}ms ${usageText}`;
}

function callSummary(agent: Agent, result: InvokeResult): string {
  const model = agent.model;
  const outcome = result.ok ? "成功" : result.error?.code ?? "network";
  const usageText = result.usage ? `用量 ${result.usage.inputTokens + result.usage.outputTokens}` : "用量未知";
  return `模型调用 ${agent.name} ${model?.provider ?? ""} ${model?.modelId ?? ""} ${model?.credentialRef ?? ""} 结果 ${outcome} 尝试 ${result.attempts} 耗时 ${result.latencyMs}ms ${usageText}`;
}

export function tasksAwaitingInvoke(tasks: Task[]): Task[] {
  return tasks.filter((task) => task.modelRun === "pending");
}

function watchdogMockReply<T extends MachineState>(state: T, projectId: string): T {
  const project = state.projects.find((item) => item.id === projectId);
  if (!project?.watchdog.enabled) return state;
  const watchdog = state.agents.find((agent) => agent.id === project.watchdog.agentId);
  if (chatClosed(watchdog)) return state;
  return {
    ...state,
    watchdogMessages: [
      ...state.watchdogMessages,
      {
        id: uid("wd"),
        projectId,
        at: nowIso(),
        from: "watchdog",
        body: FIXED_WATCHDOG_REPLY,
      },
    ],
  };
}

function addTokens<T extends MachineState>(state: T, project: Project, usage: TokenUsage, now: string): T {
  const amount = usage.inputTokens + usage.outputTokens;
  const next = {
    ...state,
    usage: { ...state.usage, [project.id]: (state.usage[project.id] ?? 0) + amount },
  };
  if (!monitorEnabled(project, "cost")) return next;
  return scan(next, project, now, "cost");
}

function noteFault<T extends MachineState>(state: T, project: Project, agentId: string, message: string, now: string): T {
  if (!monitorEnabled(project, "error")) return state;
  const fault: RuntimeFault = { id: uid("fault"), projectId: project.id, agentId, message, at: now };
  return scan({ ...state, faults: [...state.faults, fault] }, project, now, "error");
}

function settleModelCall<T extends MachineState>(
  state: T,
  action: Extract<ProjectAction, { type: "settle-model-call" }>,
): T {
  const project = state.projects.find((item) => item.id === action.projectId);
  const agent = state.agents.find((item) => item.id === action.agentId);
  if (!project || !agent) return state;
  const now = nowIso();
  const result = action.result;
  let next: T = {
    ...state,
    traces: [
      ...state.traces,
      {
        id: uid("trace"),
        projectId: project.id,
        at: now,
        kind: "model_call",
        actorId: agent.id,
        summary: callSummary(agent, result),
      },
    ],
  };
  if (result.ok) {
    next = withFailures(next, agent.id, 0);
    if (result.usage) next = addTokens(next, project, result.usage, now);
    else {
      next = {
        ...next,
        usageUnknownCalls: {
          ...(next.usageUnknownCalls ?? {}),
          [project.id]: (next.usageUnknownCalls?.[project.id] ?? 0) + 1,
        },
      };
    }
    if (action.kind === "task" && action.taskId) {
      const task = next.tasks.find((item) => item.id === action.taskId);
      if (!task) return next;
      const text = result.text ?? "";
      const inbox = ensureLeadInbox(next.sessions, project, now);
      const lead = next.agents.find((item) => item.id === project.leadAgentId);
      const noticeBody = `${agent.name} 已提交任务「${task.goal || "未命名任务"}」的汇报，待质检`;
      const leadNote: SessionMessage = {
        id: uid("msg"),
        sessionId: inbox.sessionId,
        kind: "note",
        role: "负责人",
        authorName: lead?.name ?? LEAD,
        at: now,
        body: noticeBody,
        fresh: true,
        source: { label: "任务汇报", taskId: task.id },
      };
      next = {
        ...next,
        sessions: inbox.sessions.map((session) =>
          session.id === inbox.sessionId
            ? { ...session, updatedAt: now, unread: true, preview: noticeBody }
            : session,
        ),
        messages: [...next.messages, leadNote],
        tasks: next.tasks.map((item) =>
          item.id === task.id
            ? {
                ...item,
                status: "pending_review" as const,
                reportBody: text,
                blockReason: undefined,
                modelRun: undefined,
                lastReportAt: now,
                updatedAt: now,
              }
            : item,
        ),
      };
      return scan(next, project, now, "drift");
    }
    const screened = screenWatchdogOutput(result.text ?? "");
    if (screened.kind === "reject") {
      return {
        ...next,
        watchdogMessages: [
          ...next.watchdogMessages,
          { id: uid("wd"), projectId: project.id, at: now, from: "watchdog", body: FIXED_WATCHDOG_REPLY },
        ],
        traces: [
          ...next.traces,
          {
            id: uid("trace"),
            projectId: project.id,
            at: now,
            kind: "notify",
            actorId: "monitor",
            summary: `${WATCHDOG}回复未通过输出检查`,
          },
        ],
      };
    }
    return {
      ...next,
      watchdogMessages: [
        ...next.watchdogMessages,
        { id: uid("wd"), projectId: project.id, at: now, from: "watchdog", body: screened.text },
      ],
    };
  }

  const reason = result.error?.message ?? ERROR_TEXT.network;
  const code = result.error?.code ?? "network";
  if (action.taskId) {
    next = {
      ...next,
      tasks: next.tasks.map((task) =>
        task.id === action.taskId
          ? { ...task, status: "blocked" as const, blockReason: reason, modelRun: undefined, updatedAt: now }
          : task,
      ),
    };
  }
  if (action.kind === "watchdog") {
    next = {
      ...next,
      watchdogMessages: [
        ...next.watchdogMessages,
        {
          id: uid("wd"),
          projectId: project.id,
          at: now,
          from: "system",
          body: `${WATCHDOG}这次没有回复：${reason}。你的消息已转给${LEAD}。`,
        },
      ],
    };
  }
  if (code === "bad_request") return noteFault(next, project, agent.id, reason, now);
  const count = failuresOf(next, agent.id) + 1;
  next = withFailures(next, agent.id, count);
  const offline = IMMEDIATE_OFFLINE_CODES.has(code) || count >= 3;
  if (!offline) return noteFault(next, project, agent.id, reason, now);
  return applyAvailability(
    next,
    [
      {
        agentId: agent.id,
        availability: availabilityForCode(code),
        checkedAt: now,
        checkError: { code, message: reason, httpStatus: result.error?.httpStatus ?? null },
      },
    ],
    [agent.id],
  );
}

function applyCredentialProbe<T extends MachineState>(
  state: T,
  probe: Extract<ProjectAction, { type: "apply-credential-probe" }>["probe"],
): T {
  if (!probe.ok) {
    return {
      ...state,
      consoleBanner: ERROR_TEXT.console_unreachable,
      agents: state.agents.map((agent) => {
        if (agent.model?.channel !== "api_key") return agent;
        return {
          ...agent,
          model: {
            ...agent.model,
            availability: "unverified" as const,
            checkError: { code: "console_unreachable" as const, message: ERROR_TEXT.console_unreachable, httpStatus: null },
          },
        };
      }),
    };
  }
  const configured = new Map(probe.configured.map((row) => [row.credentialRef, row.configured]));
  const now = nowIso();
  const agents = state.agents.map((agent) => {
    if (agent.model?.channel !== "api_key") return agent;
    if (configured.get(agent.model.credentialRef) !== true) return agent;
    if (agent.model.checkError?.code !== "console_unreachable") return agent;
    return {
      ...agent,
      model: { ...agent.model, availability: "ok" as const, checkError: null },
    };
  });
  const updates = agents
    .filter((agent) => agent.model?.channel === "api_key" && configured.get(agent.model.credentialRef) !== true)
    .map((agent) => ({
      agentId: agent.id,
      availability: "missing_key" as const,
      checkedAt: now,
      checkError: { code: "no_key" as const, message: ERROR_TEXT.no_key, httpStatus: null },
    }));
  const cleared = { ...state, agents, consoleBanner: null };
  if (updates.length === 0) return cleared;
  return applyAvailability(
    cleared,
    updates,
    updates.map((update) => update.agentId),
  );
}

function retryTask<T extends MachineState>(state: T, taskId: string): T {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task || task.status !== "blocked") return state;
  const agent = state.agents.find((item) => item.id === task.agentId);
  const reason = dispatchBlockReason(agent);
  if (reason) return { ...state, dispatchError: reason, submitAttempted: true };
  const now = nowIso();
  return {
    ...state,
    dispatchError: null,
    tasks: state.tasks.map((item) =>
      item.id === taskId
        ? {
            ...item,
            status: "active" as const,
            blockReason: undefined,
            modelRun: "pending" as const,
            runNonce: (item.runNonce ?? 0) + 1,
            updatedAt: now,
          }
        : item,
    ),
  };
}

function recordCheck<T extends MachineState>(
  state: T,
  action: Extract<ProjectAction, { type: "record-check" }>,
): T {
  const project = state.projects.find((item) => item.id === action.projectId);
  const agent = state.agents.find((item) => item.id === action.agentId);
  if (!project || !agent) return state;
  const now = nowIso();
  const outcome = agent.model?.availability === "ok" ? "成功" : agent.model?.checkError?.code ?? "未通过";
  let next: T = {
    ...state,
    traces: [
      ...state.traces,
      {
        id: uid("trace"),
        projectId: project.id,
        at: now,
        kind: "check",
        actorId: agent.id,
        summary: checkSummary(agent, outcome, action.latencyMs, action.usage),
      },
    ],
  };
  if (action.usage) next = addTokens(next, project, action.usage, now);
  return next;
}

export function dispatchTrace(project: Project | undefined, agentName: string, now: string): TraceEntry {
  return {
    id: uid("trace"),
    projectId: project?.id ?? "",
    at: now,
    kind: "dispatch",
    actorId: project?.leadAgentId ?? "",
    summary: `${LEAD}把差事派给 ${agentName}。`,
  };
}

function upsertAuthFromPending<T extends MachineState>(
  state: T,
  item: {
    requestId: string;
    sessionId: string;
    turnId: string;
    projectId: string;
    agentId: string;
    taskId?: string;
    toolName: string;
    risk: AuthRequest["risk"];
    actionType: AuthRequest["actionType"];
    title: string;
    summary: string;
    scope: string;
    impact: string;
    argsPreview: Record<string, unknown>;
    structuredQuestion?: StructuredQuestion;
    at: string;
  },
): T {
  const project = state.projects.find((p) => p.id === item.projectId);
  const existing = state.auths.find((a) => a.harnessRequestId === item.requestId);
  const nextCard: AuthRequest = {
    id: existing?.id ?? `auth-${item.requestId}`,
    title: item.title,
    summary: item.summary,
    risk: item.risk,
    requesterId: project?.ownerUserId ?? state.users[0]?.id ?? "user-duty",
    taskId: item.taskId ?? existing?.taskId ?? "",
    createdAt: existing?.createdAt ?? item.at,
    state: existing?.state ?? "pending",
    scope: item.scope,
    impact: item.impact,
    projectId: item.projectId,
    actionType: item.actionType,
    harnessRequestId: item.requestId,
    toolName: item.toolName,
    sessionId: item.sessionId,
    turnId: item.turnId,
    argsPreview: item.argsPreview,
    ...(item.structuredQuestion ? { structuredQuestion: item.structuredQuestion } : {}),
  };
  const auths = existing
    ? state.auths.map((a) => (a.harnessRequestId === item.requestId ? nextCard : a))
    : [nextCard, ...state.auths];
  const tasks = item.taskId
    ? state.tasks.map((task) =>
        task.id === item.taskId ? { ...task, status: "pending_auth" as const, updatedAt: item.at } : task,
      )
    : state.tasks;
  return { ...state, auths, tasks };
}

function syncHarnessPending<T extends MachineState>(state: T, requests: PendingApprovalItem[]): T {
  let next = state;
  for (const req of requests) {
    next = upsertAuthFromPending(next, {
      ...req,
      at: req.createdAt,
    });
  }
  return next;
}

function applyHarnessEvent<T extends MachineState>(state: T, event: HarnessEvent): T {
  const existingEvents = state.harnessEvents ?? [];
  if (
    existingEvents.some(
      (item) =>
        item.id === event.id ||
        (item.sessionId === event.sessionId && item.seq === event.seq && item.seq > 0),
    )
  ) {
    return state;
  }

  let next: T = {
    ...state,
    harnessEvents: [...existingEvents, event].slice(-200),
  };

  const project = next.projects.find((item) => item.id === event.projectId);
  const agent = next.agents.find((item) => item.id === event.agentId);
  const currentTurns = { ...(next.activeTurns ?? {}) };
  const existingTurn = currentTurns[event.turnId];
  const agentMode = agent?.permissionMode ?? "ask";
  const ensureTurn = (
    status: HarnessTurnSummary["status"],
  ): HarnessTurnSummary => ({
    turnId: event.turnId,
    sessionId: event.sessionId,
    projectId: event.projectId,
    agentId: event.agentId,
    taskId: event.taskId ?? existingTurn?.taskId,
    status,
    permissionMode: existingTurn?.permissionMode ?? agentMode,
    startedAt: existingTurn?.startedAt ?? event.at,
    updatedAt: event.at,
  });

  if (event.type === "item.started") {
    const turnStatus: HarnessTurnSummary["status"] =
      event.status === "paused"
        ? "paused"
        : event.status === "resumed"
          ? "running"
          : existingTurn?.status ?? "running";
    currentTurns[event.turnId] = ensureTurn(turnStatus);
    next = { ...next, activeTurns: currentTurns };

    if (event.itemKind === "user_message" || event.itemKind === "assistant_message") {
      const text = typeof event.payload?.text === "string" ? event.payload.text : event.summary;
      const msgId = `hmsg-${event.id}`;
      if (!next.messages.some((m) => m.id === msgId)) {
        const message: SessionMessage =
          event.itemKind === "user_message"
            ? {
                id: msgId,
                sessionId: event.sessionId,
                kind: "directive",
                role: "负责人",
                authorName: "你",
                at: event.at,
                body: text,
                fresh: true,
              }
            : {
                id: msgId,
                sessionId: event.sessionId,
                kind: "note",
                role: agent?.role ?? "协调",
                authorName: agent?.name ?? LEAD,
                at: event.at,
                body: text,
                fresh: true,
              };
        next = {
          ...next,
          messages: [...next.messages, message],
          sessions: next.sessions.map((s) =>
            s.id === event.sessionId
              ? { ...s, updatedAt: event.at, preview: text.slice(0, 80) }
              : s,
          ),
        };
      }
      return next;
    }

    if (event.itemKind === "worker_report" && project) {
      const inbox = ensureLeadInbox(next.sessions, project, event.at);
      const lead = next.agents.find((a) => a.id === project.leadAgentId);
      const msgId = `hreport-${event.id}`;
      const reportText =
        typeof event.payload?.report === "string" ? event.payload.report : event.summary;
      if (!next.messages.some((m) => m.id === msgId)) {
        const leadNote: SessionMessage = {
          id: msgId,
          sessionId: inbox.sessionId,
          kind: "note",
          role: "负责人",
          authorName: lead?.name ?? LEAD,
          at: event.at,
          body: `${agent?.name ?? WORKER} 禀报：${reportText}`,
          fresh: true,
          source: { label: `${WORKER}禀报`, taskId: event.taskId },
        };
        next = {
          ...next,
          sessions: inbox.sessions.map((s) =>
            s.id === inbox.sessionId
              ? { ...s, updatedAt: event.at, unread: true, preview: event.summary }
              : s,
          ),
          messages: [...next.messages, leadNote],
          traces: [
            ...next.traces,
            {
              id: `htrace-${event.id}`,
              projectId: event.projectId,
              at: event.at,
              kind: "notify",
              actorId: event.agentId,
              summary: event.summary,
            },
          ],
        };
      }
      return next;
    }

    if (event.itemKind === "status") {
      const wsDir = typeof event.payload?.workspaceDir === "string" ? event.payload.workspaceDir : undefined;
      const wsBranch =
        typeof event.payload?.workspaceBranch === "string" ? event.payload.workspaceBranch : undefined;
      const wsMode =
        event.payload?.workspaceMode === "git_worktree" || event.payload?.workspaceMode === "directory"
          ? event.payload.workspaceMode
          : undefined;
      if (event.taskId && wsDir) {
        next = {
          ...next,
          tasks: next.tasks.map((task) =>
            task.id === event.taskId
              ? {
                  ...task,
                  workspaceDir: wsDir,
                  ...(wsBranch ? { workspaceBranch: wsBranch } : {}),
                  ...(wsMode ? { workspaceMode: wsMode } : {}),
                  updatedAt: event.at,
                }
              : task,
          ),
        };
      }
      const intakeDecision = event.payload?.intakeDecision;
      if (intakeDecision === "accept" && event.payload?.route && event.payload?.event) {
        const route = event.payload.route as {
          taskId: string;
          sessionId: string;
          threadKey: string;
        };
        const ev = event.payload.event as {
          projectId: string;
          title: string;
          body: string;
          author: string;
        };
        const envelope = event.payload.authorizationEnvelope as AuthorizationEnvelope | undefined;
        if (route.taskId && route.sessionId && ev.projectId && envelope) {
          next = applyProjectAction(next, {
            type: "accept-intake-task",
            projectId: ev.projectId,
            taskId: route.taskId,
            sessionId: route.sessionId,
            title: ev.title,
            body: ev.body,
            author: ev.author,
            sourceThreadKey: route.threadKey,
            authorizationEnvelope: envelope,
            at: event.at,
          });
        }
      } else if (intakeDecision === "followup_direct" && event.payload?.route && event.payload?.event) {
        const route = event.payload.route as { sessionId: string };
        const ev = event.payload.event as { title: string; body: string; author: string };
        if (route.sessionId) {
          next = applyProjectAction(next, {
            type: "append-followup-message",
            sessionId: route.sessionId,
            author: ev.author,
            body: `${ev.title}\n\n${ev.body}`,
            at: event.at,
          });
        }
      }
    }

    if (event.itemKind === "tool_call" || event.itemKind === "delegation") {
      const traceId = `htrace-${event.id}`;
      if (!next.traces.some((t) => t.id === traceId)) {
        next = {
          ...next,
          traces: [
            ...next.traces,
            {
              id: traceId,
              projectId: event.projectId,
              at: event.at,
              kind: event.itemKind === "delegation" ? "dispatch" : "model_call",
              actorId: event.agentId,
              summary: event.summary,
            },
          ],
        };
      }
    }
    return next;
  }

  if (event.type === "request.opened") {
    currentTurns[event.turnId] = ensureTurn("awaiting_approval");
    next = { ...next, activeTurns: currentTurns };
    return upsertAuthFromPending(next, event);
  }

  if (event.type === "request.resolved") {
    currentTurns[event.turnId] = ensureTurn(
      event.decision === "rejected" ? "rejected" : "running",
    );
    const auths = next.auths.map((item) =>
      item.harnessRequestId === event.requestId
        ? {
            ...item,
            state: event.decision,
            scope: event.scope ?? item.scope,
            ...(event.selectedOptionId ? { selectedOptionId: event.selectedOptionId } : {}),
            ...(event.answerText ? { answerText: event.answerText } : {}),
          }
        : item,
    );
    const matched = next.auths.find((item) => item.harnessRequestId === event.requestId);
    const targetTaskId = event.taskId ?? matched?.taskId;
    const tasks = targetTaskId
      ? next.tasks.map((task) => {
          if (task.id !== targetTaskId) return task;
          const status =
            event.decision === "rejected" ? ("blocked" as const) : ("active" as const);
          return { ...task, status, updatedAt: event.at };
        })
      : next.tasks;
    return { ...next, activeTurns: currentTurns, auths, tasks };
  }

  if (event.type === "turn.completed") {
    currentTurns[event.turnId] = ensureTurn(event.outcome);
    next = {
      ...next,
      activeTurns: currentTurns,
      traces: [
        ...next.traces,
        {
          id: `htrace-${event.id}`,
          projectId: event.projectId,
          at: event.at,
          kind: "model_call",
          actorId: event.agentId,
          summary: `${agent?.name ?? LEAD} 本轮${event.outcome === "completed" ? "办结" : "停止"}（${event.outcome}）`,
        },
      ],
    };
    if (event.usage && project) {
      next = addTokens(next, project, event.usage, event.at);
    }
    if (event.taskId) {
      const completed = event.outcome === "completed";
      next = {
        ...next,
        tasks: next.tasks.map((task) =>
          task.id === event.taskId
            ? {
                ...task,
                status: completed ? ("pending_review" as const) : ("blocked" as const),
                reportBody: completed ? event.finalText ?? task.reportBody : task.reportBody,
                blockReason: completed
                  ? undefined
                  : event.error?.message ?? event.finalText ?? "本轮未完成",
                modelRun: undefined,
                lastReportAt: completed ? event.at : task.lastReportAt,
                updatedAt: event.at,
              }
            : task,
        ),
      };
    }
    return next;
  }

  return next;
}
