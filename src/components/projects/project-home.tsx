"use client";

import Link from "next/link";
import { useState } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/console/empty-state";
import { useRouter } from "next/navigation";
import { useConsole } from "@/lib/console-store";
import { PERMISSION_MODES, type Agent, type PermissionMode } from "@/lib/domain";
import {
  botStatusLine,
  chatSpeakerLabel,
  isBotOffline,
  isConsoleUnreachable,
  joinSentences,
  MONITOR_COPY,
  MONITOR_ORDER,
  modelLabel,
  monitorEnabled,
  serializeProjectData,
  workerInvariant,
  type Escalation,
  type MonitorType,
} from "@/lib/domain/project";
import { agentKeyLine } from "@/lib/key-status-copy";
import { useKeySource } from "@/components/settings/key-failure-note";
import { planDropAgent, planRecheckAgent, planRecover } from "@/lib/provider-plans";
import { AgentModelStatus, ModelSwitch, recheckLabel } from "@/components/projects/agent-model-status";
import {
  CONFIRM_DELETE_PROJECT,
  DELETE_PROJECT,
  DELETE_PROJECT_HINT,
  DRILL_CI,
  DRILL_RECHECK,
  DRILL_USAGE,
  FULL_ACCESS_BANNER_TEXT,
  FULL_ACCESS_CONFIRM_BTN,
  FULL_ACCESS_CONFIRM_DESC,
  FULL_ACCESS_EXIT_BTN,
  LEAD,
  NOTIFY_BOTH,
  NOTIFY_LEAD_ONLY,
  NOTIFY_USER_ONLY,
  PATROL_EVENT,
  PERMISSION_MODE_HINT,
  PERMISSION_MODE_LABEL,
  PERMISSION_MODE_TITLE,
  SCAN_ONCE,
  THINK_AGAIN,
  WATCHDOG,
  WORKER,
  displayAgentName,
} from "@/lib/ui-terms";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { checkModel, getProviderAdapter, projectDataLeaksSecret, takeCheckUsage } from "@/lib/providers";
import { buildWatchdogRequest } from "@/lib/providers/prompts";
import { formatStamp } from "@/lib/format";

const DRILLS: { type: MonitorType; label: string; testid: string }[] = [
  { type: "progress", label: "演练：逾期未报", testid: "drill-progress" },
  { type: "drift", label: "演练：偏离所求", testid: "drill-drift" },
  { type: "auth_pending", label: "演练：批阅逾时", testid: "drill-auth" },
  { type: "outbound", label: "演练：外发文书", testid: "drill-outbound" },
  { type: "error", label: "演练：运行出错", testid: "drill-error" },
];

