import { presentError } from "../providers/errors";
import {
  AVAILABILITY,
  BLOCKED_PREFIX,
  CHECK_FAILED,
  DISPATCH_SHORT,
  LEAD,
  NO_KEY_HINT,
  MARK_DRIFT,
  MONITOR_LABEL,
  PATROL,
  SYSTEM,
  WATCHDOG,
  WORKER,
  YOU,
  displayAgentName,
} from "../ui-terms";
import type { Agent, AuthRequest, Id, SessionMessage, Task } from "./types";

export type ProjectStatus = "setup" | "active" | "paused" | "archived";
export type ProjectRole = "lead" | "worker" | "watchdog";
export type ModelChannel = "cli" | "api_key";
export type Availability = "ok" | "missing_cli" | "missing_key" | "unverified";
export type ErrorCode =
  | "no_key"
  | "incomplete"
  | "auth_failed"
  | "bad_base_url"
  | "model_not_found"
  | "bad_request"
  | "rate_limited"
  | "timeout"
  | "network"
  | "server_error"
  | "console_unreachable"
  | "bad_key_format";

export interface CheckError {
  code: ErrorCode;
  message: string;
  /** Upstream status, or the status this server returned. Null when there was no response. */
  httpStatus: number | null;
  retryAfterMs?: number | null;
}
export type Escalation = "notify_user" | "notify_lead" | "both";
export type MonitorType =
  | "progress"
  | "drift"
  | "auth_pending"
  | "outbound"
  | "ci"
  | "cost"
  | "error";
export type AgentRuntime = "ready" | "blocked";

/** Points at a saved credential or a local CLI. Never a plaintext key. */
export interface ModelBinding {
  provider: string;
  modelId: string;
  channel: ModelChannel;
  credentialRef: string;
  availability: Availability;
  checkedAt: string;
  /** Why the last check or call failed. Null when availability is ok. */
  checkError?: CheckError | null;
  checkLatencyMs?: number;
  /** Which key the server used for this check. */
  keySource?: "user" | "shared" | "none";
}

export interface WatchdogConfig {
  enabled: boolean;
  agentId: string;
  checkInterval: string;
  escalation: Escalation;
}

export interface MonitorThreshold {
  hours?: number;
  budgetRatio?: number;
  budget?: number;
  repo?: string;
}

export interface MonitorConfig {
  type: MonitorType;
  enabled: boolean;
  threshold: MonitorThreshold;
  source: string;
}

export interface Project {
  id: Id;
  name: string;
  goal: string;
  ownerUserId: Id;
  leadAgentId: Id;
  workerAgentIds: Id[];
  watchdog: WatchdogConfig;
  monitors: MonitorConfig[];
  status: ProjectStatus;
  createdAt: string;
}

export interface Alert {
  id: Id;
  projectId: Id;
  ruleType: MonitorType;
  message: string;
  createdAt: string;
  acknowledged: boolean;
  subjectId: Id;
}

export interface MonitorEvent {
  id: Id;
  projectId: Id;
  ruleType: MonitorType;
  message: string;
  createdAt: string;
  subjectId: Id;
}

export type TraceKind = "notify" | "forward" | "dispatch" | "block" | "model_call" | "check";

export interface TraceEntry {
  id: Id;
  projectId: Id;
  at: string;
  kind: TraceKind;
  actorId: Id;
  summary: string;
}

export interface WatchdogMessage {
  id: Id;
  projectId: Id;
  at: string;
  from: "user" | "watchdog" | "monitor" | "system";
  body: string;
}

export interface RuntimeFault {
  id: Id;
  projectId: Id;
  agentId: Id;
  message: string;
  at: string;
}

export interface CiFailure {
  id: Id;
  projectId: Id;
  repo: string;
  at: string;
}

export const DEFAULT_CHECK_INTERVAL = "事件触发 + 每 30 分钟定时兜底";

/** Timer length for a Watchdog interval string. Unknown copy falls back to 30 minutes. */
const THIRTY_MINUTES = 30 * 60_000;
const MAX_INTERVAL = 24 * 3_600_000;

