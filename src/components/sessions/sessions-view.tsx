"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  FileText,
  GitBranch,
  GitFork,
  Globe,
  Maximize2,
  Minimize2,
  Send,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { RoleChip } from "@/components/console/role-chip";
import { StatusChip } from "@/components/console/status-chip";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { ProgressMindMap, type MindRoleRef } from "@/components/sessions/progress-mindmap";
import { useConsole } from "@/lib/console-store";
import {
  PERMISSION_MODES,
  type Agent,
  type AuthRequest,
  type PermissionMode,
  type SessionMessage,
} from "@/lib/domain";
import {
  chatSpeakerLabel,
  isBotOffline,
  isConsoleUnreachable,
  modelLabel,
} from "@/lib/domain/project";
import { formatStamp } from "@/lib/format";
import { fetchExternalWatchdogStatus } from "@/lib/harness/client";
import type { ExternalWatchdogStatus, HarnessEvent } from "@/lib/harness/protocol";
import { getProviderAdapter } from "@/lib/providers";
import { buildWatchdogRequest } from "@/lib/providers/prompts";
import {
  AUTH_ENVELOPE_TITLE,
  CANCEL_TURN,
  CHANGE_SCOPE,
  DELEGATE_VIA_LEAD,
  DESKTOP_REQUIRED,
  FULL_ACCESS_BANNER_TEXT,
  FULL_ACCESS_CONFIRM_BTN,
  FULL_ACCESS_CONFIRM_DESC,
  FULL_ACCESS_CONFIRM_TITLE,
  FULL_ACCESS_EXIT_BTN,
  HARNESS_DESKTOP_HINT,
  HARNESS_STATUS_LABEL,
  INLINE_APPROVALS_TITLE,
  LEAD,
  LEAD_DUTY,
  LEAD_INPUT_PLACEHOLDER,
  NEW_PROJECT_SHORT,
  PAUSE_TURN,
  PERMISSION_MODE_HINT,
  PERMISSION_MODE_LABEL,
  PERMISSION_MODE_TITLE,
  PROGRESS_MINDMAP_TITLE,
  PROGRESS_SIDEBAR_TITLE,
  RESUME_TURN,
  RISK,
  ROLES_SIDEBAR_TITLE,
  ROLE_GROUP_CORE,
  ROLE_GROUP_WORKERS,
  SCAN_ONCE,
  SEND_MESSAGE,
  STRUCTURED_QUESTION_HINT,
  WATCHDOG,
  WATCHDOG_DUTY,
  WORKER,
  WORKER_DIRECT_HINT,
  displayAgentName,
} from "@/lib/ui-terms";
import { useMinWidth } from "@/lib/use-min-width";

type RoleSelection = MindRoleRef;
type MobilePane = "roles" | "chat" | "progress";

async function loadWatchdogStatus(): Promise<ExternalWatchdogStatus | null> {
  const data = await fetchExternalWatchdogStatus();
  return data?.status ?? null;
}

type AvatarTone =
  | "coral"
  | "orange"
  | "cocoa"
  | "cobalt"
  | "magenta"
  | "emerald"
  | "vermilion"
  | "indigo"
  | "teal";

const WORKER_TONE_CYCLE: AvatarTone[] = [
  "cocoa",
  "cobalt",
  "magenta",
  "emerald",
  "vermilion",
  "indigo",
  "teal",
];

function workerAvatarTone(worker: Agent | null | undefined, index: number): AvatarTone {
  const hint = `${worker?.name ?? ""} ${worker?.duty ?? ""} ${worker?.role ?? ""}`;
  if (hint.includes("代码") || hint.includes("研发") || hint.includes("开发")) return "cocoa";
  if (hint.includes("视觉") || hint.includes("设计") || hint.includes("界面")) return "cobalt";
  if (hint.includes("写作") || hint.includes("文案") || hint.includes("编辑")) return "magenta";
  if (hint.includes("调研") || hint.includes("研究") || hint.includes("分析")) return "emerald";
  if (hint.includes("市场") || hint.includes("运营") || hint.includes("推广")) return "vermilion";
  if (hint.includes("质检") || hint.includes("审") || hint.includes("测试")) return "indigo";
  return WORKER_TONE_CYCLE[index % WORKER_TONE_CYCLE.length] ?? "cobalt";
}

function RoleAvatar({
  tone,
  shape = "drop",
  size = 34,
}: {
  tone: AvatarTone;
  shape?: "drop" | "blob" | "pill" | "gem";
  size?: number;
}) {
  const paths: Record<"drop" | "blob" | "pill" | "gem", string> = {
    drop: "M17.5 3.2C23.8 3.2 31.2 12.6 31.8 20.4C32.4 27.6 26.8 32.8 18 32.8C9.2 32.8 4.2 27.9 4.2 20.6C4.2 13.5 11.2 3.2 17.5 3.2Z",
    blob: "M12.2 4.4C18.8 2.8 28.6 6.8 31.4 15.6C33.8 23.4 27.8 32.4 18.4 32.4C9.4 32.4 3.6 26.2 4.4 17.6C5.1 10.6 7.4 5.6 12.2 4.4Z",
    pill: "M18 3.6C26.4 3.6 32.4 9.8 32.4 18.2C32.4 26.6 26.4 32.4 18 32.4C9.6 32.4 3.6 26.6 3.6 18.2C3.6 9.8 9.6 3.6 18 3.6Z",
    gem: "M17.8 3.6C24.6 3.6 31.8 9.4 32 17.8C32.2 25.8 26.2 32.4 17.8 32.4C9.6 32.4 4.2 26.6 4 18.4C3.8 10.4 11 3.6 17.8 3.6Z",
  };
  return (
    <span className={`grok-role-avatar is-${tone}`} style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 36 36" width={size} height={size} focusable="false">
        <path d={paths[shape]} fill="currentColor" />
        <rect x="13.4" y="15.2" width="2.5" height="6.2" rx="1.25" fill="#ffffff" />
        <rect x="20.1" y="15.2" width="2.5" height="6.2" rx="1.25" fill="#ffffff" />
      </svg>
    </span>
  );
}

