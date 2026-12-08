import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { TaskWorkspaceInfo } from "@/lib/harness/protocol";

const execFileAsync = promisify(execFile);
const SAFE_TASK_ID = /[^a-zA-Z0-9._-]/g;
const SAFE_BRANCH_PART = /[^a-zA-Z0-9._/-]/g;
const GIT_LOCK_ERROR_RE = /(?:\.lock|unable to create.*lock|cannot lock ref|another git process|index\.lock)/i;

const repoWorktreeQueues = new Map<string, Promise<void>>();
const indexWriteQueues = new Map<string, Promise<void>>();

function normalizeLockKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function enqueueByKey<T>(
  queues: Map<string, Promise<void>>,
  rawKey: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = normalizeLockKey(rawKey);
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.finally(() => {
    if (queues.get(key) === tail) {
      queues.delete(key);
    }
  });
  return run;
}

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

export function taskBranchName(taskId: string, prefix = "yishitang/task"): string {
  const safePrefix = prefix.replace(SAFE_BRANCH_PART, "-").replace(/^\/+|\/+$/g, "") || "yishitang/task";
  const safeTask = sanitizeTaskWorkspaceId(taskId).replace(/\.+/g, "-").replace(/^-+|-+$/g, "") || "default";
  return `${safePrefix}-${safeTask}`;
}

async function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: 20_000,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: String(err.stdout ?? "").trim(),
      stderr: String(err.stderr ?? err.message ?? "").trim(),
    };
  }
}

export async function runGitWithLockRetry(
  cwd: string,
  args: string[],
  maxAttempts = 4,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  let lastResult = await runGit(cwd, args);
  for (let attempt = 1; attempt < maxAttempts && !lastResult.ok; attempt += 1) {
    if (!GIT_LOCK_ERROR_RE.test(lastResult.stderr)) {
      break;
    }
    const delayMs = 120 * attempt + Math.floor(Math.random() * 80);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    lastResult = await runGit(cwd, args);
  }
  return lastResult;
}

function workspacesIndexPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "workspaces", ".index.json");
}

async function readWorkspaceIndex(dataDir: string): Promise<Record<string, TaskWorkspaceInfo>> {
  try {
    const raw = await readFile(workspacesIndexPath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, TaskWorkspaceInfo>;
  } catch {
    return {};
  }
}

async function writeWorkspaceIndex(
  dataDir: string,
  index: Record<string, TaskWorkspaceInfo>,
): Promise<void> {
  const target = workspacesIndexPath(dataDir);
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(index, null, 2), "utf8");
  await rename(tmp, target);
}

async function mutateWorkspaceIndex(
  dataDir: string,
  updater: (index: Record<string, TaskWorkspaceInfo>) => void,
): Promise<Record<string, TaskWorkspaceInfo>> {
  return enqueueByKey(indexWriteQueues, dataDir, async () => {
    const index = await readWorkspaceIndex(dataDir);
    updater(index);
    await writeWorkspaceIndex(dataDir, index);
    return index;
  });
}

async function detectGitRepo(
  candidateDir: string | undefined,
): Promise<{ repoRoot: string; headCommit: string } | null> {
  if (!candidateDir) return null;
  const resolved = path.resolve(candidateDir);
  if (!existsSync(resolved)) return null;
  const top = await runGitWithLockRetry(resolved, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) return null;
  const head = await runGitWithLockRetry(top.stdout, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok || !head.stdout) return null;
  return { repoRoot: path.resolve(top.stdout), headCommit: head.stdout };
}