export function ProjectHome({ projectId }: { projectId: string }) {
  const router = useRouter();
  const { state, dispatch, hydrated } = useConsole();
  const [chatOpen, setChatOpen] = useState(false);
  const [chatText, setChatText] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const project = state.projects.find((item) => item.id === projectId);
  if (!hydrated) {
    return (
      <div className="page">
        <header className="project-head">
          <h1 className="page-title">
            <span className="page-title-slot" aria-hidden="true" />
          </h1>
        </header>
        <DataPlaceholder />
      </div>
    );
  }

  if (!project) {
    return (
      <EmptyState
        title="没有这个项目"
        body="从项目列表重新进入。"
        action={{ label: "回项目列表", onClick: () => router.push("/projects") }}
      />
    );
  }

  const bots = state.agents.filter((agent) => agent.projectId === project.id);
  const lead = bots.find((agent) => agent.id === project.leadAgentId);
  const watchdog = bots.find((agent) => agent.id === project.watchdog.agentId);
  const workers = project.workerAgentIds
    .map((id) => bots.find((agent) => agent.id === id))
    .filter((agent) => agent !== undefined);
  const invariant = workerInvariant(project, state.agents);
  const alerts = state.alerts.filter((alert) => alert.projectId === project.id);
  const traces = state.traces.filter((trace) => trace.projectId === project.id);
  const watchdogDispatches = traces.filter(
    (trace) => trace.kind === "dispatch" && trace.actorId === project.watchdog.agentId,
  );
  const messages = state.watchdogMessages.filter((message) => message.projectId === project.id);
  const snapshot = serializeProjectData(project, state.agents);
  const leaked = projectDataLeaksSecret(snapshot);
  const enabledCount = project.monitors.filter((monitor) => monitor.enabled).length;
  const watchdogOffline = Boolean(project.watchdog.enabled && isBotOffline(watchdog));
  const watchdogUnreachable = Boolean(project.watchdog.enabled && isConsoleUnreachable(watchdog));
  const chatClosed = watchdogOffline || watchdogUnreachable;
  const notice = state.notice?.projectId === project.id ? state.notice.text : null;

  const currentProject = project;
  function recheckCard(agent: NonNullable<typeof lead>) {
    if (agent.model?.channel === "api_key") {
      return (async () => {
        const binding = await checkModel(
          {
            provider: agent.model!.provider,
            modelId: agent.model!.modelId,
            channel: "api_key",
            credentialRef: agent.model!.credentialRef,
          },
          new Date().toISOString(),
        );
        dispatch({
          type: "recover-agent",
          agentId: agent.id,
          availability: binding.availability,
          checkedAt: binding.checkedAt,
          checkError: binding.checkError ?? null,
        });
        dispatch({
          type: "record-check",
          projectId: currentProject.id,
          agentId: agent.id,
          latencyMs: binding.checkLatencyMs ?? 0,
          usage: takeCheckUsage(binding.credentialRef, binding.modelId),
        });
      })();
    }
    const plan = planRecheckAgent(agent, new Date().toISOString());
    if (!plan) return;
    dispatch({ type: "recover-agent", agentId: agent.id, ...plan });
  }

  function repairDrill(agent: NonNullable<typeof lead>) {
    const plan = planRecover(agent, new Date().toISOString());
    if (!plan) return;
    dispatch({ type: "recover-agent", agentId: agent.id, ...plan });
  }

  function sendChat() {
    const text = chatText.trim();
    if (!text || !project?.watchdog.enabled || chatClosed || !watchdog?.model) return;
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
    setChatText("");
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

  return (
    <div className="page">
      <header className="project-head project-head-row">
        <div>
          <h1 className="page-title">{project.name}</h1>
          <p className="t-md">{project.goal}</p>
          <p className="t-sm muted card-meta">
            <span>{LEAD} {displayAgentName(lead?.name) || "未指定"}</span>
            <span>{WORKER} {workers.length} 人</span>
            <span>{WATCHDOG} {project.watchdog.enabled ? "开" : "关"}</span>
          </p>
        </div>
        <div className="project-head-actions">
          {confirmDelete ? (
            <div className="project-head-confirm" role="alert">
              <span className="t-xs muted">{DELETE_PROJECT_HINT}</span>
              <div className="inline-actions">
                <Button
                  type="button"
                  variant="destructive-solid"
                  size="sm"
                  data-testid="project-home-confirm-delete"
                  onClick={() => {
                    dispatch({ type: "delete-project", projectId: project.id });
                    router.push("/projects");
                  }}
                >
                  {CONFIRM_DELETE_PROJECT}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setConfirmDelete(false)}
                >
                  {THINK_AGAIN}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="project-home-delete"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>{DELETE_PROJECT}</span>
            </Button>
          )}
        </div>
      </header>
      <p className={invariant.ok ? "t-sm muted" : "field-error"}>{invariant.detail}</p>
      {notice ? (
        <p className="t-sm" role="status">
          {notice}
        </p>
      ) : null}

      <div className={chatOpen ? "task-layout" : undefined}>
        <div className="project-column">
          {alerts.length > 0 ? (
            <section className="project-section" aria-labelledby="alert-title">
              <h2 id="alert-title" className="t-md">警讯</h2>
              <ul className="alert-list">
                {alerts.map((alert) => {
                  const auth = state.auths.find((item) => item.id === alert.subjectId);
                  return (
                    <li key={alert.id} className="alert-row" data-ack={alert.acknowledged ? "true" : "false"}>
                      <span className="t-sm muted tabular">{formatStamp(alert.createdAt)}</span>
                      <span>
                        {MONITOR_COPY[alert.ruleType].label}：{alert.message}
                      </span>
                      {auth ? (
                        <span className="t-sm">
                          批阅状态：{auth.state === "pending" ? "待批" : auth.state}（护法没有准或驳回）
                        </span>
                      ) : null}
                      {alert.acknowledged ? (
                        <span className="t-sm muted">已确认</span>
                      ) : (
                        <Button type="button" variant="outline" onClick={() => dispatch({ type: "acknowledge-alert", id: alert.id })}>
                          确认
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}
          <section className="project-section" aria-labelledby="team-title">
            <h2 id="team-title" className="t-md">
              门人
            </h2>
            <div className="card-grid">
              {lead ? <BotCard agent={lead} onRecover={() => recheckCard(lead)} /> : null}
              {workers.map((worker) => (
                <BotCard key={worker.id} agent={worker} reportsTo={lead?.name} onRecover={() => recheckCard(worker)} />
              ))}
              {watchdog ? <BotCard agent={watchdog} onRecover={() => recheckCard(watchdog)} /> : null}
            </div>
          </section>

          <section className="project-section" aria-labelledby="watchdog-title">
            <h2 id="watchdog-title" className="t-md">
              护法 <span className="t-xs muted">Watchdog</span>
            </h2>
            <article className="team-card" data-lead="false">
              {project.watchdog.enabled ? (
                <>
                  <strong>{watchdogOffline ? "护法不可用" : "护法已开"}</strong>
                  <p className="t-sm muted">
                    {watchdog
                      ? joinSentences(
                          `${modelLabel(watchdog.model)} · ${botStatusLine(watchdog, { forWatchdog: true })}`,
                          "只看进度、异常和偏离，不派差、不执行。",
                        )
                      : "未绑定。只看进度、异常和偏离，不派差、不执行。"}
                  </p>
                  {watchdogOffline ? (
                    <p className="warn-line">告警只记在告警列表里，不会写进对话。</p>
                  ) : null}
                  {watchdogUnreachable ? (
                    <p className="warn-line">服务端不可达，暂时不能对话。</p>
                  ) : null}
                  <Button type="button" disabled={chatClosed} onClick={() => setChatOpen(true)}>
                    与护法对话
                  </Button>
                  {watchdogOffline ? (
                    <p className="t-sm muted">护法不可用，暂时不能对话。</p>
                  ) : null}
                </>
              ) : (
                <>
                  <strong>护法已关</strong>
                  <p className="warn-line">关闭后无人盯进度与异常，不产生{PATROL_EVENT}。</p>
                  <Button type="button" disabled>
                    与护法对话
                  </Button>
                </>
              )}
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
                {project.watchdog.enabled ? "关闭护法" : "重新开启护法"}
              </Button>
            </article>
          </section>

          <section className="project-section" aria-labelledby="monitor-title">
            <h2 id="monitor-title" className="t-md">
              巡查 <span className="t-xs muted">监测组</span>
            </h2>
            <p className="t-sm muted">
              已启用 {enabledCount} 项。巡查只记录事件；护法关闭时全部停用，不能单独开启。
            </p>
            <div className={project.watchdog.enabled ? undefined : "is-suspended"}>
              {MONITOR_ORDER.map((type) => {
                const monitor = project.monitors.find((item) => item.type === type);
                if (!monitor) return null;
                const needsSource =
                  (type === "ci" && !monitor.threshold.repo) ||
                  (type === "cost" && !(monitor.threshold.budget && monitor.threshold.budget > 0));
                return (
                  <label key={type} className="switch-row">
                    <input
                      type="checkbox"
                      checked={monitor.enabled}
                      disabled={!project.watchdog.enabled || (needsSource && !monitor.enabled)}
                      onChange={(event) =>
                        dispatch({
                          type: "set-monitor-enabled",
                          projectId: project.id,
                          monitorType: type,
                          enabled: event.target.checked,
                        })
                      }
                    />
                    <span>
                      {MONITOR_COPY[type].label}
                      <span className="t-sm muted">
                        {" "}
                        · {MONITOR_COPY[type].trigger}
                        {monitor.enabled ? "" : " · 停用"}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
            <details className="advanced">
              <summary>更多设置</summary>
              <ThresholdFields projectId={project.id} />
            </details>
            <div className="inline-actions">
              <Button type="button" variant="outline" data-testid="scan-monitors" onClick={() => dispatch({ type: "scan-monitors", projectId })}>
                {SCAN_ONCE}
              </Button>
            </div>
            <p className="t-sm muted">{monitorEnabled(project, "error") ? "" : "运行出错当前未启用。"}</p>
          </section>

          <section className="project-section" aria-labelledby="trace-title">
            <h2 id="trace-title" className="t-md">
              行迹 <span className="t-xs muted">Trace</span>
            </h2>
            <p className="t-sm">
              护法派差记录：{watchdogDispatches.length === 0 ? "无" : `${watchdogDispatches.length} 条`}
            </p>
            {traces.length === 0 ? (
              <p className="t-md muted">还没有记录。</p>
            ) : (
              <ul className="trace-list">
                {[...traces].reverse().map((trace) => (
                  <li key={trace.id}>
                    <span className="t-sm muted tabular">{formatStamp(trace.at)}</span> {trace.summary}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {leaked ? <p className="field-error">宗卷里出现了明文 key。</p> : null}
          <section className="project-section">
            <details>
              <summary>宗卷（项目数据）只存 credentialRef</summary>
              <pre className="data-block">{JSON.stringify(snapshot, null, 2)}</pre>
            </details>
          </section>
          <section className="project-section">
            <details>
              <summary>演练（仅供测试）</summary>
              <div className="inline-actions">
                {DRILLS.map((drill) => (
                  <Button
                    key={drill.type}
                    type="button"
                    variant="outline"
                    data-testid={drill.testid}
                    onClick={() => dispatch({ type: "construct-monitor", projectId, monitorType: drill.type })}
                  >
                    {drill.label}
                  </Button>
                ))}
                <Button type="button" variant="outline" data-testid="drill-ci" onClick={() => dispatch({ type: "simulate-ci", projectId })}>
                  {DRILL_CI}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  data-testid="drill-usage"
                  onClick={() => {
                    const cost = project.monitors.find((item) => item.type === "cost");
                    dispatch({
                      type: "add-usage",
                      projectId,
                      amount: Math.round((cost?.threshold.budget ?? 100) * 0.9),
                    });
                  }}
                >
                  {DRILL_USAGE}
                </Button>
                {[lead, ...workers, watchdog].filter((agent) => agent?.model?.channel !== "api_key").map((agent) =>
                  agent ? (
                    <Button
                      key={`recheck-${agent.id}`}
                      type="button"
                      variant="outline"
                      data-testid={`drill-recheck-${agent.id}`}
                      onClick={() => repairDrill(agent)}
                    >
                      {DRILL_RECHECK}：{displayAgentName(agent.name)}
                    </Button>
                  ) : null,
                )}
                {[lead, ...workers, watchdog].filter((agent) => agent != null).map((agent) => (
                  <Button
                    key={agent.id}
                    type="button"
                    variant="outline"
                    data-testid={`drill-drop-${agent.id}`}
                    onClick={() => {
                      const plan = planDropAgent(agent, state.agents, new Date().toISOString());
                      if (!plan) return;
                      dispatch({ type: "apply-availability", ...plan });
                    }}
                  >
                    演练：{displayAgentName(agent.name)}依赖掉线
                  </Button>
                ))}
              </div>
            </details>
          </section>
        </div>

        {chatOpen ? (
          <aside className="drawer" aria-label="与护法对话">
            <div className="drawer-head">
              <h2 className="t-lg">护法</h2>
              <Button type="button" variant="outline" onClick={() => setChatOpen(false)}>
                关闭
              </Button>
            </div>
            <div className="drawer-body chat-log">
              {messages.length === 0 ? (
                <p className="t-md muted">还没有对话。你可以提一个需求，护法会转给宗主，自己不执行。</p>
              ) : (
                messages.map((message) => (
                  <p key={message.id} className="chat-line">
                    <span className="t-sm muted">{chatSpeakerLabel(message.from)}</span>
                    <span className="t-md">{message.body}</span>
                  </p>
                ))
              )}
            </div>
            <form
              className="drawer-foot"
              onSubmit={(event) => {
                event.preventDefault();
                sendChat();
              }}
            >
              <label className="sr-only" htmlFor="wd-input">
                对护法说
              </label>
              <Input
                id="wd-input"
                name="watchdog"
                value={chatText}
                disabled={!project.watchdog.enabled || chatClosed}
                onChange={(event) => setChatText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    sendChat();
                  }
                }}
              />
              <Button type="submit" disabled={!project.watchdog.enabled || chatClosed}>
                发送
              </Button>
            </form>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

function BotCard({
  agent,
  reportsTo,
  onRecover,
}: {
  agent: Agent;
  reportsTo?: string;
  onRecover: () => void;
}) {
  const { dispatch } = useConsole();
  const model = agent.model;
  const role = agent.projectRole;
  const [pending, setPending] = useState(false);
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);
  const source = useKeySource(model?.provider ?? "");
  const keyLine = agentKeyLine(model, source);
  const permMode = agent.permissionMode ?? "ask";
  return (
    <article className="team-card" data-role={role ?? "worker"}>
      <header className="card-head">
        <strong>{displayAgentName(agent.name)}</strong>
        <span className={`identity-seal role-${role ?? "worker"}`} title={role === "lead" ? "项目负责人" : role === "worker" ? "子 agent" : "Watchdog"}>
          {role === "lead" ? LEAD : role === "watchdog" ? WATCHDOG : WORKER}
        </span>
      </header>
      {agent.duty ? <span className="t-sm muted">职司：{agent.duty}</span> : null}
      <span className="mono">{model ? `${model.provider} / ${model.modelId}` : "未绑定"}</span>
      <span className="t-sm muted">
        {model?.channel === "cli" ? "已废弃 CLI（请换用 API Key）" : "API Key"}
      </span>
      <span className={agent.runtime === "blocked" ? "field-error" : "t-sm"}>
        {keyLine?.line ?? botStatusLine(agent, { forWatchdog: role === "watchdog" })}
        {keyLine?.showLink ? (
          <>
            {" "}
            <Link href={`/settings/connections#key-${keyLine.provider}`} data-testid="key-goto-connections">去通联</Link>
          </>
        ) : null}
      </span>
      <AgentModelStatus agent={agent} />
      {role === "worker" && agent.canTalkToUser === false ? (
        <span className="t-sm muted">向{displayAgentName(reportsTo) || LEAD}禀报，不直接对你发言</span>
      ) : null}
      {role !== "watchdog" ? (
        <div className="field">
          <label className="t-sm muted" htmlFor={`perm-${agent.id}`}>
            {PERMISSION_MODE_TITLE}
          </label>
          <select
            id={`perm-${agent.id}`}
            data-testid={`agent-permission-${agent.id}`}
            className="console-control"
            value={permMode}
            title={PERMISSION_MODE_HINT[permMode]}
            onChange={(event) => {
              const nextMode = event.target.value as PermissionMode;
              if (nextMode === "full_access" && permMode !== "full_access") {
                setConfirmFullAccess(true);
                return;
              }
              setConfirmFullAccess(false);
              dispatch({
                type: "set-agent-permission-mode",
                agentId: agent.id,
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
          {confirmFullAccess ? (
            <div
              className="full-access-confirm is-compact"
              role="alertdialog"
              data-testid={`confirm-full-access-card-${agent.id}`}
            >
              <p className="t-xs">{FULL_ACCESS_CONFIRM_DESC}</p>
              <div className="inline-actions">
                <Button
                  type="button"
                  variant="destructive"
                  data-testid={`confirm-full-access-${agent.id}`}
                  onClick={() => {
                    dispatch({
                      type: "set-agent-permission-mode",
                      agentId: agent.id,
                      permissionMode: "full_access",
                    });
                    setConfirmFullAccess(false);
                  }}
                >
                  {FULL_ACCESS_CONFIRM_BTN}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  data-testid={`cancel-full-access-${agent.id}`}
                  onClick={() => setConfirmFullAccess(false)}
                >
                  取消
                </Button>
              </div>
            </div>
          ) : null}
          {permMode === "full_access" ? (
            <div
              className="full-access-banner is-compact"
              role="status"
              data-testid={`full-access-banner-${agent.id}`}
            >
              <span className="t-xs">
                <AlertTriangle size={13} aria-hidden="true" /> {FULL_ACCESS_BANNER_TEXT}
              </span>
              <Button
                type="button"
                variant="outline"
                data-testid={`exit-full-access-${agent.id}`}
                onClick={() =>
                  dispatch({
                    type: "set-agent-permission-mode",
                    agentId: agent.id,
                    permissionMode: "ask",
                  })
                }
              >
                {FULL_ACCESS_EXIT_BTN}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="card-actions">
        <ModelSwitch agent={agent} />
        <Button
          type="button"
          variant="outline"
          className="recheck"
          data-testid="recheck-model"
          disabled={pending}
          onClick={() => {
            setPending(true);
            Promise.resolve(onRecover()).finally(() => setPending(false));
          }}
        >
          {recheckLabel(pending)}
        </Button>
      </div>
    </article>
  );
}

function ThresholdFields({ projectId }: { projectId: string }) {
  const { state, dispatch } = useConsole();
  const project = state.projects.find((item) => item.id === projectId);
  if (!project) return null;
  const progress = project.monitors.find((item) => item.type === "progress");
  const pending = project.monitors.find((item) => item.type === "auth_pending");
  const ci = project.monitors.find((item) => item.type === "ci");
  const cost = project.monitors.find((item) => item.type === "cost");
  const suspended = !project.watchdog.enabled;

  return (
    <div className={suspended ? "is-suspended" : undefined}>
      <div className="field">
        <label htmlFor="set-progress">进度超时（小时）</label>
        <Input
          id="set-progress"
          inputMode="numeric"
          defaultValue={String(progress?.threshold.hours ?? 2)}
          disabled={suspended}
          onBlur={(event) => {
            if (!progress) return;
            const hours = Number(event.target.value);
            dispatch({
              type: "patch-monitor",
              projectId,
              monitorType: "progress",
              threshold: { ...progress.threshold, hours: hours > 0 ? hours : 2 },
              source: progress.source,
            });
          }}
        />
      </div>
      <div className="field">
        <label htmlFor="set-auth">待批超时（小时）</label>
        <Input
          id="set-auth"
          inputMode="numeric"
          defaultValue={String(pending?.threshold.hours ?? 1)}
          disabled={suspended}
          onBlur={(event) => {
            if (!pending) return;
            const hours = Number(event.target.value);
            dispatch({
              type: "patch-monitor",
              projectId,
              monitorType: "auth_pending",
              threshold: { ...pending.threshold, hours: hours > 0 ? hours : 1 },
              source: pending.source,
            });
          }}
        />
      </div>
      <div className="field">
        <label htmlFor="set-repo">CI 仓库</label>
        <Input
          id="set-repo"
          defaultValue={ci?.threshold.repo ?? ""}
          disabled={suspended}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onBlur={(event) => {
            if (!ci) return;
            const repo = event.target.value.trim();
            dispatch({
              type: "patch-monitor",
              projectId,
              monitorType: "ci",
              threshold: { ...ci.threshold, repo },
              source: repo ? `仓库：${repo}` : "",
            });
          }}
        />
      </div>
      <div className="field">
        <label htmlFor="set-budget">预算（token）</label>
        <Input
          id="set-budget"
          inputMode="numeric"
          defaultValue={cost?.threshold.budget ? String(cost.threshold.budget) : ""}
          disabled={suspended}
          onBlur={(event) => {
            if (!cost) return;
            const budget = Number(event.target.value);
            dispatch({
              type: "patch-monitor",
              projectId,
              monitorType: "cost",
              threshold: {
                ...cost.threshold,
                budget: budget > 0 ? budget : undefined,
                budgetRatio: 0.8,
              },
            source: budget > 0 ? `预算：${budget} token` : "",
          });
        }}
      />
      </div>
      {(state.usageUnknownCalls?.[projectId] ?? 0) > 0 ? (
        <p className="t-sm">{state.usageUnknownCalls?.[projectId]} 次调用用量未知，实际用量可能更高。</p>
      ) : null}
      <div className="field">
        <label htmlFor="set-interval">检查频率</label>
        <Input
          id="set-interval"
          defaultValue={project.watchdog.checkInterval}
          disabled={suspended}
          onBlur={(event) =>
            dispatch({
              type: "patch-watchdog",
              projectId,
              checkInterval: event.target.value,
            })
          }
        />
      </div>
      <div className="field">
        <label htmlFor="set-escalation">提醒给谁</label>
        <select
          id="set-escalation"
          className="console-control"
          value={project.watchdog.escalation}
          disabled={suspended}
          onChange={(event) =>
            dispatch({
              type: "patch-watchdog",
              projectId,
              escalation: event.target.value as Escalation,
            })
          }
        >
          <option value="both">{NOTIFY_BOTH}</option>
          <option value="notify_user">{NOTIFY_USER_ONLY}</option>
          <option value="notify_lead">{NOTIFY_LEAD_ONLY}</option>
        </select>
      </div>
    </div>
  );
}
