"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { ModelPicker, useModelChecksPending } from "@/components/projects/model-picker";
import { useKeySource } from "@/components/settings/key-failure-note";
import { agentKeyLine } from "@/lib/key-status-copy";
import { useConsole } from "@/lib/console-store";
import { ADD_CUSTOM_WORKER, CONFIRM_STEP, GUARD_STEP, MONITOR_LABEL, MORE, NOTIFY_BOTH, NOTIFY_LEAD_ONLY, NOTIFY_USER_ONLY, PROJECT_BRIEF, PROJECT_NAME, WORKER_DUTY_HINT, WORKER_NAME_REQUIRED } from "@/lib/ui-terms";
import {
  AVAILABILITY_LABEL,
  DEFAULT_ON,
  MONITOR_COPY,
  MONITOR_ORDER,
  availabilityHint,
  disableAllMonitors,
  modelLabel,
  restoreMonitors,
  type ModelBinding,
  type MonitorType,
} from "@/lib/domain/project";
import {
  WORKER_TEMPLATES,
  resetWizardDraft,
  updateWizardDraft,
  useWizardDraft,
  type BotForm,
} from "@/lib/wizard-draft";

const STEPS = [PROJECT_BRIEF, "宗主", "子弟", GUARD_STEP, CONFIRM_STEP] as const;