export async function ensureTaskWorkspace(dataDir: string, taskId: string): Promise<string> {
  const dir = taskWorkspacePath(dataDir, taskId);
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function prepareTaskWorkspace(options: {
  dataDir: string;
  taskId: string;
  sourceWorkspaceRoot?: string;
  branchPrefix?: string;
}): Promise<TaskWorkspaceInfo> {
  const dir = taskWorkspacePath(options.dataDir, options.taskId);
  const workspacesParent = path.dirname(dir);
  await mkdir(workspacesParent, { recursive: true });

  const repo = await detectGitRepo(options.sourceWorkspaceRoot);
  const now = new Date().toISOString();

  if (repo) {
    // Serialize git worktree creation per repository so concurrent DAG tasks
    // never race on shared .git/config.lock, packed-refs.lock, or worktree refs.
    const created = await enqueueByKey(repoWorktreeQueues, repo.repoRoot, async () => {
      const existingIndex = await readWorkspaceIndex(options.dataDir);
      const branch = taskBranchName(options.taskId, options.branchPrefix);
      const gitMarker = path.join(dir, ".git");

      if (existsSync(gitMarker)) {
        const currentBranch = await runGitWithLockRetry(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
        const existing: TaskWorkspaceInfo = {
          taskId: options.taskId,
          workspaceDir: dir,
          mode: "git_worktree",
          repoRoot: repo.repoRoot,
          branchName: currentBranch.ok && currentBranch.stdout ? currentBranch.stdout : branch,
          baseCommit: existingIndex[options.taskId]?.baseCommit ?? repo.headCommit,
          createdAt: existingIndex[options.taskId]?.createdAt ?? now,
        };
        await mutateWorkspaceIndex(options.dataDir, (idx) => {
          idx[options.taskId] = existing;
        });
        return existing;
      }

      if (!existsSync(dir)) {
        const branchExists = await runGitWithLockRetry(repo.repoRoot, [
          "show-ref",
          "--verify",
          "--quiet",
          `refs/heads/${branch}`,
        ]);
        const addArgs = branchExists.ok
          ? ["worktree", "add", dir, branch]
          : ["worktree", "add", "-b", branch, dir, "HEAD"];
        const added = await runGitWithLockRetry(repo.repoRoot, addArgs);
        if (added.ok && existsSync(dir)) {
          const info: TaskWorkspaceInfo = {
            taskId: options.taskId,
            workspaceDir: dir,
            mode: "git_worktree",
            repoRoot: repo.repoRoot,
            branchName: branch,
            baseCommit: repo.headCommit,
            createdAt: now,
          };
          await mutateWorkspaceIndex(options.dataDir, (idx) => {
            idx[options.taskId] = info;
          });
          return info;
        }
      }
      return null;
    });

    if (created) return created;
  }

  await mkdir(dir, { recursive: true });
  const existingIndex = await readWorkspaceIndex(options.dataDir);
  const fallback: TaskWorkspaceInfo = {
    taskId: options.taskId,
    workspaceDir: dir,
    mode: "directory",
    createdAt: existingIndex[options.taskId]?.createdAt ?? now,
  };
  await mutateWorkspaceIndex(options.dataDir, (idx) => {
    idx[options.taskId] = fallback;
  });
  return fallback;
}

export async function listTaskWorkspaces(dataDir: string): Promise<TaskWorkspaceInfo[]> {
  const index = await readWorkspaceIndex(dataDir);
  const alive: TaskWorkspaceInfo[] = [];
  for (const entry of Object.values(index)) {
    if (existsSync(entry.workspaceDir)) {
      alive.push(entry);
    }
  }
  return alive.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function removeTaskWorkspace(
  dataDir: string,
  taskId: string,
): Promise<{ removed: boolean; workspace?: TaskWorkspaceInfo }> {
  const index = await readWorkspaceIndex(dataDir);
  const entry = index[taskId];
  const targetDir = entry?.workspaceDir ?? taskWorkspacePath(dataDir, taskId);
  const workspacesRoot = path.resolve(dataDir, "workspaces");
  const resolvedTarget = path.resolve(targetDir);

  // Never allow removing anything outside <dataDir>/workspaces.
  if (
    resolvedTarget === workspacesRoot ||
    !resolvedTarget.startsWith(`${workspacesRoot}${path.sep}`)
  ) {
    return { removed: false };
  }

  let removed = false;
  if (entry?.mode === "git_worktree" && entry.repoRoot && existsSync(entry.repoRoot)) {
    const repoRoot = entry.repoRoot;
    await enqueueByKey(repoWorktreeQueues, repoRoot, async () => {
      const res = await runGitWithLockRetry(repoRoot, ["worktree", "remove", "--force", resolvedTarget]);
      if (res.ok) removed = true;
      await runGitWithLockRetry(repoRoot, ["worktree", "prune"]);
    });
  }

  if (existsSync(resolvedTarget)) {
    await rm(resolvedTarget, { recursive: true, force: true });
    removed = true;
  }

  if (entry) {
    await mutateWorkspaceIndex(dataDir, (idx) => {
      delete idx[taskId];
    });
  }

  return { removed, workspace: entry };
}
