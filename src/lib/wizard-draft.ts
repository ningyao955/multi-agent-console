import { useSyncExternalStore } from "react";
import {
  DEFAULT_CHECK_INTERVAL,
  defaultMonitors,
  type Escalation,
  type ModelBinding,
  type MonitorConfig,
  type MonitorType,
  type ResumeMap,
} from "@/lib/domain/project";
import { SEED_CHECKED_AT } from "@/lib/providers";
import { LEAD } from "@/lib/ui-terms";

export interface BotForm {
  key: string;
  name: string;
  duty: string;
  model: ModelBinding;
}

export interface WizardDraft {
  step: 1 | 2 | 3 | 4 | 5;
  maxStep: number;
  step4Passed: boolean;
  name: string;
  goal: string;
  leadName: string;
  leadDuty: string;
  leadModel: ModelBinding;
  workers: BotForm[];
  watchdogEnabled: boolean;
  watchdogModel: ModelBinding;
  watchdogModelTouched: boolean;
  checkInterval: string;
  escalation: Escalation;
  monitors: MonitorConfig[];
  resume: ResumeMap;
  attempted: boolean;
}

export const WORKER_TEMPLATES = [
  { name: "调研", duty: "调研" },
  { name: "写作", duty: "写作" },
  { name: "代码", duty: "代码" },
  { name: "视觉", duty: "视觉" },
  { name: "质检", duty: "质检" },
  { name: "市场", duty: "市场" },
] as const;

function readyModel(): ModelBinding {
  return {
    provider: "deepseek",
    modelId: "deepseek-flash",
    channel: "api_key",
    credentialRef: "key:deepseek",
    availability: "missing_key",
    checkedAt: SEED_CHECKED_AT,
    checkError: null,
  };
}

export function createInitialDraft(): WizardDraft {
  const model = readyModel();
  return {
    step: 1,
    maxStep: 1,
    step4Passed: false,
    name: "",
    goal: "",
    leadName: LEAD,
    leadDuty: "统一对接用户，分派任务并复核产出。",
    leadModel: model,
    workers: [],
    watchdogEnabled: true,
    watchdogModel: model,
    watchdogModelTouched: false,
    checkInterval: DEFAULT_CHECK_INTERVAL,
    escalation: "both",
    monitors: defaultMonitors(),
    resume: {},
    attempted: false,
  };
}

const serverDraft = createInitialDraft();
let current: WizardDraft = serverDraft;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function getWizardDraft(): WizardDraft {
  return current;
}

export function getServerWizardDraft(): WizardDraft {
  return serverDraft;
}

export function subscribeWizard(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function updateWizardDraft(patch: Partial<WizardDraft> | ((draft: WizardDraft) => WizardDraft)) {
  const next = typeof patch === "function" ? patch(current) : { ...current, ...patch };
  if (next === current) return;
  current = next;
  emit();
}

export function resetWizardDraft() {
  current = createInitialDraft();
  emit();
}

export function useWizardDraft() {
  return useSyncExternalStore(subscribeWizard, getWizardDraft, getServerWizardDraft);
}

export function monitorByType(monitors: MonitorConfig[], type: MonitorType) {
  return monitors.find((monitor) => monitor.type === type);
}
