"use client";

import Link from "next/link";
import { useEffect, useId } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StatusChip } from "@/components/console/status-chip";
import { useConsole } from "@/lib/console-store";
import { ARTIFACTS, AVAILABILITY_LABEL, ROLES, canExecuteTasks, dispatchBlockReason, type Task } from "@/lib/domain";
import { TASK_FIELDS, assertTaskReady } from "@/lib/domain/task";
import type { TaskFieldKey } from "@/lib/domain/task";
import { useKeySource } from "@/components/settings/key-failure-note";
import { agentKeyLine } from "@/lib/key-status-copy";
import { AUTH_ENVELOPE_TITLE, MARK_DRIFT, TASK_LABEL, TASK_LABEL_MODERN, TASK_SHEET, NEW_TASK_SHEET, displayAgentName, displayProjectRole } from "@/lib/ui-terms";

export function TaskDrawer() {
  const { state, dispatch } = useConsole();
  const task = state.editing;
  const formId = useId();

  useEffect(() => {
    if (!task) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") dispatch({ type: "close-drawer" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [task, dispatch]);

  const executors = task
    ? state.agents.filter((agent) => agent.projectId === task.projectId && canExecuteTasks(agent))
    : [];
  const selectedAgent = executors.find((agent) => agent.id === task?.agentId);
  const source = useKeySource(selectedAgent?.model?.provider ?? "");
  const keyLine = agentKeyLine(selectedAgent?.model, source);

  if (!task) return null;

  const missing = assertTaskReady(task);
  const submittable = task.id === "new" || task.status === "draft";
  const ready = missing.length === 0 && submittable;
  const blockReason = keyLine?.line ?? (task.agentId ? dispatchBlockReason(selectedAgent) : null);

  return (
    <aside className="drawer" aria-labelledby={`${formId}-title`}>
      <div className="drawer-head">
        <div>
          <h2 id={`${formId}-title`} className="t-2xl">
            {task.id === "new" ? NEW_TASK_SHEET : TASK_SHEET}
          </h2>
          <div className="task-line" style={{ marginTop: 8 }}>
            <StatusChip status={task.status} />
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => dispatch({ type: "close-drawer" })}
        >
          关闭
        </Button>
      </div>
      <form
        className="drawer-form"
        onSubmit={(event) => {
          event.preventDefault();
          dispatch({ type: "submit" });
        }}
      >
        <div className="drawer-body">
        <fieldset className="field-set">
          <legend className="field-legend">差事五项</legend>
          <Field
            id={`${formId}-goal`}
            label={TASK_LABEL.goal}
            title={TASK_LABEL_MODERN.goal}
            value={task.goal}
            invalid={showError(state, "goal", task)}
            error="填写所求"
            onBlur={() => dispatch({ type: "touch", field: "goal" })}
            onChange={(goal) => dispatch({ type: "patch-editing", patch: { goal } })}
          />
          <SelectField
            id={`${formId}-role`}
            label={TASK_LABEL.role}
            title={TASK_LABEL_MODERN.role}
            value={task.role}
            invalid={showError(state, "role", task)}
            error="选择职司"
            onBlur={() => dispatch({ type: "touch", field: "role" })}
            onChange={(role) =>
              dispatch({
                type: "patch-editing",
                patch: { role: role as Task["role"] },
              })
            }
            options={ROLES.map((role) => ({ value: role, label: role }))}
          />
          <SelectField
            id={`${formId}-owner`}
            label={TASK_LABEL.ownerId}
            title={TASK_LABEL_MODERN.ownerId}
            value={task.ownerId}
            invalid={showError(state, "ownerId", task)}
            error="选择督办"
            onBlur={() => dispatch({ type: "touch", field: "ownerId" })}
            onChange={(ownerId) =>
              dispatch({ type: "patch-editing", patch: { ownerId } })
            }
            options={state.users.map((user) => ({ value: user.id, label: user.name }))}
          />
          <SelectField
            id={`${formId}-artifact`}
            label={TASK_LABEL.artifact}
            title={TASK_LABEL_MODERN.artifact}
            value={task.artifact}
            invalid={showError(state, "artifact", task)}
            error="选择呈交"
            onBlur={() => dispatch({ type: "touch", field: "artifact" })}
            onChange={(artifact) =>
              dispatch({
                type: "patch-editing",
                patch: { artifact: artifact as Task["artifact"] },
              })
            }
            options={ARTIFACTS.map((artifact) => ({
              value: artifact,
              label: artifact,
            }))}
          />
          <SelectField
            id={`${formId}-agent`}
            label={TASK_LABEL.agentId}
            title={TASK_LABEL_MODERN.agentId}
            value={task.agentId}
            invalid={showError(state, "agentId", task)}
            error="选择承办"
            onBlur={() => dispatch({ type: "touch", field: "agentId" })}
            onChange={(agentId) =>
              dispatch({ type: "patch-editing", patch: { agentId } })
            }
            options={executors.map((agent) => ({
              value: agent.id,
              label: `${displayAgentName(agent.name)} · ${displayProjectRole(agent.projectRole)}（${agent.model ? AVAILABILITY_LABEL[agent.model.availability] : "未绑定"}）`,
            }))}
          />
          {task.blockReason ? (
            <p className="field-error" role="alert">
              {task.blockReason}
            </p>
          ) : null}
          {task.status === "blocked" && task.blockReason ? (
            <Button type="button" onClick={() => dispatch({ type: "retry-task", taskId: task.id })}>
              重试
            </Button>
          ) : null}
          {task.reportBody ? (
            <p className="t-sm">
              任务汇报：{task.reportBody}
            </p>
          ) : null}
          {task.authorizationEnvelope ? (
            <div className="auth-envelope-box" data-testid="task-auth-envelope">
              <strong className="t-sm">{AUTH_ENVELOPE_TITLE}</strong>
              <p className="t-xs muted">依据规则：{task.authorizationEnvelope.policyVersion}</p>
              <p className="t-sm">为什么能做：{task.authorizationEnvelope.reason}</p>
              <p className="t-sm">做到哪一步：{task.authorizationEnvelope.maxStep}</p>
              {task.workspaceBranch ? (
                <p className="t-xs mono" data-testid="task-workspace-branch">
                  隔离分支（{task.workspaceMode === "git_worktree" ? "git worktree" : "目录"}）：{task.workspaceBranch}
                </p>
              ) : null}
              {task.workspaceDir ? (
                <p className="t-xs mono">独立工作区：{task.workspaceDir}</p>
              ) : null}
            </div>
          ) : null}
          {blockReason ? (
            <p className="field-error" role="alert">
              {blockReason}
              {keyLine?.showLink ? (
                <>
                  {" "}
                  <Link href={`/settings/connections#key-${keyLine.provider}`} data-testid="key-goto-connections">去通联</Link>
                </>
              ) : null}
            </p>
          ) : null}
          <Field
            id={`${formId}-acceptance`}
            label="完成标准（可选）"
            value={task.acceptance ?? ""}
            invalid={false}
            error=""
            required={false}
            onBlur={() => undefined}
            onChange={(acceptance) => dispatch({ type: "patch-editing", patch: { acceptance } })}
          />
          <Field
            id={`${formId}-out`}
            label="不做什么（可选）"
            value={task.outOfScope ?? ""}
            invalid={false}
            error=""
            required={false}
            onBlur={() => undefined}
            onChange={(outOfScope) =>
              dispatch({ type: "patch-editing", patch: { outOfScope } })
            }
          />
          {task.id !== "new" ? (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => dispatch({ type: "mark-drift", taskId: task.id })}
              >
                {MARK_DRIFT}
              </Button>
              <p className="t-sm muted">
                原型简化：议事堂没有当前操作者职司，所以这里任何人都可以标为偏离所求。正式版只允许督办或质检。
              </p>
            </>
          ) : null}
        </fieldset>
        </div>
        <div className="drawer-foot">
          <p
            id={`${formId}-ready`}
            className="ready-line"
            aria-live="polite"
            style={{
              color: submittable && missing.length > 0 ? "var(--danger)" : "var(--muted)",
            }}
          >
            {readyLine(task, missing, submittable, state.dispatchError)}
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => dispatch({ type: "save-draft" })}
          >
            存草稿
          </Button>
          <Button
            type="submit"
            disabled={!ready}
            aria-describedby={`${formId}-ready`}
          >
            发令办理
          </Button>
        </div>
      </form>
    </aside>
  );
}

