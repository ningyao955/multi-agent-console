"use client";

import Link from "next/link";
import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RoleChip } from "@/components/console/role-chip";
import { StatusChip } from "@/components/console/status-chip";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { showUnreadDot } from "@/lib/console-ready";
import { useConsole } from "@/lib/console-store";
import { PERMISSION_MODES, type PermissionMode, type SessionMessage } from "@/lib/domain";
import { formatStamp } from "@/lib/format";
import {
  CANCEL_TURN,
  CONTEXT,
  DESKTOP_REQUIRED,
  HARNESS_DESKTOP_HINT,
  LEAD_INPUT_PLACEHOLDER,
  PAUSE_TURN,
  PERMISSION_MODE_LABEL,
  PERMISSION_MODE_TITLE,
  RESUME_TURN,
  SEND_MESSAGE,
  displayAgentName,
} from "@/lib/ui-terms";
import { useMinWidth } from "@/lib/use-min-width";

type Pane = "threads" | "timeline" | "context";

export function SessionsView({ projectId }: { projectId: string }) {
  const { state, dispatch, hydrated, sendLeadMessage, pauseTurn, resumeTurn, cancelTurn } = useConsole();
  const wide = useMinWidth(1024);
  const [pane, setPane] = useState<Pane>("timeline");
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const project = state.projects.find((item) => item.id === projectId);
  const lead = state.agents.find((item) => item.id === project?.leadAgentId);
  const sessions = state.sessions.filter((item) => item.projectId === projectId);
  const session =
    sessions.find((item) => item.id === state.selectedSessionId) ?? sessions[0] ?? null;
  const threadMessages = state.messages.filter((item) => item.sessionId === session?.id);
  const message =
    threadMessages.find((item) => item.id === state.selectedMessageId) ?? null;

  const harnessStatus = state.harnessStatus ?? "offline";
  const isHarnessReady = harnessStatus === "connected";
  const sessionEvents = (state.harnessEvents ?? []).filter(
    (event) =>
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

  async function handleSend() {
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

  if (!hydrated) {
    return (
      <div className="page">
        <h1 className="page-title">议事</h1>
        <DataPlaceholder />
      </div>
    );
  }

  return (
    <div className="page">
      <h1 className="sr-only">议事</h1>
      <div className="session-switch" role="group" aria-label="议事栏">
        {(
          [
            ["threads", "议题"],
            ["timeline", "始末"],
            ["context", "案头"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className="filter-chip"
            aria-pressed={pane === id}
            onClick={() => setPane(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="session-grid">
        <aside className="rail thread-rail" hidden={!wide && pane !== "threads"} aria-label="议题">
          <p className="pane-title">议题 <span className="pane-sub">线程</span></p>
          <ul className="thread-list">
            {sessions.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="thread"
                  aria-current={item.id === session?.id ? "true" : undefined}
                  onClick={() => {
                    dispatch({ type: "select-session", id: item.id });
                    setPane("timeline");
                  }}
                >
                  <span className="thread-title">
                    {showUnreadDot(hydrated, item.unread) ? <span className="unread-dot" aria-label="未读" /> : null}
                    <span className="truncate-1">{item.title}</span>
                  </span>
                  <span className="t-sm muted truncate-1">{item.preview}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <section className="timeline" hidden={!wide && pane !== "timeline"} aria-label="始末">
          <p className="pane-title">始末 <span className="pane-sub">时间线</span></p>
          {session ? (
            <>
              <div className="timeline-head timeline-head-row">
                <span>{session.title}</span>
                <div className="timeline-head-controls">
                  <label className="t-xs muted" htmlFor="session-perm-select">
                    {PERMISSION_MODE_TITLE}
                  </label>
                  <select
                    id="session-perm-select"
                    data-testid="session-permission-select"
                    className="console-control"
                    value={effectivePerm}
                    onChange={(event) =>
                      dispatch({
                        type: "set-session-permission-mode",
                        sessionId: session.id,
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
                </div>
              </div>
              <div className="timeline-body">
                {threadMessages.map((item) => (
                  <MessageBlock
                    key={item.id}
                    message={item}
                    selected={item.id === message?.id}
                    projectId={projectId}
                    onSelect={() => {
                      dispatch({ type: "select-message", id: item.id });
                      if (!wide) setPane("context");
                    }}
                  />
                ))}
                {sessionEvents.map((evt) => (
                  <div key={evt.id} className="harness-step" data-kind={evt.type === "item.started" ? evt.itemKind : evt.type}>
                    <span className="t-xs muted tabular">{formatStamp(evt.at)}</span>
                    <span className="t-sm">{evt.type === "item.started" ? evt.summary : ""}</span>
                  </div>
                ))}
              </div>
              <form
                className="timeline-compose"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSend();
                }}
              >
                {!isHarnessReady ? (
                  <p className="t-xs muted" data-testid="harness-desktop-note">
                    <strong>{DESKTOP_REQUIRED}</strong> · {HARNESS_DESKTOP_HINT}
                  </p>
                ) : null}
                {sendError ? <p className="field-error">{sendError}</p> : null}
                <div className="timeline-compose-row">
                  <Input
                    aria-label="对宗主发话"
                    data-testid="lead-chat-input"
                    placeholder={isHarnessReady ? LEAD_INPUT_PLACEHOLDER : `${DESKTOP_REQUIRED}：启动本机引擎后可实时对话`}
                    value={draft}
                    disabled={!isHarnessReady || sending}
                    onChange={(event) => setDraft(event.target.value)}
                  />
                  <Button
                    type="submit"
                    data-testid="lead-chat-send"
                    disabled={!isHarnessReady || sending || draft.trim().length === 0}
                  >
                    {SEND_MESSAGE}
                  </Button>
                </div>
              </form>
            </>
          ) : (
            <div className="empty">
              <h2 className="t-xl">尚无议事</h2>
              <p className="t-md">差事开始后，议题会出现在左边。</p>
            </div>
          )}
        </section>
        <aside className="rail context-rail" hidden={!wide && pane !== "context"} aria-label="案头">
          <p className="pane-title">案头 <span className="pane-sub">上下文</span></p>
          <ContextPane projectId={projectId} />
        </aside>
      </div>
    </div>
  );
}

function MessageBlock({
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
  const className = [
    message.kind === "directive" ? "directive" : message.kind === "report" ? "report" : "message",
    message.fresh ? "is-new" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <article
      id={message.id}
      className={className}
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
      style={selected ? { background: "var(--hover-ink)", borderRadius: 8 } : undefined}
    >
      <button
        type="button"
        className="message-head"
        aria-pressed={selected}
        onClick={(event) => {
          event.stopPropagation();
          onSelect();
        }}
      >
        <RoleChip role={message.role} />
        <time className="t-sm muted tabular" dateTime={message.at}>
          {formatStamp(message.at)}
        </time>
      </button>
      {message.kind === "report" ? (
        <>
          <h3>结论</h3>
          <p className="conclusion">{message.conclusion}</p>
          <h3>要点</h3>
          <ul>
            {message.points.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
          <h3>出处</h3>
          <a href={`#${message.id}`}>{message.source.label}</a>
          {message.needsAuthId ? (
            <Link
              href={`/projects/${projectId}/approvals?focus=${message.needsAuthId}`}
              className={buttonVariants()}
              style={{ alignSelf: "flex-start", marginTop: 8 }}
            >
              去授权
            </Link>
          ) : null}
        </>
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
              onClick={() => dispatch({ type: "select-task", id: taskLink })}
            >
              打开任务详情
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
    return <p className="t-md muted">选一条消息，在这里看{CONTEXT}。</p>;
  }
  const session = state.sessions.find((item) => item.id === message.sessionId);
  const task = state.tasks.find((item) => item.id === session?.taskId);
  const related = state.auths.filter((item) => item.taskId === task?.id);
  const agent = state.agents.find((item) => item.id === task?.agentId);

  return (
    <div>
      <p className="t-sm muted" style={{ marginTop: 0 }}>
        上下文
      </p>
      <div className="context-block">
        <div className="t-sm muted">当前任务</div>
        <div className="t-md">
          {task ? (
            <>
              <div>{task.goal}</div>
              <div style={{ marginTop: 8 }}>
                <StatusChip status={task.status} />
              </div>
            </>
          ) : (
            "这条消息没有挂上任务"
          )}
        </div>
      </div>
      <div className="context-block">
        <div className="t-sm muted">相关授权</div>
        <div className="t-md">
          {related.length === 0 ? (
            "没有相关授权"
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
        <div className="t-sm muted">关键 Agent</div>
        <div className="t-md">
          <div>{displayAgentName(agent?.name ?? message.authorName)}</div>
          <div style={{ marginTop: 8 }}>
            <RoleChip role={message.role} />
          </div>
        </div>
      </div>
    </div>
  );
}
