"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Bot,
  ChevronRight,
  Crown,
  FileText,
  GitBranch,
  Globe,
  PanelRight,
  Send,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { RoleChip } from "@/components/console/role-chip";
import { StatusChip } from "@/components/console/status-chip";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { showUnreadDot } from "@/lib/console-ready";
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
  CONTEXT,
  DELEGATE_VIA_LEAD,
  DESKTOP_REQUIRED,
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
  RESUME_TURN,
  RISK,
  ROLES_SIDEBAR_TITLE,
  ROLE_GROUP_CORE,
  ROLE_GROUP_WORKERS,
  SCAN_ONCE,
  SEND_MESSAGE,
  STRUCTURED_QUESTION_HINT,
  TRACE,
  WATCHDOG,
  WATCHDOG_DUTY,
  WORKER,
  WORKER_DIRECT_HINT,
  WORKSPACE_DRAWER_LABEL,
  displayAgentName,
} from "@/lib/ui-terms";
import { useMinWidth } from "@/lib/use-min-width";

type RoleSelection = { kind: "lead" } | { kind: "watchdog" } | { kind: "worker"; agentId: string };
type MobilePane = "roles" | "chat";

async function loadWatchdogStatus(): Promise<ExternalWatchdogStatus | null> {
  const data = await fetchExternalWatchdogStatus();
  return data?.status ?? null;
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
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [watchdogDraft, setWatchdogDraft] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [externalWatchdog, setExternalWatchdog] = useState<ExternalWatchdogStatus | null>(null);
  const leadInputRef = useRef<HTMLTextAreaElement>(null);

  const project = state.projects.find((item) => item.id === projectId);
  const projectAgents = state.agents.filter((item) => item.projectId === projectId);
  const lead = projectAgents.find((item) => item.id === project?.leadAgentId);
  const watchdog = projectAgents.find((item) => item.id === project?.watchdog.agentId);
  const workers = (project?.workerAgentIds ?? [])
    .map((id) => projectAgents.find((agent) => agent.id === id))
    .filter((agent): agent is Agent => agent !== undefined);

  const sessions = state.sessions.filter((item) => item.projectId === projectId);
  const session =
    sessions.find((item) => item.id === state.selectedSessionId) ?? sessions[0] ?? null;
  const threadMessages = state.messages.filter((item) => item.sessionId === session?.id);
  const selectedMessage =
    threadMessages.find((item) => item.id === state.selectedMessageId) ?? null;

  const projectTasks = state.tasks.filter((item) => item.projectId === projectId);
  const pendingAuths = state.auths.filter(
    (item) => item.projectId === projectId && item.state === "pending",
  );
  const projectAlerts = state.alerts.filter((item) => item.projectId === projectId);
  const unreadAlerts = projectAlerts.filter((item) => !item.acknowledged);
  const projectTraces = state.traces.filter((item) => item.projectId === projectId);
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

  const activeWorker =
    selectedRole.kind === "worker"
      ? workers.find((worker) => worker.id === selectedRole.agentId) ?? null
      : null;
  const effectiveRole: RoleSelection =
    selectedRole.kind === "worker" && !activeWorker ? { kind: "lead" } : selectedRole;

  const sessionEvents = (state.harnessEvents ?? []).filter(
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

  const effectivePerm = session?.permissionMode ?? lead?.permissionMode ?? "ask";
  const watchdogOffline = Boolean(project?.watchdog.enabled && isBotOffline(watchdog));
  const watchdogUnreachable = Boolean(project?.watchdog.enabled && isConsoleUnreachable(watchdog));
  const watchdogChatClosed = !project?.watchdog.enabled || watchdogOffline || watchdogUnreachable;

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
    ? (state.harnessEvents ?? []).filter(
        (event): event is Extract<HarnessEvent, { type: "item.started" }> =>
          event.projectId === projectId &&
          event.agentId === activeWorker.id &&
          event.type === "item.started",
      )
    : [];

  return (
    <div className="grok-workspace">
      <h1 className="sr-only">议事 · 左职位右聊天</h1>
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
              <span className="grok-role-icon is-lead">
                <Crown size={15} aria-hidden="true" />
              </span>
              <span className="grok-role-meta">
                <span className="grok-role-title-row">
                  <strong className="truncate-1">{displayAgentName(lead?.name) || LEAD}</strong>
                  <span className="grok-role-tag">{LEAD}</span>
                </span>
                <span className="t-xs muted truncate-1">
                  {activeTurn ? "对话办理中…" : lead?.duty || LEAD_DUTY}
                </span>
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
              <span className="grok-role-icon is-watchdog">
                <Shield size={15} aria-hidden="true" />
              </span>
              <span className="grok-role-meta">
                <span className="grok-role-title-row">
                  <strong className="truncate-1">{displayAgentName(watchdog?.name) || WATCHDOG}</strong>
                  <span className="grok-role-tag">{WATCHDOG}</span>
                </span>
                <span className="t-xs muted truncate-1">
                  {project?.watchdog.enabled ? WATCHDOG_DUTY : "巡查已关闭"}
                </span>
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
              workers.map((worker) => {
                const count = projectTasks.filter((t) => t.agentId === worker.id).length;
                const activeCount = projectTasks.filter(
                  (t) => t.agentId === worker.id && (t.status === "active" || t.status === "pending_auth"),
                ).length;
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
                    <span className="grok-role-icon">
                      <Bot size={15} aria-hidden="true" />
                    </span>
                    <span className="grok-role-meta">
                      <span className="grok-role-title-row">
                        <strong className="truncate-1">{displayAgentName(worker.name)}</strong>
                        {worker.role ? <span className="grok-role-tag">{worker.role}</span> : null}
                      </span>
                      <span className="t-xs muted truncate-1">
                        {worker.duty || modelLabel(worker.model)}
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

      <section className="grok-chat-stage" data-testid="chat-stage" aria-label="聊天">
        <header className="grok-chat-head">
          <div className="grok-chat-head-id">
            {effectiveRole.kind === "lead" ? (
              <>
                <span className="grok-role-icon is-lead">
                  <Crown size={15} aria-hidden="true" />
                </span>
                <div>
                  <div className="grok-head-title-row">
                    <strong>{displayAgentName(lead?.name) || LEAD}</strong>
                    <span className="grok-role-tag">{LEAD}</span>
                    {session ? <span className="t-xs muted truncate-1">· {session.title}</span> : null}
                  </div>
                  <p className="t-xs muted truncate-1">{modelLabel(lead?.model)}</p>
                </div>
              </>
            ) : effectiveRole.kind === "watchdog" ? (
              <>
                <span className="grok-role-icon is-watchdog">
                  <Shield size={15} aria-hidden="true" />
                </span>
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
                <span className="grok-role-icon">
                  <Bot size={15} aria-hidden="true" />
                </span>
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
                    dispatch({
                      type: "set-session-permission-mode",
                      sessionId: session.id,
                      permissionMode: event.target.value as PermissionMode,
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
                className="console-control"
                value={activeWorker.permissionMode ?? "ask"}
                onChange={(event) =>
                  dispatch({
                    type: "set-agent-permission-mode",
                    agentId: activeWorker.id,
                    permissionMode: event.target.value as PermissionMode,
                  })
                }
              >
                {PERMISSION_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {PERMISSION_MODE_LABEL[mode]}
                  </option>
                ))}
              </select>
            ) : null}

            <Button
              type="button"
              variant="outline"
              data-testid="toggle-workspace-drawer"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((open) => !open)}
            >
              <PanelRight size={14} aria-hidden="true" />
              <span>{WORKSPACE_DRAWER_LABEL}</span>
            </Button>
          </div>
        </header>

        {effectiveRole.kind === "lead" && sessions.length > 1 ? (
          <div className="grok-thread-strip" aria-label="切换议题">
            {sessions.map((item) => (
              <button
                key={item.id}
                type="button"
                className="filter-chip"
                aria-pressed={item.id === session?.id}
                onClick={() => dispatch({ type: "select-session", id: item.id })}
              >
                {showUnreadDot(hydrated, item.unread) ? (
                  <span className="unread-dot" aria-label="未读" />
                ) : null}
                <span className="truncate-1">{item.title}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="grok-chat-feed">
          <div className="grok-chat-feed-inner">
            {effectiveRole.kind === "lead" ? (
              <>
                {session ? (
                  <>
                    {threadMessages.length === 0 ? (
                      <div className="grok-welcome">
                        <h2 className="t-xl">向{displayAgentName(lead?.name) || LEAD}下达所求</h2>
                        <p className="t-sm muted">
                          宗主负责拆解任务、调度子弟与工具执行；写文件或执行命令会在此直接弹出批阅卡。
                        </p>
                      </div>
                    ) : (
                      threadMessages.map((item) => (
                        <MessageBubble
                          key={item.id}
                          message={item}
                          selected={item.id === selectedMessage?.id}
                          projectId={projectId}
                          onSelect={() => {
                            dispatch({ type: "select-message", id: item.id });
                            setDrawerOpen(true);
                          }}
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

                    {pendingAuths.length > 0 ? (
                      <div className="grok-inline-approvals" data-testid="inline-approvals-stack">
                        <p className="t-xs muted">{INLINE_APPROVALS_TITLE}（{pendingAuths.length}）</p>
                        {pendingAuths.map((auth) => (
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

      {drawerOpen ? (
        <aside className="grok-drawer" data-testid="workspace-drawer" aria-label={WORKSPACE_DRAWER_LABEL}>
          <div className="grok-drawer-head">
            <h2 className="t-md">{WORKSPACE_DRAWER_LABEL}</h2>
            <Button type="button" variant="outline" onClick={() => setDrawerOpen(false)}>
              关闭
            </Button>
          </div>
          <div className="grok-drawer-body">
            <ContextPane projectId={projectId} />
            <div className="context-block">
              <div className="t-sm muted">{TRACE}</div>
              {projectTraces.length === 0 ? (
                <p className="t-xs muted">暂无行迹记录</p>
              ) : (
                <ul className="trace-list">
                  {[...projectTraces].slice(-6).reverse().map((trace) => (
                    <li key={trace.id}>
                      <span className="t-xs muted tabular">{formatStamp(trace.at)}</span>{" "}
                      <span className="t-xs">{trace.summary}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </aside>
      ) : null}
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
  selected,
  projectId,
  onSelect,
}: {
  message: SessionMessage;
  selected: boolean;
  projectId: string;
  onSelect: () => void;
}) {
  const { dispatch } = useConsole();
  const taskLink = message.kind === "note" ? message.source?.taskId : undefined;
  const isUser = message.kind === "directive";

  return (
    <article
      id={message.id}
      className={`grok-bubble ${isUser ? "is-user" : "is-agent"}${selected ? " is-selected" : ""}`}
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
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
              onClick={(event) => {
                event.stopPropagation();
                dispatch({ type: "select-task", id: taskLink });
              }}
            >
              打开差事详情
            </Link>
          ) : null}
        </>
      )}
    </article>
  );
}

function ContextPane({ projectId }: { projectId: string }) {
  const { state } = useConsole();
  const message = state.messages.find((item) => item.id === state.selectedMessageId);
  if (!message) {
    return <p className="t-sm muted">点击聊天中的一条消息，在此查看{CONTEXT}。</p>;
  }
  const session = state.sessions.find((item) => item.id === message.sessionId);
  const task = state.tasks.find((item) => item.id === session?.taskId);
  const related = state.auths.filter((item) => item.taskId === task?.id);
  const agent = state.agents.find((item) => item.id === task?.agentId);

  return (
    <div>
      <div className="context-block">
        <div className="t-xs muted">当前差事</div>
        <div className="t-sm">
          {task ? (
            <>
              <div>{task.goal}</div>
              <div style={{ marginTop: 6 }}>
                <StatusChip status={task.status} />
              </div>
              {task.workspaceDir ? (
                <div className="t-xs muted mono" style={{ marginTop: 6 }}>
                  {task.workspaceDir}
                </div>
              ) : null}
            </>
          ) : (
            "这条消息尚未关联差事"
          )}
        </div>
      </div>
      <div className="context-block">
        <div className="t-xs muted">相关批阅</div>
        <div className="t-sm">
          {related.length === 0 ? (
            "无待批阅请求"
          ) : (
            <div className="context-links">
              {related.map((item) => (
                <Link key={item.id} href={`/projects/${projectId}/approvals?focus=${item.id}`}>
                  {item.title}
                </Link>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="context-block">
        <div className="t-xs muted">承办门人</div>
        <div className="t-sm">
          <div>{displayAgentName(agent?.name ?? message.authorName)}</div>
          <div style={{ marginTop: 6 }}>
            <RoleChip role={message.role} />
          </div>
        </div>
      </div>
    </div>
  );
}