function positiveCount(raw: string | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** Timer length for a Watchdog interval string. 0 and unknown copy fall back to 30 minutes. Never longer than 24 hours. */
export function parseCheckInterval(value: string): number {
  const minutes = positiveCount(value.match(/每\s*(\d+)\s*分钟/)?.[1]);
  if (minutes) return Math.min(minutes * 60_000, MAX_INTERVAL);
  const hours = positiveCount(value.match(/每\s*(\d+)\s*小时/)?.[1]);
  if (hours) return Math.min(hours * 3_600_000, MAX_INTERVAL);
  if (value.includes("每天")) return MAX_INTERVAL;
  return THIRTY_MINUTES;
}

/** One status line. A blocked bot is never described as 可用. Watchdog never takes tasks. */
export function isConsoleUnreachable(
  agent: { model?: { checkError?: { code: string } | null } } | undefined,
): boolean {
  return agent?.model?.checkError?.code === "console_unreachable";
}

/**
 * Patch-01 offline: blocked runtime, or a real availability failure.
 * console_unreachable is not offline and does not reroute alerts.
 */
export function isBotOffline(agent: {
  runtime?: "ready" | "blocked";
  model?: { availability: Availability; checkError?: { code: string } | null };
} | undefined): boolean {
  if (!agent) return true;
  if (agent.runtime === "blocked") return true;
  if (isConsoleUnreachable(agent)) return false;
  return agent.model != null && agent.model.availability !== "ok";
}

export function availabilityLabel(binding: {
  availability: Availability;
  checkError?: CheckError | null;
}): string {
  if (binding.checkError && binding.availability !== "ok") {
    if (binding.availability === "unverified") return `${CHECK_FAILED}：${binding.checkError.message}`;
    return binding.checkError.message;
  }
  return AVAILABILITY_LABEL[binding.availability];
}

export function botStatusLine(
  agent: {
    runtime?: "ready" | "blocked";
    model?: { availability: Availability; checkError?: CheckError | null };
  },
  options?: { forWatchdog?: boolean },
): string {
  const availability = agent.model?.availability;
  if (agent.runtime === "blocked") {
    if (availability === "ok") {
      return options?.forWatchdog
        ? `${BLOCKED_PREFIX}依赖已恢复，重新查验后才能对话。`
        : `${BLOCKED_PREFIX}依赖已恢复，重新查验后才能派差。`;
    }
    if (agent.model?.checkError) return `${BLOCKED_PREFIX}${availabilityLabel(agent.model)}`;
    if (availability) return `${BLOCKED_PREFIX}${AVAILABILITY_LABEL[availability]}`;
    return "受阻";
  }
  if (!availability) return AVAILABILITY.unverified;
  if (agent.model?.checkError && availability !== "ok") return availabilityLabel(agent.model);
  return AVAILABILITY_LABEL[availability];
}

/** Legacy rows used from = "monitor". Those are the monitor, not Watchdog. */
export function chatSpeakerLabel(from: string): string {
  if (from === "user") return YOU;
  if (from === "monitor") return PATROL;
  if (from === "system") return SYSTEM;
  return WATCHDOG;
}

/** Joins a status line to the next sentence without a doubled period. */
export function joinSentences(status: string, next: string): string {
  return status.endsWith("。") ? `${status}${next}` : `${status}。${next}`;
}

export const MONITOR_ORDER: MonitorType[] = [
  "progress",
  "drift",
  "auth_pending",
  "outbound",
  "error",
  "ci",
  "cost",
];

export const DEFAULT_ON: MonitorType[] = [
  "progress",
  "drift",
  "auth_pending",
  "outbound",
  "error",
];

export const MONITOR_COPY: Record<
  MonitorType,
  { label: string; trigger: string; threshold: string; source: string }
> = {
  progress: {
    label: MONITOR_LABEL.progress,
    trigger: "进行中的任务超过阈值没有新回报",
    threshold: "2 小时",
    source: "内置：Task 状态与回报时间",
  },
  drift: {
    label: MONITOR_LABEL.drift,
    trigger: `回报命中任务单「不做什么」，或任务被${MARK_DRIFT}`,
    threshold: "命中即触发",
    source: "内置：任务单 + 回报 + 打回记录",
  },
  auth_pending: {
    label: MONITOR_LABEL.auth_pending,
    trigger: "授权项停在待批超过阈值",
    threshold: "1 小时",
    source: "内置：授权队列",
  },
  outbound: {
    label: MONITOR_LABEL.outbound,
    trigger: "新出现对外发送类草稿或待批项",
    threshold: "出现即触发",
    source: "内置：授权队列（动作类型为发送）",
  },
  error: {
    label: MONITOR_LABEL.error,
    trigger: `模型调用失败、可用性掉线，或${DISPATCH_SHORT}校验失败`,
    threshold: "出现即触发",
    source: "内置：运行日志与可用性检查",
  },
  ci: {
    label: MONITOR_LABEL.ci,
    trigger: "绑定仓库的 CI 失败",
    threshold: "失败即触发",
    source: "",
  },
  cost: {
    label: MONITOR_LABEL.cost,
    trigger: "累计用量超过预算比例",
    threshold: "预算的 80%",
    source: "",
  },
};

export function defaultMonitors(): MonitorConfig[] {
  return MONITOR_ORDER.map((type) => {
    const copy = MONITOR_COPY[type];
    const threshold: MonitorThreshold = {};
    if (type === "progress") threshold.hours = 2;
    if (type === "auth_pending") threshold.hours = 1;
    if (type === "cost") threshold.budgetRatio = 0.8;
    return {
      type,
      enabled: DEFAULT_ON.includes(type),
      threshold,
      source: copy.source,
    };
  });
}

export type ResumeMap = Partial<Record<MonitorType, boolean>>;

export function disableAllMonitors(monitors: MonitorConfig[]): {
  monitors: MonitorConfig[];
  resume: ResumeMap;
} {
  const resume: ResumeMap = {};
  for (const monitor of monitors) resume[monitor.type] = monitor.enabled;
  return {
    resume,
    monitors: monitors.map((monitor) => ({ ...monitor, enabled: false })),
  };
}

export function restoreMonitors(monitors: MonitorConfig[], resume: ResumeMap): MonitorConfig[] {
  return monitors.map((monitor) => ({
    ...monitor,
    enabled: resume[monitor.type] ?? false,
  }));
}

export function monitorEnabled(project: Project, type: MonitorType): boolean {
  return (
    project.watchdog.enabled &&
    project.monitors.some((monitor) => monitor.type === type && monitor.enabled)
  );
}

export const AVAILABILITY_LABEL: Record<Availability, string> = {
  ok: AVAILABILITY.ok,
  missing_cli: AVAILABILITY.missing_cli,
  missing_key: AVAILABILITY.missing_key,
  unverified: AVAILABILITY.unverified,
};

export function availabilityHint(binding: ModelBinding): string {
  if (binding.availability === "ok") return "可用性：可用。";
  if (binding.checkError?.code === "console_unreachable") {
    return `${CHECK_FAILED}：服务端不可达。暂时不能派差，也不能调用模型。`;
  }
  if (binding.checkError?.code === "incomplete") {
    return `${CHECK_FAILED}：${presentError(binding.checkError.message, binding.checkError.httpStatus)}`;
  }
  if (binding.checkError?.code === "no_key") {
    return NO_KEY_HINT;
  }
  if (binding.checkError?.code === "auth_failed") return "key 无效或已失效，请更换。";
  if (binding.checkError && binding.availability === "unverified") {
    return `${CHECK_FAILED}：${presentError(binding.checkError.message, binding.checkError.httpStatus)}`;
  }
  if (binding.availability === "missing_cli") {
    return `本机没有 ${binding.provider} CLI。安装对应 CLI，或改选一个已就绪的模型。系统不会自动换模型。`;
  }
  if (binding.availability === "missing_key") {
    return NO_KEY_HINT;
  }
  return "还没有检查这个模型。先选一个模型。";
}

export function modelLabel(binding: ModelBinding | undefined): string {
  if (!binding) return "未选择模型";
  const via = binding.channel === "cli" ? "本机 CLI" : "API Key";
  return `${binding.provider} / ${binding.modelId}（${via}）`;
}

export function canExecuteTasks(agent: { projectRole?: string } | undefined): boolean {
  return agent != null && agent.projectRole !== "watchdog";
}

export function modelChoiceLabel(item: { channel: string; ready: boolean }): string {
  if (item.channel === "api_key") return "未验证";
  return item.ready ? "可用" : "未就绪";
}

export function dispatchBlockReason(agent: Agent | undefined): string | null {
  if (!agent) return "先选择承办门人。";
  if (agent.projectRole === "watchdog") {
    return "护法只告知进度、异常和偏离，不能派差，也不能执行差事。";
  }
  if (agent.runtime === "blocked") {
    return `${displayAgentName(agent.name)} 当前受阻。模型仍为 ${agent.model?.modelId ?? "未绑定"}，系统不会自动换模型。`;
  }
  if (!agent.model || agent.model.availability !== "ok") {
    const why = agent.model ? availabilityHint(agent.model) : "这个门人没有绑定模型。";
    return `不能派给 ${displayAgentName(agent.name)}：${why}`;
  }
  return null;
}

export function hoursSince(iso: string, now: string): number {
  return (new Date(now).getTime() - new Date(iso).getTime()) / 3_600_000;
}

export function isoHoursAgo(now: string, hours: number): string {
  return new Date(new Date(now).getTime() - hours * 3_600_000).toISOString();
}

export function workerInvariant(
  project: Project,
  agents: Agent[],
): { ok: boolean; detail: string } {
  if (project.workerAgentIds.length === 0) {
    return { ok: true, detail: `没有${WORKER}。${LEAD}可以独自办理。` };
  }
  const broken = project.workerAgentIds.filter((id) => {
    const agent = agents.find((item) => item.id === id);
    return (
      !agent ||
      agent.projectRole !== "worker" ||
      agent.reportsTo !== project.leadAgentId ||
      agent.canTalkToUser !== false
    );
  });
  if (broken.length > 0) {
    return { ok: false, detail: `有${WORKER}没有向${LEAD}禀报，或可以直接对你发言。` };
  }
  return { ok: true, detail: `${WORKER}都向${LEAD}禀报，且不直接对你发言。` };
}

export function projectAgents(agents: Agent[], projectId: Id): Agent[] {
  return agents.filter((agent) => agent.projectId === projectId);
}

export function messageText(message: SessionMessage): string {
  if (message.kind === "report") {
    return [message.conclusion, ...message.points].join("\n");
  }
  return message.body;
}

/** Project JSON plus bot bindings. Credential secrets are not part of this shape. */
export function serializeProjectData(project: Project, agents: Agent[]) {
  return {
    project,
    bots: projectAgents(agents, project.id).map((agent) => ({
      id: agent.id,
      name: agent.name,
      duty: agent.duty ?? "",
      projectRole: agent.projectRole ?? null,
      reportsTo: agent.reportsTo ?? null,
      canTalkToUser: agent.canTalkToUser ?? null,
      runtime: agent.runtime ?? null,
      permissionMode: agent.permissionMode ?? "ask",
      model: agent.model
        ? {
            provider: agent.model.provider,
            modelId: agent.model.modelId,
            channel: agent.model.channel,
            credentialRef: agent.model.credentialRef,
            availability: agent.model.availability,
            checkedAt: agent.model.checkedAt,
            checkError: agent.model.checkError ?? null,
          }
        : null,
    })),
  };
}

export function taskBelongsTo(task: Task, projectId: Id): boolean {
  return task.projectId === projectId;
}

export function authBelongsTo(auth: AuthRequest, projectId: Id): boolean {
  return auth.projectId === projectId;
}
