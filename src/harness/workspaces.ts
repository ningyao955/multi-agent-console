import { mkdir } from "node:fs/promises";
import path from "node:path";

const SAFE_TASK_ID = /[^a-zA-Z0-9._-]/g;

export function sanitizeTaskWorkspaceId(taskId: string): string {
  const cleaned = taskId.replace(SAFE_TASK_ID, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "task-default";
  }
  return cleaned;
}

export function taskWorkspacePath(dataDir: string, taskId: string): string {
  return path.join(path.resolve(dataDir), "workspaces", sanitizeTaskWorkspaceId(taskId));
}

export async function ensureTaskWorkspace(dataDir: string, taskId: string): Promise<string> {
  const dir = taskWorkspacePath(dataDir, taskId);
  await mkdir(dir, { recursive: true });
  return dir;
}
