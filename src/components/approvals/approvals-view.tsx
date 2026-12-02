"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState } from "@/components/console/empty-state";
import { ResultChip } from "@/components/console/status-chip";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { useConsole } from "@/lib/console-store";
import type { AuthRequest, Risk } from "@/lib/domain";
import { formatStamp } from "@/lib/format";
import { CHANGE_SCOPE, RISK, STRUCTURED_QUESTION_HINT, THINK_AGAIN } from "@/lib/ui-terms";

const RISK_LABEL: Record<Risk, string> = RISK;

const RISK_RANK: Record<Risk, number> = { high: 0, medium: 1, low: 2 };

export function ApprovalsPlaceholder() {
  return (
    <div className="page">
      <div className="auth-head">
        <h1 className="page-title">批阅</h1>
        <div className="segment" aria-hidden="true">
          <span className="filter-chip">待批</span>
          <span className="filter-chip">已处理</span>
        </div>
      </div>
      <DataPlaceholder />
    </div>
  );
}

export function ApprovalsView({ projectId }: { projectId: string }) {
  const params = useSearchParams();
  const focus = params.get("focus");
  const { state, hydrated, resolveAuth } = useConsole();
  const located = state.auths.find((item) => item.id === focus);
  const focusSegment = located
    ? located.state === "pending"
      ? "pending"
      : "done"
    : null;
  const [segment, setSegment] = useState<"pending" | "done">(focusSegment ?? "pending");
  const [syncedFocus, setSyncedFocus] = useState(focus);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [scopeEditId, setScopeEditId] = useState<string | null>(null);
  const [scopeText, setScopeText] = useState("");
  const [scopeError, setScopeError] = useState(false);

  if (focus !== syncedFocus) {
    setSyncedFocus(focus);
    if (focusSegment) setSegment(focusSegment);
  }

  useEffect(() => {
    if (!focus) return;
    document.getElementById(`auth-${focus}`)?.scrollIntoView({ block: "nearest" });
  }, [focus]);

  const scoped = state.auths.filter((item) => item.projectId === projectId);
  const pending = scoped
    .filter((item) => item.state === "pending")
    .sort(
      (a, b) =>
        RISK_RANK[a.risk] - RISK_RANK[b.risk] || a.createdAt.localeCompare(b.createdAt),
    );
  const settled = scoped
    .filter((item) => item.state !== "pending")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const visible = segment === "pending" ? pending : settled;
  const confirm = state.auths.find((item) => item.id === confirmId) ?? null;

  if (!hydrated) {
    return <ApprovalsPlaceholder />;
  }

  return (
    <div className="page">
      <div className="auth-head">
        <h1 className="page-title">批阅</h1>
        <div className="segment" role="group" aria-label="批阅分段">
          <button
            type="button"
            className="filter-chip"
            aria-pressed={segment === "pending"}
            onClick={() => setSegment("pending")}
          >
            待批 <span className="tabular">{pending.length}</span>
          </button>
          <button
            type="button"
            className="filter-chip"
            aria-pressed={segment === "done"}
            onClick={() => setSegment("done")}
          >
            已处理 <span className="tabular">{settled.length}</span>
          </button>
        </div>
      </div>
      {visible.length === 0 ? (
        segment === "pending" ? (
          <EmptyState
            title="没有待批项"
            body="新的授权请求会出现在这里。"
            action={{
              label: "查看已处理",
              variant: "outline",
              onClick: () => setSegment("done"),
            }}
          />
        ) : (
          <EmptyState title="没有已处理记录" body="准、驳回或改范围之后，会落在这里。" />
        )
      ) : (
        <ul className="auth-list">
          {visible.map((auth) => (
            <li key={auth.id}>
              {auth.state === "pending" ? (
                <PendingCard
                  auth={auth}
                  focused={auth.id === focus}
                  requester={state.users.find((user) => user.id === auth.requesterId)?.name}
                  taskGoal={state.tasks.find((task) => task.id === auth.taskId)?.goal}
                  scopeOpen={scopeEditId === auth.id}
                  scopeText={scopeText}
                  scopeError={scopeError && scopeEditId === auth.id}
                  onApprove={() => {
                    if (auth.risk === "high") setConfirmId(auth.id);
                    else void resolveAuth(auth.id, "approved");
                  }}
                  onSelectOption={(optionId, label) =>
                    void resolveAuth(auth.id, "approved", undefined, {
                      selectedOptionId: optionId,
                      answerText: label,
                    })
                  }
                  onReject={() => void resolveAuth(auth.id, "rejected")}
                  onToggleScope={() => {
                    setScopeError(false);
                    if (scopeEditId === auth.id) {
                      setScopeEditId(null);
                      return;
                    }
                    setScopeEditId(auth.id);
                    setScopeText(auth.scope);
                  }}
                  onScopeText={(value) => {
                    setScopeText(value);
                    if (value.trim()) setScopeError(false);
                  }}
                  onSaveScope={() => {
                    if (!scopeText.trim()) {
                      setScopeError(true);
                      return;
                    }
                    void resolveAuth(auth.id, "scope_changed", scopeText.trim());
                    setScopeEditId(null);
                  }}
                />
              ) : (
                <SettledCard
                  auth={auth}
                  focused={auth.id === focus}
                  requester={state.users.find((user) => user.id === auth.requesterId)?.name}
                  taskGoal={state.tasks.find((task) => task.id === auth.taskId)?.goal}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        auth={confirm}
        onApprove={() => {
          if (!confirm) return;
          void resolveAuth(confirm.id, "approved");
          setConfirmId(null);
        }}
        onClose={() => setConfirmId(null)}
      />
    </div>
  );
}

function PendingCard({
  auth,
  focused,
  requester,
  taskGoal,
  scopeOpen,
  scopeText,
  scopeError,
  onApprove,
  onSelectOption,
  onReject,
  onToggleScope,
  onScopeText,
  onSaveScope,
}: {
  auth: AuthRequest;
  focused: boolean;
  requester?: string;
  taskGoal?: string;
  scopeOpen: boolean;
  scopeText: string;
  scopeError: boolean;
  onApprove: () => void;
  onSelectOption: (optionId: string, label: string) => void;
  onReject: () => void;
  onToggleScope: () => void;
  onScopeText: (value: string) => void;
  onSaveScope: () => void;
}) {
  const scopeId = `scope-${auth.id}`;
  return (
    <article
      id={`auth-${auth.id}`}
      className="auth-card"
      data-risk={auth.risk}
      data-focus={focused ? "true" : "false"}
    >
      <div className="t-sm">{RISK_LABEL[auth.risk]}</div>
      <h2 className="auth-title">{auth.title}</h2>
      <p className="auth-summary">{auth.summary}</p>
      {auth.structuredQuestion ? (
        <div className="structured-question" data-testid="structured-question-box">
          <p className="t-sm muted">{STRUCTURED_QUESTION_HINT}</p>
          <p className="t-md">{auth.structuredQuestion.question}</p>
          <div className="inline-actions">
            {auth.structuredQuestion.options.map((opt) => (
              <Button
                key={opt.id}
                type="button"
                variant="outline"
                data-testid={`question-option-${opt.id}`}
                title={opt.description}
                onClick={() => onSelectOption(opt.id, opt.label)}
              >
                {opt.label}
              </Button>
            ))}
          </div>
        </div>
      ) : null}
      {auth.toolName && !auth.structuredQuestion ? (
        <pre className="auth-args mono">
          {auth.toolName}
          {auth.argsPreview ? ` ${JSON.stringify(auth.argsPreview)}` : ""}
        </pre>
      ) : null}
      <div className="auth-meta tabular">
        <span>申请人 {requester ?? "未知"}</span>
        <span>任务 {taskGoal ?? "未挂任务"}</span>
        <time dateTime={auth.createdAt}>{formatStamp(auth.createdAt)}</time>
      </div>
      <div className="auth-actions">
        <Button type="button" onClick={onApprove}>
          {auth.risk === "high" ? "准…" : "准"}
        </Button>
        <Button type="button" variant="outline" onClick={onReject}>
          驳回
        </Button>
        <button type="button" className="text-button" aria-expanded={scopeOpen} aria-controls={scopeId} onClick={onToggleScope}>
          {CHANGE_SCOPE}
        </button>
      </div>
      {scopeOpen ? (
        <div className="scope-edit" id={scopeId}>
          <label className="t-sm muted" htmlFor={`${scopeId}-input`}>
            范围
          </label>
          <Textarea
            id={`${scopeId}-input`}
            name={`${scopeId}-input`}
            value={scopeText}
            aria-invalid={scopeError || undefined}
            aria-describedby={scopeError ? `${scopeId}-error` : undefined}
            onChange={(event) => onScopeText(event.target.value)}
          />
          <p id={`${scopeId}-error`} className="field-error">
            {scopeError ? "写上改后的范围" : ""}
          </p>
          <div>
            <Button type="button" variant="outline" onClick={onSaveScope}>
              保存范围
            </Button>
          </div>
        </div>
      ) : null}
    </article>
  );
}

function SettledCard({
  auth,
  focused,
  requester,
  taskGoal,
}: {
  auth: AuthRequest;
  focused: boolean;
  requester?: string;
  taskGoal?: string;
}) {
  if (auth.state === "pending") return null;
  return (
    <article
      id={`auth-${auth.id}`}
      className="auth-card"
      data-risk={auth.risk}
      data-settled="true"
      data-focus={focused ? "true" : "false"}
    >
      <details className="settled">
        <summary>
          <ResultChip state={auth.state} />
          <h2 className="auth-title">{auth.title}</h2>
          <div className="auth-meta tabular">
            <span>{RISK_LABEL[auth.risk]}</span>
            <span>申请人 {requester ?? "未知"}</span>
            <span>任务 {taskGoal ?? "未挂任务"}</span>
            <time dateTime={auth.createdAt}>{formatStamp(auth.createdAt)}</time>
          </div>
        </summary>
        <p className="auth-summary" style={{ marginTop: 12 }}>
          {auth.summary}
        </p>
        <p className="t-sm muted">范围：{auth.scope}</p>
      </details>
    </article>
  );
}

function ConfirmDialog({
  auth,
  onApprove,
  onClose,
}: {
  auth: AuthRequest | null;
  onApprove: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (auth && !dialog.open) dialog.showModal();
    if (!auth && dialog.open) dialog.close();
  }, [auth]);

  return (
    <dialog
      ref={ref}
      className="confirm"
      aria-labelledby="confirm-title"
      onClose={() => {
        const dialog = ref.current;
        const value = dialog?.returnValue ?? "";
        if (dialog) dialog.returnValue = "";
        if (value === "approve") onApprove();
        else onClose();
      }}
    >
      <h2 id="confirm-title" className="t-2xl">
        {auth ? `准「${auth.title}」？` : "准这项批阅？"}
      </h2>
      <p className="confirm-copy">影响范围：{auth?.impact ?? ""}</p>
      <p className="confirm-note">准了之后不能自动撤销。</p>
      <form method="dialog" className="confirm-actions">
        <button
          type="submit"
          className={buttonVariants({ variant: "outline" })}
          value="cancel"
          autoFocus
        >
          {THINK_AGAIN}
        </button>
        <button
          type="submit"
          className={buttonVariants({ variant: "destructive-solid" })}
          value="approve"
        >
          确认准
        </button>
      </form>
    </dialog>
  );
}