export function ProjectWizard() {
  const draft = useWizardDraft();
  const { state, dispatch, hydrated } = useConsole();
  const router = useRouter();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const seenStep = useRef(draft.step);
  const focusWorkerKey = useRef<string | null>(null);

  useEffect(() => {
    const key = focusWorkerKey.current;
    if (!key) return;
    const input = document.getElementById(`worker-name-${key}`);
    if (!(input instanceof HTMLElement)) return;
    input.focus();
    focusWorkerKey.current = null;
  });

  useEffect(() => {
    if (seenStep.current === draft.step) return;
    seenStep.current = draft.step;
    titleRef.current?.focus();
  }, [draft.step]);

  const step = draft.step === 5 && !draft.step4Passed ? 4 : draft.step;
  const suspended = !draft.watchdogEnabled;
  const checksPending = useModelChecksPending();
  const leadSource = useKeySource(draft.leadModel.provider);
  const leadKeyLine = agentKeyLine(draft.leadModel, leadSource);

  function advance() {
    if (checksPending > 0) return;
    if (step === 1) {
      if (!draft.name.trim() || !draft.goal.trim()) {
        updateWizardDraft({ attempted: true });
        document.getElementById("wizard-name")?.focus();
        return;
      }
      updateWizardDraft({ step: 2, maxStep: Math.max(draft.maxStep, 2), attempted: false });
      return;
    }
    if (step === 2) {
      if (!draft.leadName.trim() || draft.leadModel.availability !== "ok") {
        updateWizardDraft({ attempted: true });
        return;
      }
      updateWizardDraft({ step: 3, maxStep: Math.max(draft.maxStep, 3), attempted: false });
      return;
    }
    if (step === 3) {
      if (draft.workers.some((worker) => !worker.name.trim() || worker.model.availability !== "ok")) {
        updateWizardDraft({ attempted: true });
        return;
      }
      updateWizardDraft({ step: 4, maxStep: Math.max(draft.maxStep, 4), attempted: false });
      return;
    }
    if (step === 4) {
      if (draft.watchdogEnabled && draft.watchdogModel.availability !== "ok") {
        updateWizardDraft({ attempted: true });
        return;
      }
      updateWizardDraft({
        step: 5,
        maxStep: 5,
        step4Passed: true,
        attempted: false,
      });
    }
  }

  function createProject() {
    if (!draft.step4Passed) return;
    const problems = confirmProblems(draft);
    if (problems.length > 0) {
      updateWizardDraft({ attempted: true });
      document.getElementById("confirm-blockers")?.focus();
      return;
    }
    const projectId = `project-${crypto.randomUUID()}`;
    dispatch({
      type: "create-project",
      input: {
        projectId,
        name: draft.name,
        goal: draft.goal,
        ownerUserId: state.currentUserId,
        lead: { name: draft.leadName, duty: draft.leadDuty, model: draft.leadModel },
        workers: draft.workers.map((worker) => ({
          name: worker.name,
          duty: worker.duty,
          model: worker.model,
        })),
        watchdogEnabled: draft.watchdogEnabled,
        watchdogModel: draft.watchdogModel,
        checkInterval: draft.checkInterval,
        escalation: draft.escalation,
        monitors: draft.monitors,
        resume: draft.resume,
      },
    });
    resetWizardDraft();
    router.push(`/projects/${projectId}/sessions`);
  }

  if (!hydrated) {
    return (
      <div className="page wizard">
        <h1 className="page-title">新立宗门</h1>
        <DataPlaceholder />
      </div>
    );
  }

  return (
    <div className="page wizard">
      <h1 className="page-title">新立宗门</h1>
      <nav aria-label="新立宗门进度">
        <ol className="stepper">
          {STEPS.map((label, index) => {
            const number = (index + 1) as 1 | 2 | 3 | 4 | 5;
            const current = step === number;
            const canJump = number < 5 ? number <= draft.maxStep : draft.step4Passed;
            return (
              <li key={label} aria-current={current ? "step" : undefined}>
                {canJump && !current ? (
                  <button type="button" onClick={() => updateWizardDraft({ step: number, attempted: false })}>
                    {number} {label}
                  </button>
                ) : (
                  <span>
                    {number} {label}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </nav>
      {checksPending > 0 ? <p className="t-sm">检查中。结果出来之前不能进入下一步。</p> : null}

      {step === 1 ? (
        <form
          aria-labelledby="wizard-step-title"
          onSubmit={(event) => {
            event.preventDefault();
            advance();
          }}
        >
          <h2 id="wizard-step-title" ref={titleRef} className="t-lg" tabIndex={-1}>
            {PROJECT_BRIEF}
          </h2>
          <div className="field">
            <label htmlFor="wizard-name">{PROJECT_NAME}</label>
            <Input
              id="wizard-name"
              name="name"
              value={draft.name}
              required
              enterKeyHint="next"
              aria-invalid={draft.attempted && !draft.name.trim() ? true : undefined}
              onChange={(event) => updateWizardDraft({ name: event.target.value, attempted: false })}
            />
            {draft.attempted && !draft.name.trim() ? (
              <p className="field-error">填写{PROJECT_NAME}。</p>
            ) : null}
          </div>
          <div className="field">
            <label htmlFor="wizard-goal">一句话目标</label>
            <Textarea
              id="wizard-goal"
              name="goal"
              value={draft.goal}
              required
              enterKeyHint="next"
              aria-invalid={draft.attempted && !draft.goal.trim() ? true : undefined}
              onChange={(event) => updateWizardDraft({ goal: event.target.value, attempted: false })}
            />
            {draft.attempted && !draft.goal.trim() ? (
              <p className="field-error">填写一句话目标。</p>
            ) : null}
          </div>
          <WizardNav />
        </form>
      ) : null}

      {step === 2 ? (
        <form
          aria-labelledby="wizard-step-title"
          onSubmit={(event) => {
            event.preventDefault();
            advance();
          }}
        >
          <h2 id="wizard-step-title" ref={titleRef} className="t-lg" tabIndex={-1}>
            选宗主
          </h2>
          <p className="t-md">
            每个宗门有自己的宗主，对接你、分派子弟。这里没有全局固定的指挥角色。
          </p>
          <div className="field">
            <label htmlFor="lead-name">名称</label>
            <Input
              id="lead-name"
              name="leadName"
              value={draft.leadName}
              required
              onChange={(event) => updateWizardDraft({ leadName: event.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="lead-duty">角色说明</label>
            <Textarea
              id="lead-duty"
              name="leadDuty"
              value={draft.leadDuty}
              onChange={(event) => updateWizardDraft({ leadDuty: event.target.value })}
            />
          </div>
          <ModelPicker
            name="lead-model"
            model={draft.leadModel}
            onChange={(leadModel) =>
              updateWizardDraft((current) => ({
                ...current,
                leadModel,
                watchdogModel: current.watchdogModelTouched ? current.watchdogModel : leadModel,
                attempted: false,
              }))
            }
          />
          {draft.attempted && draft.leadModel.availability !== "ok" ? (
            <p className="field-error" role="alert">
              宗主的模型还不可用，不能进入下一步。{leadKeyLine?.line ?? availabilityHint(draft.leadModel)}
              {leadKeyLine?.showLink ? (
                <>
                  {" "}
                  <Link href={`/settings/connections#key-${leadKeyLine.provider}`} data-testid="key-goto-connections">去通联</Link>
                </>
              ) : null}
            </p>
          ) : null}
          <WizardNav onBack={() => updateWizardDraft({ step: 1 })} />
        </form>
      ) : null}

      {step === 3 ? (
        <form
          aria-labelledby="wizard-step-title"
          onSubmit={(event) => {
            event.preventDefault();
            advance();
          }}
        >
          <h2 id="wizard-step-title" ref={titleRef} className="t-lg" tabIndex={-1}>
            加子弟
          </h2>
          <p className="t-md">
            子弟可以一个都不加。子弟只向宗主禀报，不直接对你发言，这个开关不开放。
          </p>
          <div className="inline-actions">
            {WORKER_TEMPLATES.map((template) => (
              <Button
                key={template.name}
                type="button"
                variant="outline"
                onClick={() =>
                  updateWizardDraft((current) => ({
                    ...current,
                    workers: [
                      ...current.workers,
                      {
                        key: crypto.randomUUID(),
                        name: template.name,
                        duty: template.duty,
                        model: current.leadModel,
                      },
                    ],
                  }))
                }
              >
                加{template.name}
              </Button>
            ))}
            <Button
              type="button"
              variant="outline"
              data-testid="add-custom-worker"
              onClick={() => {
                const key = crypto.randomUUID();
                focusWorkerKey.current = key;
                updateWizardDraft((current) => ({
                  ...current,
                  workers: [
                    ...current.workers,
                    { key, name: "", duty: "", model: current.leadModel },
                  ],
                  attempted: false,
                }));
              }}
            >
              {ADD_CUSTOM_WORKER}
            </Button>
          </div>
          {draft.workers.length === 0 ? (
            <p className="t-md muted">还没有子弟。可以直接去下一步，宗主独自办理。</p>
          ) : (
            draft.workers.map((worker, index) => (
              <WorkerEditor
                key={worker.key}
                worker={worker}
                index={index}
                nameError={draft.attempted && !worker.name.trim()}
                onInvalid={() => updateWizardDraft({ attempted: true })}
                onChange={(patch) =>
                  updateWizardDraft((current) => ({
                    ...current,
                    workers: current.workers.map((item) =>
                      item.key === worker.key ? { ...item, ...patch } : item,
                    ),
                    attempted: false,
                  }))
                }
                onRemove={() =>
                  updateWizardDraft((current) => ({
                    ...current,
                    workers: current.workers.filter((item) => item.key !== worker.key),
                  }))
                }
              />
            ))
          )}
          {draft.attempted &&
          draft.workers.some((worker) => !worker.name.trim() || worker.model.availability !== "ok") ? (
            <p className="field-error" role="alert">
              每个子弟都要有名称，并且模型可用。不可用的不会被静默换掉。也可以删掉该子弟，或跳过这一步。
            </p>
          ) : null}
          <div className="wizard-nav">
            <Button type="button" variant="outline" onClick={() => updateWizardDraft({ step: 2 })}>
              上一步
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                updateWizardDraft({
                  workers: [],
                  step: 4,
                  maxStep: Math.max(draft.maxStep, 4),
                  attempted: false,
                })
              }
            >
              跳过，不加子弟
            </Button>
            <Button type="submit">下一步</Button>
          </div>
        </form>
      ) : null}

      {step === 4 ? (
        <form
          aria-labelledby="wizard-step-title"
          onSubmit={(event) => {
            event.preventDefault();
            advance();
          }}
        >
          <h2 id="wizard-step-title" ref={titleRef} className="t-lg" tabIndex={-1}>
            {GUARD_STEP}
          </h2>
          <p className="t-md">
            这一步不能跳过。不经过这里，到不了确认页。护法只看进度、异常和偏离，不对工作内容下结论。
          </p>
          <label className="switch-row">
            <input
              type="checkbox"
              name="watchdog"
              checked={draft.watchdogEnabled}
              onChange={(event) => {
                const enabled = event.target.checked;
                updateWizardDraft((current) => {
                  if (enabled) {
                    return {
                      ...current,
                      watchdogEnabled: true,
                      monitors: restoreMonitors(current.monitors, current.resume),
                    };
                  }
                  const disabled = disableAllMonitors(current.monitors);
                  return {
                    ...current,
                    watchdogEnabled: false,
                    monitors: disabled.monitors,
                    resume: disabled.resume,
                  };
                });
              }}
            />
            <span>开启护法（推荐）</span>
          </label>
          {suspended ? (
            <p className="warn-line" role="status">
              关闭后无人盯进度与异常。监测项已全部停用，并且不能单独打开。
            </p>
          ) : (
            <p className="t-sm muted">默认开启。关闭时监测项会一起停用，重新打开后恢复原来的勾选。</p>
          )}
          <ModelPicker
            name="watchdog-model"
            model={draft.watchdogModel}
            onChange={(watchdogModel) =>
              updateWizardDraft({ watchdogModel, watchdogModelTouched: true, attempted: false })
            }
          />
          <p className="t-sm muted">默认与宗主相同。改选后会立刻查验可用性，不会自动换回。</p>
          {draft.attempted && draft.watchdogEnabled && draft.watchdogModel.availability !== "ok" ? (
            <p className="field-error" role="alert">
              护法的模型还不可用，不能进入确认页。
            </p>
          ) : null}

          <fieldset className="field-set" disabled={suspended}>
            <legend className="field-legend">巡查</legend>
            <p className="t-sm muted">
              只产出事件，不对话。默认勾选{MONITOR_LABEL.progress}、{MONITOR_LABEL.drift}、{MONITOR_LABEL.auth_pending}、{MONITOR_LABEL.outbound}和{MONITOR_LABEL.error}。
            </p>
            {MONITOR_ORDER.filter((type) => DEFAULT_ON.includes(type)).map((type) => (
              <MonitorCheck
                key={type}
                type={type}
                checked={draft.monitors.find((item) => item.type === type)?.enabled ?? false}
                disabled={suspended}
                onChange={(enabled) => toggleMonitor(type, enabled)}
              />
            ))}
          </fieldset>

          <details className="advanced">
            <summary>{MORE}</summary>
            <div className={suspended ? "is-suspended" : undefined}>
              <p className="t-sm muted">CI、成本、阈值和检查频率默认收在这里。</p>
              <MonitorCheck
                type="ci"
                checked={draft.monitors.find((item) => item.type === "ci")?.enabled ?? false}
                disabled={suspended || !draft.monitors.find((item) => item.type === "ci")?.threshold.repo}
                onChange={(enabled) => toggleMonitor("ci", enabled)}
              />
              <div className="field">
                <label htmlFor="ci-repo">CI 仓库</label>
                <Input
                  id="ci-repo"
                  name="ciRepo"
                  value={draft.monitors.find((item) => item.type === "ci")?.threshold.repo ?? ""}
                  placeholder="例如 github.com/org/repo"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={suspended}
                  onChange={(event) => setRepo(event.target.value)}
                />
                <p className="t-sm muted">没有仓库就不能启用 CI。</p>
              </div>
              <MonitorCheck
                type="cost"
                checked={draft.monitors.find((item) => item.type === "cost")?.enabled ?? false}
                disabled={
                  suspended ||
                  !(draft.monitors.find((item) => item.type === "cost")?.threshold.budget &&
                    (draft.monitors.find((item) => item.type === "cost")?.threshold.budget ?? 0) > 0)
                }
                onChange={(enabled) => toggleMonitor("cost", enabled)}
              />
              <div className="field">
                <label htmlFor="cost-budget">预算（token）</label>
                <Input
                  id="cost-budget"
                  name="budget"
                  inputMode="numeric"
                  value={String(draft.monitors.find((item) => item.type === "cost")?.threshold.budget ?? "")}
                  disabled={suspended}
                  onChange={(event) => setBudget(event.target.value)}
                />
                <p className="t-sm muted">达到预算的 80% 时触发。没设预算就不能启用。</p>
              </div>
              <div className="field">
                <label htmlFor="progress-hours">进度超时（小时）</label>
                <Input
                  id="progress-hours"
                  name="progressHours"
                  inputMode="numeric"
                  value={String(draft.monitors.find((item) => item.type === "progress")?.threshold.hours ?? 2)}
                  disabled={suspended}
                  onChange={(event) => setHours("progress", event.target.value, 2)}
                />
              </div>
              <div className="field">
                <label htmlFor="auth-hours">待批超时（小时）</label>
                <Input
                  id="auth-hours"
                  name="authHours"
                  inputMode="numeric"
                  value={String(
                    draft.monitors.find((item) => item.type === "auth_pending")?.threshold.hours ?? 1,
                  )}
                  disabled={suspended}
                  onChange={(event) => setHours("auth_pending", event.target.value, 1)}
                />
              </div>
              <div className="field">
                <label htmlFor="interval">检查频率</label>
                <Input
                  id="interval"
                  name="checkInterval"
                  value={draft.checkInterval}
                  disabled={suspended}
                  onChange={(event) => updateWizardDraft({ checkInterval: event.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="escalation">提醒给谁</label>
                <select
                  id="escalation"
                  name="escalation"
                  className="console-control"
                  value={draft.escalation}
                  disabled={suspended}
                  onChange={(event) =>
                    updateWizardDraft({
                      escalation: event.target.value as WizardEscalation,
                    })
                  }
                >
                  <option value="both">{NOTIFY_BOTH}</option>
                  <option value="notify_user">{NOTIFY_USER_ONLY}</option>
                  <option value="notify_lead">{NOTIFY_LEAD_ONLY}</option>
                </select>
              </div>
            </div>
          </details>
          <WizardNav onBack={() => updateWizardDraft({ step: 3 })} nextLabel="去确认" />
        </form>
      ) : null}

      {step === 5 && draft.step4Passed ? (
        <form
          aria-labelledby="wizard-step-title"
          onSubmit={(event) => {
            event.preventDefault();
            createProject();
          }}
        >
          <h2 id="wizard-step-title" ref={titleRef} className="t-lg" tabIndex={-1}>
            {CONFIRM_STEP}
          </h2>
          <BindingRow title="宗主" name={draft.leadName} model={draft.leadModel} />
          {draft.workers.length === 0 ? (
            <p className="t-md">没有子弟。宗主可以独自办理。</p>
          ) : (
            draft.workers.map((worker) => (
              <BindingRow key={worker.key} title="子弟" name={worker.name} model={worker.model} />
            ))
          )}
          <BindingRow
            title={draft.watchdogEnabled ? "护法" : "护法（已关闭）"}
            name="护法"
            model={draft.watchdogModel}
          />
          <p className="t-md">
            已选监测：
            {draft.monitors.filter((item) => item.enabled).map((item) => MONITOR_COPY[item.type].label).join("、") ||
              "无（已随护法停用）"}
          </p>
          {confirmProblems(draft).length > 0 ? (
            <p id="confirm-blockers" className="field-error" tabIndex={-1} role="alert">
              还不能创建：{confirmProblems(draft).join("；")}。系统不会自动换模型。
            </p>
          ) : (
            <p className="t-sm muted">立宗后进入办理中，宗主会发来第一条消息。</p>
          )}
          <div className="wizard-nav">
            <Button type="button" variant="outline" onClick={() => updateWizardDraft({ step: 4 })}>
              上一步
            </Button>
            <Button type="submit" data-testid="found-project">立宗</Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

type WizardEscalation = "notify_user" | "notify_lead" | "both";

function confirmProblems(draft: {
  leadModel: ModelBinding;
  workers: BotForm[];
  watchdogEnabled: boolean;
  watchdogModel: ModelBinding;
}) {
  const problems: string[] = [];
  if (draft.leadModel.availability !== "ok") problems.push(`宗主${AVAILABILITY_LABEL[draft.leadModel.availability]}`);
  for (const worker of draft.workers) {
    if (worker.model.availability !== "ok") {
      problems.push(`${worker.name || "子弟"}${AVAILABILITY_LABEL[worker.model.availability]}`);
    }
  }
  if (draft.watchdogEnabled && draft.watchdogModel.availability !== "ok") {
    problems.push(`护法 ${AVAILABILITY_LABEL[draft.watchdogModel.availability]}`);
  }
  return problems;
}

function toggleMonitor(type: MonitorType, enabled: boolean) {
  updateWizardDraft((current) => {
    if (!current.watchdogEnabled) return current;
    const monitor = current.monitors.find((item) => item.type === type);
    if (!monitor) return current;
    if (enabled && type === "ci" && !monitor.threshold.repo) return current;
    if (enabled && type === "cost" && !(monitor.threshold.budget && monitor.threshold.budget > 0)) {
      return current;
    }
    return {
      ...current,
      monitors: current.monitors.map((item) => (item.type === type ? { ...item, enabled } : item)),
    };
  });
}

function setRepo(repo: string) {
  updateWizardDraft((current) => ({
    ...current,
    monitors: current.monitors.map((item) =>
      item.type === "ci"
        ? {
            ...item,
            enabled: repo.trim() ? item.enabled : false,
            threshold: { ...item.threshold, repo: repo.trim() },
            source: repo.trim() ? `仓库：${repo.trim()}` : "",
          }
        : item,
    ),
  }));
}

function setBudget(raw: string) {
  const budget = Number(raw);
  updateWizardDraft((current) => ({
    ...current,
    monitors: current.monitors.map((item) =>
      item.type === "cost"
        ? {
            ...item,
            enabled: budget > 0 ? item.enabled : false,
            threshold: { ...item.threshold, budget: Number.isFinite(budget) ? budget : undefined, budgetRatio: 0.8 },
            source: budget > 0 ? `预算：${budget}` : "",
          }
        : item,
    ),
  }));
}

function setHours(type: "progress" | "auth_pending", raw: string, fallback: number) {
  const hours = Number(raw);
  updateWizardDraft((current) => ({
    ...current,
    monitors: current.monitors.map((item) =>
      item.type === type
        ? { ...item, threshold: { ...item.threshold, hours: hours > 0 ? hours : fallback } }
        : item,
    ),
  }));
}

function MonitorCheck({
  type,
  checked,
  disabled,
  onChange,
}: {
  type: MonitorType;
  checked: boolean;
  disabled?: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const copy = MONITOR_COPY[type];
  return (
    <label className="switch-row">
      <input
        type="checkbox"
        name={`monitor-${type}`}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        {copy.label}
        <span className="t-sm muted"> · {copy.trigger} · {copy.threshold}</span>
      </span>
    </label>
  );
}

function BindingRow({ title, name, model }: { title: string; name: string; model: ModelBinding }) {
  return (
    <p className="t-md">
      <strong>{title}</strong> {name} · {modelLabel(model)} · {AVAILABILITY_LABEL[model.availability]}
    </p>
  );
}

function WorkerEditor({
  worker,
  index,
  nameError,
  onChange,
  onRemove,
  onInvalid,
}: {
  worker: BotForm;
  index: number;
  nameError: boolean;
  onChange: (patch: Partial<BotForm>) => void;
  onRemove: () => void;
  onInvalid: () => void;
}) {
  return (
    <fieldset className="field-set worker-block">
      <legend className="field-legend">子弟 {index + 1}</legend>
      <div className="field">
        <label htmlFor={`worker-name-${worker.key}`}>名称</label>
        <Input
          id={`worker-name-${worker.key}`}
          name={`worker-name-${worker.key}`}
          value={worker.name}
          required
          aria-invalid={nameError || undefined}
          onInvalid={(event) => {
            event.preventDefault();
            onInvalid();
          }}
          onChange={(event) => onChange({ name: event.target.value })}
        />
        {nameError ? (
          <p className="field-error" role="alert">
            {WORKER_NAME_REQUIRED}
          </p>
        ) : null}
      </div>
      <div className="field">
        <label htmlFor={`worker-duty-${worker.key}`}>角色</label>
        <Input
          id={`worker-duty-${worker.key}`}
          name={`worker-duty-${worker.key}`}
          value={worker.duty}
          placeholder={WORKER_DUTY_HINT}
          onChange={(event) => onChange({ duty: event.target.value })}
        />
      </div>
      <ModelPicker
        name={`worker-model-${worker.key}`}
        model={worker.model}
        onChange={(model) => onChange({ model })}
      />
      <Button type="button" variant="outline" onClick={onRemove}>
        移除
      </Button>
    </fieldset>
  );
}

function WizardNav({
  onBack,
  nextLabel = "下一步",
}: {
  onBack?: () => void;
  nextLabel?: string;
}) {
  return (
    <div className="wizard-nav">
      {onBack ? (
        <Button type="button" variant="outline" onClick={onBack}>
          上一步
        </Button>
      ) : null}
      <Button type="submit">{nextLabel}</Button>
    </div>
  );
}