function roleStatusTone(agent: Agent | undefined, busy = false): "busy" | "ok" | "warn" {
  if (busy) return "busy";
  if (!agent) return "warn";
  if (isBotOffline(agent) || isConsoleUnreachable(agent)) return "warn";
  return "ok";
}

function ToolStepIcon({ toolName }: { toolName?: string }) {
  switch (toolName) {
    case "run_command":
      return <Terminal size={14} aria-hidden="true" />;
    case "read_file":
    case "write_file":
    case "edit_file":
    case "list_dir":
      return <FileText size={14} aria-hidden="true" />;
    case "web_fetch":
      return <Globe size={14} aria-hidden="true" />;
    case "github_api":
      return <GitBranch size={14} aria-hidden="true" />;
    case "delegate_task":
      return <Sparkles size={14} aria-hidden="true" />;
    case "dispatch_parallel_plan":
      return <GitFork size={14} aria-hidden="true" />;
    default:
      return <Wrench size={14} aria-hidden="true" />;
  }
}

export function SessionsView({ projectId }: { projectId: string }) {
  const router = useRouter();
  const {
    state,
    dispatch,
    hydrated,
    sendLeadMessage,
    pauseTurn,
    resumeTurn,
    cancelTurn,
    resolveAuth,
  } = useConsole();
  const wide = useMinWidth(900);
  const [selectedRole, setSelectedRole] = useState<RoleSelection>({ kind: "lead" });
  const [mobilePane, setMobilePane] = useState<MobilePane>("chat");
  const [progressOpen, setProgressOpen] = useState(false);
  const [progressWide, setProgressWide] = useState(false);
  const [draft, setDraft] = useState("");
  const [watchdogDraft, setWatchdogDraft] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [externalWatchdog, setExternalWatchdog] = useState<ExternalWatchdogStatus | null>(null);
  const [pendingFullAccess, setPendingFullAccess] = useState<
    | { target: "session"; id: string; label: string }
    | { target: "agent"; id: string; label: string }
    | null
  >(null);
  const leadInputRef = useRef<HTMLTextAreaElement>(null);
  const chatFeedRef = useRef<HTMLDivElement>(null);

  const project = state.projects.find((item) => item.id === projectId);
  const projectAgents = state.agents.filter((item) => item.projectId === projectId);
  const lead = projectAgents.find((item) => item.id === project?.leadAgentId);
  const watchdog = projectAgents.find((item) => item.id === project?.watchdog.agentId);
  const workers = (project?.workerAgentIds ?? [])
    .map((id) => projectAgents.find((agent) => agent.id === id))
    .filter((agent): agent is Agent => agent !== undefined);

  const sessions = state.sessions.filter((item) => item.projectId === projectId);
  const session = sessions.find((item) => item.channel === "lead") ?? sessions[0] ?? null;
  const threadMessages = state.messages.filter((item) => item.sessionId === session?.id);

  const projectTasks = state.tasks.filter((item) => item.projectId === projectId);
  const doneTaskCount = projectTasks.filter((task) => task.status === "done").length;
  const projectAuths = state.auths.filter((item) => item.projectId === projectId);
  const pendingAuths = projectAuths.filter((item) => item.state === "pending");
  const chatPendingAuths = pendingAuths.filter((auth) =>
    Boolean(auth.harnessRequestId || auth.structuredQuestion || (session && auth.sessionId === session.id)),
  );
  const projectAlerts = state.alerts.filter((item) => item.projectId === projectId);
  const unreadAlerts = projectAlerts.filter((item) => !item.acknowledged);
  const watchdogMsgs = state.watchdogMessages.filter((item) => item.projectId === projectId);

  const harnessStatus = state.harnessStatus ?? "offline";
  const isHarnessReady = harnessStatus === "connected";

  useEffect(() => {
    if (harnessStatus !== "connected") return;
    let cancelled = false;
    void loadWatchdogStatus().then((status) => {
      if (!cancelled && status) setExternalWatchdog(status);
    });
    return () => {
      cancelled = true;
    };
  }, [harnessStatus]);

  const activeWorkerIndex =
    selectedRole.kind === "worker"
      ? workers.findIndex((worker) => worker.id === selectedRole.agentId)
      : -1;
  const activeWorker = activeWorkerIndex >= 0 ? workers[activeWorkerIndex] ?? null : null;
  const effectiveRole: RoleSelection =
    selectedRole.kind === "worker" && !activeWorker ? { kind: "lead" } : selectedRole;

  const projectHarnessEvents = (state.harnessEvents ?? []).filter(
    (event) => event.projectId === projectId,
  );
  const sessionEvents = projectHarnessEvents.filter(
    (event): event is Extract<HarnessEvent, { type: "item.started" }> =>
      event.sessionId === session?.id &&
      event.type === "item.started" &&
      event.itemKind !== "user_message" &&
      event.itemKind !== "assistant_message",
  );

  const activeTurn = session
    ? Object.values(state.activeTurns ?? {})
        .filter(
          (turn) =>
            turn.sessionId === session.id &&
            (turn.status === "running" ||
              turn.status === "paused" ||
              turn.status === "awaiting_approval"),
        )
        .at(-1) ?? null
    : null;

  const lastLeadMsg = threadMessages.at(-1);
  const leadPreview = activeTurn
    ? "对话办理中…"
    : lastLeadMsg
      ? lastLeadMsg.kind === "report"
        ? lastLeadMsg.conclusion
        : lastLeadMsg.body
      : lead?.duty || LEAD_DUTY;
  const lastWatchdogMsg = watchdogMsgs.at(-1);
  const watchdogPreview = !project?.watchdog.enabled
    ? "巡查已关闭"
    : unreadAlerts.length > 0
      ? unreadAlerts[0]?.message || WATCHDOG_DUTY
      : lastWatchdogMsg?.body || WATCHDOG_DUTY;

  const effectivePerm = session?.permissionMode ?? lead?.permissionMode ?? "ask";
  const watchdogOffline = Boolean(project?.watchdog.enabled && isBotOffline(watchdog));
  const watchdogUnreachable = Boolean(project?.watchdog.enabled && isConsoleUnreachable(watchdog));
  const watchdogChatClosed = !project?.watchdog.enabled || watchdogOffline || watchdogUnreachable;

  useEffect(() => {
    const el = chatFeedRef.current;
    if (!el) return;
    if (effectiveRole.kind === "lead" || effectiveRole.kind === "watchdog") {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = 0;
    }
  }, [
    hydrated,
    effectiveRole.kind,
    threadMessages.length,
    sessionEvents.length,
    chatPendingAuths.length,
    watchdogMsgs.length,
  ]);

  async function handleSendLead() {
    if (!session || !draft.trim() || !isHarnessReady || sending) return;
    setSendError(null);
    setSending(true);
    try {
      const text = draft.trim();
      setDraft("");
      await sendLeadMessage(projectId, session.id, text);
    } catch (error) {
      setSendError(error instanceof Error ? error.message : "发送失败");
    } finally {
      setSending(false);
    }
  }

  function handleSendWatchdog() {
    const text = watchdogDraft.trim();
    if (!text || !project?.watchdog.enabled || watchdogChatClosed || !watchdog?.model) return;
    const request =
      watchdog.model.channel === "api_key"
        ? buildWatchdogRequest({
            project,
            agents: state.agents,
            tasks: state.tasks,
            alerts: state.alerts,
            watchdogMessages: state.watchdogMessages,
            userText: text,
            model: watchdog.model,
          })
        : null;
    dispatch({ type: "watchdog-send", projectId: project.id, text });
    setWatchdogDraft("");
    if (!request) {
      dispatch({ type: "watchdog-mock-reply", projectId: project.id });
      return;
    }
    void getProviderAdapter()
      .invoke(request)
      .then((result) => {
        dispatch({
          type: "settle-model-call",
          projectId: project.id,
          agentId: watchdog.id,
          kind: "watchdog",
          result,
        });
      });
  }

  function selectRole(next: RoleSelection) {
    setSelectedRole(next);
    setSendError(null);
    if (!wide) setMobilePane("chat");
  }

  function delegateViaLead(worker: Agent) {
    const workerLabel = displayAgentName(worker.name);
    setSelectedRole({ kind: "lead" });
    setDraft((prev) =>
      prev.trim().length > 0 ? prev : `请安排「${workerLabel}」处理：`,
    );
    if (!wide) setMobilePane("chat");
    window.setTimeout(() => {
      leadInputRef.current?.focus();
    }, 0);
  }

  if (!hydrated) {
    return (
      <div className="page">
        <h1 className="page-title">议事</h1>
        <DataPlaceholder />
      </div>
    );
  }

  const workerTasks = activeWorker
    ? projectTasks.filter((task) => task.agentId === activeWorker.id)
    : [];
  const workerEvents = activeWorker
    ? projectHarnessEvents.filter(
        (event): event is Extract<HarnessEvent, { type: "item.started" }> =>
          event.agentId === activeWorker.id && event.type === "item.started",
      )
    : [];

  return (
    <div
      className="grok-workspace"
      data-progress-open={progressOpen ? "true" : "false"}
      data-progress-wide={progressOpen && progressWide ? "true" : "false"}
    >
      <h1 className="sr-only">议事 · 左职位中聊天右进度导图</h1>
      <div className="grok-mobile-switch" role="group" aria-label="工作台视图切换">
        <button
          type="button"
          className="filter-chip"
          aria-pressed={mobilePane === "roles"}
          onClick={() => setMobilePane("roles")}
        >
          {ROLES_SIDEBAR_TITLE}
        </button>
        <button
          type="button"
          className="filter-chip"
          aria-pressed={mobilePane === "chat"}
          onClick={() => setMobilePane("chat")}
        >
          聊天
        </button>
        <button
          type="button"
          className="filter-chip"
          aria-pressed={mobilePane === "progress"}
          onClick={() => {
            setProgressOpen(true);
            setMobilePane("progress");
          }}
        >
          {PROGRESS_SIDEBAR_TITLE}
        </button>
      </div>

      <aside
        className="grok-roles-rail"
        data-testid="roles-sidebar"
        hidden={!wide && mobilePane !== "roles"}
        aria-label={ROLES_SIDEBAR_TITLE}
      >
        <div className="grok-rail-top">
          <div className="grok-project-row">
            <select
              aria-label="切换宗门"
              data-testid="workspace-project-select"
              className="console-control grok-project-select"
              value={projectId}
              onChange={(event) => router.push(`/projects/${event.target.value}/sessions`)}
            >
              {state.projects.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
            <Link
              href="/projects/new"
              className={buttonVariants({ variant: "outline" })}
              title="新立宗门"
            >
              + {NEW_PROJECT_SHORT}
            </Link>
          </div>
          <span className="t-xs muted truncate-1">
            {project?.goal || "尚未设定宗门所求"}
          </span>
        </div>

        <div className="grok-roles-scroll">
          <div className="grok-role-group">
            <p className="grok-group-label">{ROLE_GROUP_CORE}</p>
            <button
              type="button"
              className="grok-role-btn"
              data-testid="role-item-lead"
              aria-current={effectiveRole.kind === "lead" ? "true" : undefined}
              onClick={() => selectRole({ kind: "lead" })}
            >
              <RoleAvatar tone="coral" shape="blob" size={34} />
              <span className="grok-role-meta">
                <span className="grok-role-title-row">
                  <strong className="truncate-1">{displayAgentName(lead?.name) || LEAD}</strong>
                  <span className="grok-role-tag">{LEAD}</span>
                </span>
                <span className="grok-role-preview truncate-1">{leadPreview}</span>
              </span>
              <span className="grok-role-right">
                {pendingAuths.length > 0 ? (
                  <span className="grok-count-pill is-warn" title="待批阅">
                    {pendingAuths.length}
                  </span>
                ) : null}
                <span
                  className={`grok-dot is-${roleStatusTone(lead, activeTurn?.status === "running")}`}
                  aria-hidden="true"
                />
              </span>
            </button>

            <button
              type="button"
              className="grok-role-btn"
              data-testid="role-item-watchdog"
              aria-current={effectiveRole.kind === "watchdog" ? "true" : undefined}
              onClick={() => selectRole({ kind: "watchdog" })}
            >
              <RoleAvatar tone="orange" shape="drop" size={34} />
              <span className="grok-role-meta">
                <span className="grok-role-title-row">
                  <strong className="truncate-1">{displayAgentName(watchdog?.name) || WATCHDOG}</strong>
                  <span className="grok-role-tag">{WATCHDOG}</span>
                </span>
                <span className="grok-role-preview truncate-1">{watchdogPreview}</span>
              </span>
              <span className="grok-role-right">
                {unreadAlerts.length > 0 ? (
                  <span className="grok-count-pill is-alert" title="未确认警讯">
                    {unreadAlerts.length}
                  </span>
                ) : null}
                <span
                  className={`grok-dot is-${project?.watchdog.enabled ? roleStatusTone(watchdog) : "off"}`}
                  aria-hidden="true"
                />
              </span>
            </button>
          </div>

          <div className="grok-role-group">
            <div className="grok-group-head">
              <p className="grok-group-label">
                {ROLE_GROUP_WORKERS}（{workers.length}）
              </p>
              <Link href={`/projects/${projectId}`} className="t-xs muted">
                宗门页
              </Link>
            </div>
            {workers.length === 0 ? (
              <p className="t-xs muted" style={{ padding: "6px 8px" }}>
                当前宗门未配置子弟。
              </p>
            ) : (
              workers.map((worker, index) => {
                const workerTaskList = projectTasks.filter((t) => t.agentId === worker.id);
                const count = workerTaskList.length;
                const activeCount = workerTaskList.filter(
                  (t) => t.status === "active" || t.status === "pending_auth",
                ).length;
                const latestWorkerTask = workerTaskList[0];
                const shapes: ("drop" | "blob" | "pill" | "gem")[] = ["drop", "gem", "pill", "blob"];
                return (
                  <button
                    key={worker.id}
                    type="button"
                    className="grok-role-btn"
                    data-testid={`role-item-${worker.id}`}
                    aria-current={
                      effectiveRole.kind === "worker" && effectiveRole.agentId === worker.id
                        ? "true"
                        : undefined
                    }
                    onClick={() => selectRole({ kind: "worker", agentId: worker.id })}
                  >
                    <RoleAvatar
                      tone={workerAvatarTone(worker, index)}
                      shape={shapes[index % shapes.length]}
                      size={34}
                    />
                    <span className="grok-role-meta">
                      <span className="grok-role-title-row">
                        <strong className="truncate-1">{displayAgentName(worker.name)}</strong>
                        {worker.role ? <span className="grok-role-tag">{worker.role}</span> : null}
                      </span>
                      <span className="grok-role-preview truncate-1">
                        {latestWorkerTask?.goal || worker.duty || modelLabel(worker.model)}
                      </span>
                    </span>
                    <span className="grok-role-right">
                      {count > 0 ? (
                        <span className="grok-count-pill" title={`${activeCount} 进行 / 共 ${count} 差事`}>
                          {count}
                        </span>
                      ) : null}
                      <span
                        className={`grok-dot is-${roleStatusTone(worker, activeCount > 0)}`}
                        aria-hidden="true"
                      />
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <footer className="grok-rail-foot">
          <div className="grok-quick-links">
            <Link href={`/projects/${projectId}/tasks`}>差事 ({projectTasks.length})</Link>
            <Link href={`/projects/${projectId}/approvals`}>
              批阅{pendingAuths.length > 0 ? ` (${pendingAuths.length})` : ""}
            </Link>
            <Link href="/settings/connections">通联</Link>
          </div>
          <Link
            href="/settings/connections"
            className="grok-engine-strip"
            data-testid="sidebar-engine-status"
          >
            <span className="grok-engine-pill">
              <span className={`grok-dot is-${isHarnessReady ? "ok" : "warn"}`} aria-hidden="true" />
              <span className="t-xs">引擎 · {HARNESS_STATUS_LABEL[harnessStatus]}</span>
            </span>
            <span className="grok-engine-pill">
              <span
                className={`grok-dot is-${
                  isHarnessReady
                    ? externalWatchdog?.active
                      ? externalWatchdog.state === "healthy"
                        ? "ok"
                        : "warn"
                      : "off"
                    : "off"
                }`}
                aria-hidden="true"
              />
              <span className="t-xs muted">
                {isHarnessReady
                  ? externalWatchdog?.active
                    ? `监护 · ${externalWatchdog.state}`
                    : "监护 · 独立"
                  : DESKTOP_REQUIRED}
              </span>
            </span>
          </Link>
        </footer>
      </aside>

      <section
        className="grok-chat-stage"
        data-testid="chat-stage"
        hidden={!wide && mobilePane !== "chat"}
        aria-label="聊天"
      >
        <header className="grok-chat-head">
          <div className="grok-chat-head-id">
            {effectiveRole.kind === "lead" ? (
              <>
                <RoleAvatar tone="coral" shape="blob" size={32} />
                <div>
                  <div className="grok-head-title-row">
                    <strong>{displayAgentName(lead?.name) || LEAD}</strong>
                    <span className="grok-role-tag">{LEAD}</span>
                  </div>
                  <p className="t-xs muted truncate-1">{modelLabel(lead?.model)}</p>
                </div>
              </>
            ) : effectiveRole.kind === "watchdog" ? (
              <>
                <RoleAvatar tone="orange" shape="drop" size={32} />
                <div>
                  <div className="grok-head-title-row">
                    <strong>{displayAgentName(watchdog?.name) || WATCHDOG}</strong>
                    <span className="grok-role-tag">{WATCHDOG}</span>
                    <span className="t-xs muted">
                      · {project?.watchdog.enabled ? "已开启规则巡查" : "巡查已停用"}
                    </span>
                  </div>
                  <p className="t-xs muted truncate-1">{modelLabel(watchdog?.model)}</p>
                </div>
              </>
            ) : (
              <>
                <RoleAvatar
                  tone={workerAvatarTone(activeWorker, Math.max(0, activeWorkerIndex))}
                  shape="drop"
                  size={32}
                />
                <div>
                  <div className="grok-head-title-row">
                    <strong>{displayAgentName(activeWorker?.name)}</strong>
                    <span className="grok-role-tag">{activeWorker?.role || WORKER}</span>
                  </div>
                  <p className="t-xs muted truncate-1">
                    {activeWorker?.duty || modelLabel(activeWorker?.model)}
                  </p>
                </div>
              </>
            )}
          </div>

          <div className="grok-chat-head-actions">
            {effectiveRole.kind === "lead" ? (
              <>
                <label className="t-xs muted" htmlFor="session-perm-select">
                  {PERMISSION_MODE_TITLE}
                </label>
                <select
                  id="session-perm-select"
                  data-testid="session-permission-select"
                  className="console-control"
                  value={effectivePerm}
                  title={PERMISSION_MODE_HINT[effectivePerm]}
                  onChange={(event) => {
                    if (!session) return;
                    const nextMode = event.target.value as PermissionMode;
                    if (nextMode === "full_access" && effectivePerm !== "full_access") {
                      setPendingFullAccess({
                        target: "session",
                        id: session.id,
                        label: displayAgentName(lead?.name) || LEAD,
                      });
                      return;
                    }
                    setPendingFullAccess(null);
                    dispatch({
                      type: "set-session-permission-mode",
                      sessionId: session.id,
                      permissionMode: nextMode,
                    });
                  }}
                >
                  {PERMISSION_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {PERMISSION_MODE_LABEL[mode]}
                    </option>
                  ))}
                </select>
                {activeTurn ? (
                  <div className="inline-actions">
                    {activeTurn.status === "paused" ? (
                      <Button
                        type="button"
                        variant="outline"
                        data-testid="resume-turn-btn"
                        onClick={() => void resumeTurn(activeTurn.turnId)}
                      >
                        {RESUME_TURN}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        data-testid="pause-turn-btn"
                        onClick={() => void pauseTurn(activeTurn.turnId)}
                      >
                        {PAUSE_TURN}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      data-testid="cancel-turn-btn"
                      onClick={() => void cancelTurn(activeTurn.turnId)}
                    >
                      {CANCEL_TURN}
                    </Button>
                  </div>
                ) : null}
              </>
            ) : effectiveRole.kind === "watchdog" ? (
              <div className="inline-actions">
                <Button
                  type="button"
                  variant="outline"
                  data-testid="chat-scan-monitors"
                  onClick={() => dispatch({ type: "scan-monitors", projectId })}
                >
                  {SCAN_ONCE}
                </Button>
                {project ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      dispatch({
                        type: "set-watchdog-enabled",
                        projectId: project.id,
                        enabled: !project.watchdog.enabled,
                      })
                    }
                  >
                    {project.watchdog.enabled ? "关闭护法" : "开启护法"}
                  </Button>
                ) : null}
              </div>
            ) : activeWorker ? (
              <select
                aria-label={`${displayAgentName(activeWorker.name)} 授权分级`}
                data-testid={`worker-permission-select-${activeWorker.id}`}
                className="console-control"
                value={activeWorker.permissionMode ?? "ask"}
                onChange={(event) => {
                  const nextMode = event.target.value as PermissionMode;
                  if (nextMode === "full_access" && (activeWorker.permissionMode ?? "ask") !== "full_access") {
                    setPendingFullAccess({
                      target: "agent",
                      id: activeWorker.id,
                      label: displayAgentName(activeWorker.name),
                    });
                    return;
                  }
                  setPendingFullAccess(null);
                  dispatch({
                    type: "set-agent-permission-mode",
                    agentId: activeWorker.id,
                    permissionMode: nextMode,
                  });
                }}
              >
                {PERMISSION_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {PERMISSION_MODE_LABEL[mode]}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
        </header>

        {pendingFullAccess ? (
          <div
            className="full-access-confirm"
            role="alertdialog"
            aria-label={FULL_ACCESS_CONFIRM_TITLE}
            data-testid="full-access-confirm-bar"
          >
            <div className="full-access-copy">
              <AlertTriangle size={16} aria-hidden="true" />
              <div>
                <strong className="t-sm">
                  {FULL_ACCESS_CONFIRM_TITLE}（{pendingFullAccess.label}）
                </strong>
                <p className="t-xs">{FULL_ACCESS_CONFIRM_DESC}</p>
              </div>
            </div>
            <div className="inline-actions">
              <Button
                type="button"
                variant="destructive"
                data-testid="confirm-full-access-btn"
                onClick={() => {
                  if (pendingFullAccess.target === "session") {
                    dispatch({
                      type: "set-session-permission-mode",
                      sessionId: pendingFullAccess.id,
                      permissionMode: "full_access",
                    });
                  } else {
                    dispatch({
                      type: "set-agent-permission-mode",
                      agentId: pendingFullAccess.id,
                      permissionMode: "full_access",
                    });
                  }
                  setPendingFullAccess(null);
                }}
              >
                {FULL_ACCESS_CONFIRM_BTN}
              </Button>
              <Button
                type="button"
                variant="outline"
                data-testid="cancel-full-access-btn"
                onClick={() => setPendingFullAccess(null)}
              >
                取消
              </Button>
            </div>
          </div>
        ) : null}

        {(effectiveRole.kind === "lead" && effectivePerm === "full_access") ||
        (effectiveRole.kind === "worker" && activeWorker?.permissionMode === "full_access") ? (
          <div
            className="full-access-banner"
            role="status"
            data-testid="full-access-warning-banner"
          >
            <div className="full-access-copy">
              <AlertTriangle size={15} aria-hidden="true" />
              <span className="t-xs">
                <strong>高危模式已开启</strong> · {FULL_ACCESS_BANNER_TEXT}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              data-testid="exit-full-access-btn"
              onClick={() => {
                if (effectiveRole.kind === "lead" && session) {
                  dispatch({
                    type: "set-session-permission-mode",
                    sessionId: session.id,
                    permissionMode: "ask",
                  });
                } else if (effectiveRole.kind === "worker" && activeWorker) {
                  dispatch({
                    type: "set-agent-permission-mode",
                    agentId: activeWorker.id,
                    permissionMode: "ask",
                  });
                }
              }}
            >
              {FULL_ACCESS_EXIT_BTN}
            </Button>
          </div>
        ) : null}

        <div className="grok-chat-feed" ref={chatFeedRef} data-testid="chat-feed-scroll">
          <div className="grok-chat-feed-inner">
            {effectiveRole.kind === "lead" ? (
              <>
                {session ? (
                  <>
                    {threadMessages.length === 0 ? (
                      <div className="grok-welcome">
                        <h2 className="t-xl">向{displayAgentName(lead?.name) || LEAD}下达所求</h2>
                        <p className="t-sm muted">
                          直接在这里发话即可；宗主会自动拆解任务、调度子弟，右侧可随时展开工作进度思维导图。
                        </p>
                      </div>
                    ) : (
                      threadMessages.map((item) => (
                        <MessageBubble
                          key={item.id}
                          message={item}
                          projectId={projectId}
                        />
                      ))
                    )}

                    {sessionEvents.length > 0 ? (
                      <div className="grok-tool-stack" aria-label="执行步骤">
                        {sessionEvents.map((evt) => (
                          <details key={evt.id} className="grok-tool-card">
                            <summary className="grok-tool-summary">
                              <ChevronRight size={13} className="grok-chev" aria-hidden="true" />
                              <ToolStepIcon toolName={evt.toolName} />
                              <span className="t-sm">{evt.summary || evt.toolName || evt.itemKind}</span>
                              <span className="t-xs muted tabular grok-tool-time">
                                {formatStamp(evt.at)}
                              </span>
                            </summary>
                            <div className="grok-tool-body">
                              <p className="t-xs muted mono">
                                工具：{evt.toolName ?? evt.itemKind} · 状态：{evt.status ?? "completed"}
                              </p>
                              {evt.payload ? (
                                <pre className="auth-args">{JSON.stringify(evt.payload, null, 2)}</pre>
                              ) : null}
                            </div>
                          </details>
                        ))}
                      </div>
                    ) : null}

                    {chatPendingAuths.length > 0 ? (
                      <div className="grok-inline-approvals" data-testid="inline-approvals-stack">
                        <p className="t-xs muted">{INLINE_APPROVALS_TITLE}（{chatPendingAuths.length}）</p>
                        {chatPendingAuths.map((auth) => (
                          <InlineApprovalCard
                            key={auth.id}
                            auth={auth}
                            onResolve={(decision, scope, answer) =>
                              void resolveAuth(auth.id, decision, scope, answer)
                            }
                          />
                        ))}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="empty">
                    <h2 className="t-xl">尚无议题</h2>
                    <p className="t-md muted">先新立宗门或从差事发起第一轮议事。</p>
                  </div>
                )}
              </>
            ) : effectiveRole.kind === "watchdog" ? (
              <div className="grok-watchdog-feed">
                {unreadAlerts.length > 0 ? (
                  <div className="grok-alert-banner">
                    <p className="t-xs muted">未确认警讯（{unreadAlerts.length}）</p>
                    <ul className="alert-list">
                      {unreadAlerts.map((alert) => (
                        <li key={alert.id} className="alert-row" data-ack="false">
                          <span className="t-xs muted tabular">{formatStamp(alert.createdAt)}</span>
                          <span className="t-sm">{alert.message}</span>
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => dispatch({ type: "acknowledge-alert", id: alert.id })}
                          >
                            确认
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {watchdogMsgs.length === 0 ? (
                  <div className="grok-welcome">
                    <h2 className="t-xl">与护法对话</h2>
                    <p className="t-sm muted">
                      护法只盯进度、异常与偏离，不亲自派差或改代码；你可以随时向它追问当前阻塞原因。
                    </p>
                  </div>
                ) : (
                  watchdogMsgs.map((msg) => (
                    <article
                      key={msg.id}
                      className={`grok-bubble ${msg.from === "user" ? "is-user" : "is-agent"}`}
                    >
                      <div className="grok-bubble-head">
                        <span className="t-xs muted">{chatSpeakerLabel(msg.from)}</span>
                        <time className="t-xs muted tabular" dateTime={msg.at}>
                          {formatStamp(msg.at)}
                        </time>
                      </div>
                      <p className="message-body">{msg.body}</p>
                    </article>
                  ))
                )}
              </div>
            ) : activeWorker ? (
              <div className="grok-worker-feed">
                <div className="grok-worker-card">
                  <div className="grok-worker-card-top">
                    <strong>{displayAgentName(activeWorker.name)}</strong>
                    <span className="t-xs muted">{modelLabel(activeWorker.model)}</span>
                  </div>
                  <p className="t-sm muted">
                    职司：{activeWorker.duty || "专项执行"} · 禀报对象：{displayAgentName(lead?.name) || LEAD}
                  </p>
                </div>

                <h2 className="t-md">名下差事（{workerTasks.length}）</h2>
                {workerTasks.length === 0 ? (
                  <p className="t-sm muted">
                    暂无派给该子弟的差事，可点下方按钮切回宗主由宗主统筹分派。
                  </p>
                ) : (
                  <div className="grok-worker-tasks">
                    {workerTasks.map((task) => (
                      <article key={task.id} className="grok-bubble is-agent">
                        <div className="grok-bubble-head">
                          <strong>{task.goal}</strong>
                          <StatusChip status={task.status} />
                        </div>
                        <p className="t-xs muted">
                          呈交：{task.artifact} · 更新：{formatStamp(task.updatedAt)}
                        </p>
                        {task.authorizationEnvelope ? (
                          <div className="auth-envelope-box">
                            <span className="t-xs muted">
                              {AUTH_ENVELOPE_TITLE}（{task.authorizationEnvelope.policyVersion}）
                            </span>
                            <span className="t-sm">{task.authorizationEnvelope.reason}</span>
                            <span className="t-xs muted">上限：{task.authorizationEnvelope.maxStep}</span>
                          </div>
                        ) : null}
                        {task.workspaceBranch ? (
                          <p className="t-xs muted mono">
                            隔离分支：{task.workspaceBranch}
                            {task.workspaceMode === "git_worktree" ? " (git worktree)" : ""}
                          </p>
                        ) : null}
                        {task.workspaceDir ? (
                          <p className="t-xs muted mono">工作目录：{task.workspaceDir}</p>
                        ) : null}
                        {task.reportBody ? <p className="message-body">{task.reportBody}</p> : null}
                        <Link
                          href={`/projects/${projectId}/tasks`}
                          className="t-xs"
                          onClick={() => dispatch({ type: "select-task", id: task.id })}
                        >
                          在差事列表查看
                        </Link>
                      </article>
                    ))}
                  </div>
                )}

                {workerEvents.length > 0 ? (
                  <>
                    <h2 className="t-md">近期行迹</h2>
                    <div className="grok-tool-stack">
                      {workerEvents.map((evt) => (
                        <details key={evt.id} className="grok-tool-card">
                          <summary className="grok-tool-summary">
                            <ChevronRight size={13} className="grok-chev" aria-hidden="true" />
                            <ToolStepIcon toolName={evt.toolName} />
                            <span className="t-sm">{evt.summary || evt.toolName || evt.itemKind}</span>
                            <span className="t-xs muted tabular grok-tool-time">
                              {formatStamp(evt.at)}
                            </span>
                          </summary>
                        </details>
                      ))}
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div className="grok-composer-wrap">
          {effectiveRole.kind === "lead" ? (
            <form
              className="grok-composer"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSendLead();
              }}
            >
              {sendError ? <p className="field-error">{sendError}</p> : null}
              <Textarea
                ref={leadInputRef}
                aria-label="对宗主发话"
                data-testid="lead-chat-input"
                className="grok-composer-input"
                rows={2}
                placeholder={
                  isHarnessReady ? LEAD_INPUT_PLACEHOLDER : `${DESKTOP_REQUIRED}：启动本机引擎后可实时对话`
                }
                value={draft}
                disabled={!isHarnessReady || sending}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleSendLead();
                  }
                }}
              />
              <div className="grok-composer-bar">
                {!isHarnessReady ? (
                  <span className="t-xs muted" data-testid="harness-desktop-note">
                    <strong>{DESKTOP_REQUIRED}</strong> · {HARNESS_DESKTOP_HINT}
                  </span>
                ) : (
                  <span className="t-xs muted">
                    Enter 发送 · Shift+Enter 换行 · 当前授权：{PERMISSION_MODE_LABEL[effectivePerm]}
                  </span>
                )}
                <Button
                  type="submit"
                  className="grok-send-pill"
                  data-testid="lead-chat-send"
                  disabled={!isHarnessReady || sending || draft.trim().length === 0}
                >
                  <Send size={13} aria-hidden="true" />
                  <span>{SEND_MESSAGE}</span>
                </Button>
              </div>
            </form>
          ) : effectiveRole.kind === "watchdog" ? (
            <form
              className="grok-composer"
              onSubmit={(event) => {
                event.preventDefault();
                handleSendWatchdog();
              }}
            >
              <Textarea
                aria-label="对护法说"
                className="grok-composer-input"
                rows={2}
                placeholder={
                  watchdogChatClosed ? "护法未就绪或已关闭，可在上方开启后对话" : "询问护法关于进度、异常或偏离的情况…"
                }
                value={watchdogDraft}
                disabled={watchdogChatClosed}
                onChange={(event) => setWatchdogDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    handleSendWatchdog();
                  }
                }}
              />
              <div className="grok-composer-bar">
                <span className="t-xs muted">护法只巡查汇报，不会替你审批或改写文件</span>
                <Button
                  type="submit"
                  className="grok-send-pill"
                  disabled={watchdogChatClosed || watchdogDraft.trim().length === 0}
                >
                  <Send size={13} aria-hidden="true" />
                  <span>{SEND_MESSAGE}</span>
                </Button>
              </div>
            </form>
          ) : activeWorker ? (
            <div className="grok-worker-footer">
              <span className="t-sm muted">{WORKER_DIRECT_HINT}</span>
              <Button
                type="button"
                className="grok-send-pill"
                data-testid="delegate-to-worker-btn"
                onClick={() => delegateViaLead(activeWorker)}
              >
                {DELEGATE_VIA_LEAD}（{displayAgentName(activeWorker.name)}）
              </Button>
            </div>
          ) : null}
        </div>
      </section>

      {!progressOpen ? (
        <aside
          className="grok-progress-rail"
          hidden={!wide}
          aria-label={PROGRESS_SIDEBAR_TITLE}
        >
          <button
            type="button"
            className="grok-progress-trigger"
            data-testid="toggle-progress-sidebar"
            aria-expanded="false"
            aria-label={`展开${PROGRESS_MINDMAP_TITLE}`}
            title={`点击展开${PROGRESS_MINDMAP_TITLE}`}
            onClick={() => setProgressOpen(true)}
          >
            <ChevronLeft size={14} aria-hidden="true" />
            <GitFork size={15} aria-hidden="true" />
            <span className="grok-progress-vertical">{PROGRESS_SIDEBAR_TITLE}</span>
            <span className="grok-count-pill tabular" title="已办结 / 总差事">
              {doneTaskCount}/{projectTasks.length}
            </span>
          </button>
        </aside>
      ) : (
        <aside
          className="grok-progress-sidebar"
          data-testid="progress-sidebar"
          hidden={!wide && mobilePane !== "progress"}
          aria-label={PROGRESS_MINDMAP_TITLE}
        >
          <header className="grok-progress-head">
            <div className="grok-progress-title">
              <GitFork size={15} aria-hidden="true" />
              <h2 className="t-md">{PROGRESS_MINDMAP_TITLE}</h2>
            </div>
            <div className="inline-actions">
              {wide ? (
                <button
                  type="button"
                  className="mm-icon-btn"
                  data-testid="progress-width-toggle"
                  aria-label={progressWide ? "恢复标准宽度" : "加宽思维导图"}
                  title={progressWide ? "恢复标准宽度" : "加宽思维导图"}
                  onClick={() => setProgressWide((prev) => !prev)}
                >
                  {progressWide ? (
                    <Minimize2 size={14} aria-hidden="true" />
                  ) : (
                    <Maximize2 size={14} aria-hidden="true" />
                  )}
                </button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                data-testid="toggle-progress-sidebar"
                aria-expanded="true"
                onClick={() => {
                  setProgressOpen(false);
                  if (!wide) setMobilePane("chat");
                }}
              >
                <ChevronRight size={14} aria-hidden="true" />
                <span>收起</span>
              </Button>
            </div>
          </header>

          <ProgressMindMap
            projectId={projectId}
            project={project}
            lead={lead}
            watchdog={watchdog}
            workers={workers}
            tasks={projectTasks}
            auths={projectAuths}
            alerts={projectAlerts}
            harnessEvents={projectHarnessEvents}
            onSelectRole={(role) => selectRole(role)}
            onSelectTask={(taskId) => dispatch({ type: "select-task", id: taskId })}
            onAcknowledgeAlert={(alertId) => dispatch({ type: "acknowledge-alert", id: alertId })}
          />
        </aside>
      )}
    </div>
  );
}

function InlineApprovalCard({
  auth,
  onResolve,
}: {
  auth: AuthRequest;
  onResolve: (
    decision: Exclude<AuthRequest["state"], "pending">,
    scope?: string,
    answer?: { selectedOptionId?: string; answerText?: string },
  ) => void;
}) {
  const [confirmHigh, setConfirmHigh] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [scopeText, setScopeText] = useState(auth.scope);

  return (
    <article
      className="grok-inline-approval"
      data-testid={`inline-approval-${auth.id}`}
      data-risk={auth.risk}
    >
      <div className="grok-approval-head">
        <span className="pending-tag" data-risk={auth.risk}>
          {RISK[auth.risk]}
        </span>
        <strong>{auth.title}</strong>
        <span className="t-xs muted tabular">{formatStamp(auth.createdAt)}</span>
      </div>
      <p className="t-sm muted">
        {auth.scope} · {auth.impact}
      </p>
      {auth.argsPreview ? (
        <pre className="auth-args">{JSON.stringify(auth.argsPreview, null, 2)}</pre>
      ) : null}
      {auth.structuredQuestion ? (
        <div className="structured-question">
          <p className="t-xs muted">{STRUCTURED_QUESTION_HINT}</p>
          <p className="t-sm">{auth.structuredQuestion.question}</p>
          <div className="inline-actions">
            {auth.structuredQuestion.options.map((opt) => (
              <Button
                key={opt.id}
                type="button"
                variant="outline"
                data-testid={`inline-question-option-${opt.id}`}
                onClick={() => onResolve("approved", undefined, { selectedOptionId: opt.id, answerText: opt.label })}
              >
                {opt.label}
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      {scopeOpen ? (
        <div className="inline-actions" style={{ marginTop: 6 }}>
          <Textarea
            aria-label="修改批阅范围"
            rows={2}
            value={scopeText}
            onChange={(event) => setScopeText(event.target.value)}
          />
          <Button
            type="button"
            onClick={() => {
              if (!scopeText.trim()) return;
              onResolve("scope_changed", scopeText.trim());
              setScopeOpen(false);
            }}
          >
            确定改范围
          </Button>
          <Button type="button" variant="outline" onClick={() => setScopeOpen(false)}>
            取消
          </Button>
        </div>
      ) : null}

      {confirmHigh ? (
        <div className="inline-actions" style={{ marginTop: 8 }}>
          <span className="t-xs warn-line">确认放行高危操作？</span>
          <Button type="button" onClick={() => onResolve("approved")}>
            确认准许
          </Button>
          <Button type="button" variant="outline" onClick={() => setConfirmHigh(false)}>
            再想想
          </Button>
        </div>
      ) : (
        <div className="inline-actions" style={{ marginTop: 8 }}>
          <Button
            type="button"
            onClick={() => {
              if (auth.risk === "high") setConfirmHigh(true);
              else onResolve("approved");
            }}
          >
            {auth.risk === "high" ? "准…" : "准"}
          </Button>
          <Button type="button" variant="outline" onClick={() => onResolve("rejected")}>
            驳回
          </Button>
          <Button type="button" variant="outline" onClick={() => setScopeOpen((prev) => !prev)}>
            {CHANGE_SCOPE}
          </Button>
        </div>
      )}
    </article>
  );
}

function MessageBubble({
  message,
  projectId,
}: {
  message: SessionMessage;
  projectId: string;
}) {
  const { dispatch } = useConsole();
  const taskLink = message.kind === "note" ? message.source?.taskId : undefined;
  const isUser = message.kind === "directive";

  return (
    <article
      id={message.id}
      className={`grok-bubble ${isUser ? "is-user" : "is-agent"}`}
    >
      <div className="grok-bubble-head">
        <RoleChip role={message.role} />
        <span className="t-xs muted">{displayAgentName(message.authorName)}</span>
        <time className="t-xs muted tabular" dateTime={message.at}>
          {formatStamp(message.at)}
        </time>
      </div>
      {message.kind === "report" ? (
        <div className="grok-report-body">
          <p className="conclusion">{message.conclusion}</p>
          <ul>
            {message.points.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
          <div className="inline-actions">
            <a className="t-xs" href={`#${message.id}`}>
              {message.source.label}
            </a>
            {message.needsAuthId ? (
              <Link
                href={`/projects/${projectId}/approvals?focus=${message.needsAuthId}`}
                className={buttonVariants({ variant: "outline" })}
              >
                去批阅页查看
              </Link>
            ) : null}
          </div>
        </div>
      ) : (
        <>
          <p className="message-body">{message.body}</p>
          {message.kind === "note" && message.source ? (
            <details className="source">
              <summary>出处</summary>
              <a href={`#${message.id}`}>{message.source.label}</a>
            </details>
          ) : null}
          {taskLink ? (
            <Link
              href={`/projects/${projectId}/tasks`}
              className="t-xs"
              onClick={() => dispatch({ type: "select-task", id: taskLink })}
            >
              打开差事详情
            </Link>
          ) : null}
        </>
      )}
    </article>
  );
}
