import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { TaskWorkspaceInfo } from "@/lib/harness/protocol";

const execFileAsync = promisify(execFile);
const SAFE_TASK_ID = /[^a-zA-Z0-9._-]/g;
const SAFE_BRANCH_PART = /[^a-zA-Z0-9._/-]/g;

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
      timeout: 15_000,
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
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(index, null, 2), "utf8");
  await rename(tmp, target);
}

async function detectGitRepo(
  candidateDir: string | undefined,
): Promise<{ repoRoot: string; headCommit: string } | null> {
  if (!candidateDir) return null;
  const resolved = path.resolve(candidateDir);
  if (!existsSync(resolved)) return null;
  const top = await runGit(resolved, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) return null;
  const head = await runGit(top.stdout, ["rev-parse", "--verify", "HEAD"]);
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

  const index = await readWorkspaceIndex(options.dataDir);
  const repo = await detectGitRepo(options.sourceWorkspaceRoot);
  const now = new Date().toISOString();

  if (repo) {
    const branch = taskBranchName(options.taskId, options.branchPrefix);
    const gitMarker = path.join(dir, ".git");

    if (existsSync(gitMarker)) {
      const currentBranch = await runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const existing: TaskWorkspaceInfo = {
        taskId: options.taskId,
        workspaceDir: dir,
        mode: "git_worktree",
        repoRoot: repo.repoRoot,
        branchName: currentBranch.ok && currentBranch.stdout ? currentBranch.stdout : branch,
        baseCommit: index[options.taskId]?.baseCommit ?? repo.headCommit,
        createdAt: index[options.taskId]?.createdAt ?? now,
      };
      index[options.taskId] = existing;
      await writeWorkspaceIndex(options.dataDir, index);
      return existing;
    }

    // If a plain empty or stale directory exists without .git, remove only if empty or skip to plain dir.
    if (!existsSync(dir)) {
      const branchExists = await runGit(repo.repoRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ]);
      const addArgs = branchExists.ok
        ? ["worktree", "add", dir, branch]
        : ["worktree", "add", "-b", branch, dir, "HEAD"];
      const added = await runGit(repo.repoRoot, addArgs);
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
        index[options.taskId] = info;
        await writeWorkspaceIndex(options.dataDir, index);
        return info;
      }
    }
  }

  await mkdir(dir, { recursive: true });
  const fallback: TaskWorkspaceInfo = {
    taskId: options.taskId,
    workspaceDir: dir,
    mode: "directory",
    createdAt: index[options.taskId]?.createdAt ?? now,
  };
  index[options.taskId] = fallback;
  await writeWorkspaceIndex(options.dataDir, index);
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
    const res = await runGit(entry.repoRoot, ["worktree", "remove", "--force", resolvedTarget]);
    if (res.ok) removed = true;
    await runGit(entry.repoRoot, ["worktree", "prune"]);
  }

  if (existsSync(resolvedTarget)) {
    await rm(resolvedTarget, { recursive: true, force: true });
    removed = true;
  }

  if (entry) {
    delete index[taskId];
    await writeWorkspaceIndex(dataDir, index);
  }

  return { removed, workspace: entry };
}