function readyLine(
  task: Task,
  missing: string[],
  submittable: boolean,
  dispatchError: string | null,
) {
  if (dispatchError) return `提交被拒：${dispatchError}`;
  if (!submittable) return "只有草拟可以发令办理。";
  if (missing.length > 0) return `还差：${missing.join("、")}`;
  if (task.status === "draft" || task.id === "new") return "五项已齐，可以发令。";
  return "";
}

function showError(
  state: { touched: string[]; submitAttempted: boolean },
  field: TaskFieldKey,
  task: Task,
) {
  const revealed = state.submitAttempted || state.touched.includes(field);
  if (!revealed) return false;
  const spec = TASK_FIELDS.find((item) => item.key === field);
  if (!spec) return false;
  const value = task[field];
  return value.trim().length === 0;
}

function Field({
  id,
  label,
  title,
  value,
  invalid,
  error,
  onBlur,
  onChange,
  required = true,
}: {
  id: string;
  label: string;
  title?: string;
  value: string;
  invalid: boolean;
  error: string;
  onBlur: () => void;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  const errorId = `${id}-error`;
  return (
    <div className="field">
      <label htmlFor={id} title={title}>{label}</label>
      <Input
        id={id}
        name={id}
        value={value}
        required={required}
        aria-invalid={invalid || undefined}
        aria-describedby={errorId}
        onBlur={onBlur}
        onChange={(event) => onChange(event.target.value)}
      />
      <p id={errorId} className="field-error">
        {invalid ? error : ""}
      </p>
    </div>
  );
}

function SelectField({
  id,
  label,
  title,
  value,
  invalid,
  error,
  onBlur,
  onChange,
  options,
}: {
  id: string;
  label: string;
  title?: string;
  value: string;
  invalid: boolean;
  error: string;
  onBlur: () => void;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  const errorId = `${id}-error`;
  return (
    <div className="field">
      <label htmlFor={id} title={title}>{label}</label>
      <select
        id={id}
        name={id}
        className="console-control"
        value={value}
        required
        aria-invalid={invalid || undefined}
        aria-describedby={errorId}
        onBlur={onBlur}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">请选择</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <p id={errorId} className="field-error">
        {invalid ? error : ""}
      </p>
    </div>
  );
}
