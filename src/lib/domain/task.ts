import { STATUS, TASK_LABEL } from "../ui-terms";
import type { Task, TaskStatus } from "./types";

export const STATUS_LABEL: Record<TaskStatus, string> = {
  draft: STATUS.draft,
  active: STATUS.active,
  pending_auth: STATUS.pending_auth,
  blocked: STATUS.blocked,
  pending_review: STATUS.pending_review,
  done: STATUS.done,
};

export const TASK_FIELDS = [
  { key: "goal", label: TASK_LABEL.goal },
  { key: "role", label: TASK_LABEL.role },
  { key: "ownerId", label: TASK_LABEL.ownerId },
  { key: "artifact", label: TASK_LABEL.artifact },
  { key: "agentId", label: TASK_LABEL.agentId },
] as const;

export type TaskFieldKey = (typeof TASK_FIELDS)[number]["key"];

export function missingTaskFields(task: Pick<Task, TaskFieldKey>): string[] {
  return TASK_FIELDS.filter((field) => {
    const value = task[field.key];
    return typeof value !== "string" || value.trim().length === 0;
  }).map((field) => field.label);
}

/** Fail-fast: an incomplete task must not enter 进行中. */
export function assertTaskReady(task: Pick<Task, TaskFieldKey>): string[] {
  return missingTaskFields(task);
}
