import crypto from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DagMergeResult,
  DagNodeSpec,
  DagNodeState,
  DagPlanInput,
  DagRunState,
} from "@/lib/harness/protocol";
import { prepareTaskWorkspace } from "./workspaces";

const execFileAsync = promisify(execFile);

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

export interface DagValidationResult {
  ok: boolean;
  order: string[];
  error?: string;
}

/**
 * Validates DAG node uniqueness, dependency references, and acyclicity via Kahn's algorithm.
 */
export function validateDagPlan(nodes: DagNodeSpec[]): DagValidationResult {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { ok: false, order: [], error: "并行计划至少需要 1 个子任务节点。" };
  }
  if (nodes.length > 24) {
    return { ok: false, order: [], error: "单次并行计划最多支持 24 个节点。" };
  }

  const byId = new Map<string, DagNodeSpec>();
  for (const node of nodes) {
    const id = String(node.id ?? "").trim();
    if (!id) return { ok: false, order: [], error: "存在缺少 id 的节点。" };
    if (byId.has(id)) return { ok: false, order: [], error: `节点 id 重复：${id}` };
    if (!String(node.workerId ?? "").trim()) {
      return { ok: false, order: [], error: `节点 ${id} 缺少 workerId。` };
    }
    if (!String(node.goal ?? "").trim()) {
      return { ok: false, order: [], error: `节点 ${id} 缺少 goal。` };
    }
    byId.set(id, { ...node, id });
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }

  for (const [id, node] of byId.entries()) {
    const deps = [...new Set((node.dependsOn ?? []).map((d) => String(d).trim()).filter(Boolean))];
    for (const dep of deps) {
      if (dep === id) {
        return { ok: false, order: [], error: `节点 ${id} 不能依赖自身。` };
      }
      if (!byId.has(dep)) {
        return { ok: false, order: [], error: `节点 ${id} 依赖了不存在的前置节点：${dep}` };
      }
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(dep)!.push(id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const nextId of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) queue.push(nextId);
    }
  }

  if (order.length !== byId.size) {
    return { ok: false, order: [], error: "任务依赖图存在循环依赖（Cycle），请拆解为有向无环图。" };
  }

  return { ok: true, order };
}

/**
 * Merges completed worker worktree branches into a dedicated integration branch
 * inside an isolated git worktree so the user's primary checkout is never dirtied.
 */
export async function mergeDagBranches(params: {
  dataDir: string;
  dagId: string;
  repoRoot: string;
  branches: string[];
}): Promise<DagMergeResult> {
  const uniqueBranches = [...new Set(params.branches.map((b) => b.trim()).filter(Boolean))];
  if (uniqueBranches.length === 0) {
    return {
      attempted: false,
      ok: true,
      mergedBranches: [],
      message: "无可合并的独立分支（节点均在目录模式或无新增分支）。",
    };
  }

  const integration = await prepareTaskWorkspace({
    dataDir: params.dataDir,
    taskId: `dag-merge-${params.dagId}`,
    sourceWorkspaceRoot: params.repoRoot,
    branchPrefix: "yishitang/dag",
  });

  if (integration.mode !== "git_worktree" || !integration.branchName) {
    return {
      attempted: false,
      ok: false,
      mergedBranches: [],
      message: "当前主工作区不是有效 Git 仓库，跳过自动分支合并。",
    };
  }

  const mergedBranches: string[] = [];
  for (const branch of uniqueBranches) {
    const merged = await runGit(integration.workspaceDir, [
      "merge",
      "--no-ff",
      "-m",
      `chore(dag): merge ${branch} into ${integration.branchName}`,
      branch,
    ]);
    if (!merged.ok) {
      const diff = await runGit(integration.workspaceDir, [
        "diff",
        "--name-only",
        "--diff-filter=U",
      ]);
      const conflictFiles = diff.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      await runGit(integration.workspaceDir, ["merge", "--abort"]);
      return {
        attempted: true,
        ok: false,
        integrationBranch: integration.branchName,
        integrationWorkspaceDir: integration.workspaceDir,
        mergedBranches,
        conflictBranch: branch,
        conflictFiles,
        message: `合并分支 ${branch} 时检测到冲突（${conflictFiles.join(", ") || merged.stderr || "需人工解决"}），已安全回滚本次合并。`,
      };
    }
    mergedBranches.push(branch);
  }

  return {
    attempted: true,
    ok: true,
    integrationBranch: integration.branchName,
    integrationWorkspaceDir: integration.workspaceDir,
    mergedBranches,
    message: `已自动将 ${mergedBranches.length} 条子弟分支合并至集成分支 ${integration.branchName}。`,
  };
}

export interface DagNodeExecArgs {
  dagId: string;
  node: DagNodeSpec;
  workspaceDir: string;
  workspaceBranch?: string;
  upstreamOutputs: Record<string, string>;
  signal: AbortSignal;
}

export interface DagNodeExecResult {
  ok: boolean;
  output: string;
  error?: string;
  workerName?: string;
}

export interface DagSchedulerOptions {
  dataDir: string;
  workspaceRoot: string;
  onUpdate?: (state: DagRunState) => Promise<void> | void;
}

export interface DagMergeGateInfo {
  dagId: string;
  branches: string[];
  repoRoot: string;
}

export interface DagExecuteOptions {
  /** Optional approval gate invoked before git merge runs when plan.autoMerge is true. */
  beforeMerge?: (info: DagMergeGateInfo) => Promise<{ approved: boolean; reason?: string }>;
}

export class DagScheduler {
  private readonly dataDir: string;
  private readonly workspaceRoot: string;
  private readonly onUpdate?: (state: DagRunState) => Promise<void> | void;
  private readonly runs = new Map<
    string,
    { state: DagRunState; controller: AbortController; repoRoot?: string }
  >();

  constructor(options: DagSchedulerOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.onUpdate = options.onUpdate;
  }

  listRuns(projectId?: string): DagRunState[] {
    return [...this.runs.values()]
      .map((item) => structuredClone(item.state))
      .filter((run) => !projectId || run.projectId === projectId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getRun(dagId: string): DagRunState | null {
    const entry = this.runs.get(dagId);
    return entry ? structuredClone(entry.state) : null;
  }

  cancelRun(dagId: string): DagRunState | null {
    const entry = this.runs.get(dagId);
    if (!entry) return null;
    entry.controller.abort();
    entry.state.status = "cancelled";
    entry.state.updatedAt = new Date().toISOString();
    return structuredClone(entry.state);
  }

  async mergeRun(dagId: string): Promise<DagRunState | null> {
    const entry = this.runs.get(dagId);
    if (!entry) return null;
    const branches = entry.state.nodes
      .filter((n) => n.status === "completed" && typeof n.workspaceBranch === "string" && n.workspaceBranch.trim())
      .map((n) => n.workspaceBranch!.trim());
    const repoRoot = entry.repoRoot ?? this.workspaceRoot;
    entry.state.mergeResult = await mergeDagBranches({
      dataDir: this.dataDir,
      dagId,
      repoRoot,
      branches,
    });
    entry.state.updatedAt = new Date().toISOString();
    if (this.onUpdate) {
      await this.onUpdate(structuredClone(entry.state));
    }
    return structuredClone(entry.state);
  }

  async executePlan(
    plan: DagPlanInput,
    executor: (args: DagNodeExecArgs) => Promise<DagNodeExecResult>,
    externalSignal?: AbortSignal,
    options?: DagExecuteOptions,
  ): Promise<DagRunState> {
    const validation = validateDagPlan(plan.nodes);
    if (!validation.ok) {
      throw new Error(validation.error ?? "无效的并行计划");
    }

    const dagId = `dag-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const maxConcurrency = Math.min(6, Math.max(1, Math.round(plan.maxConcurrency ?? 3)));
    const controller = new AbortController();

    const abortForward = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", abortForward, { once: true });
    }

    const specMap = new Map<string, DagNodeSpec>();
    const nodeStates: DagNodeState[] = plan.nodes.map((n) => {
      const id = n.id.trim();
      const deps = [...new Set((n.dependsOn ?? []).map((d) => d.trim()).filter(Boolean))];
      specMap.set(id, { ...n, id, dependsOn: deps });
      return {
        id,
        title: n.title.trim() || id,
        workerId: n.workerId.trim(),
        dependsOn: deps,
        status: "pending",
      };
    });

    const stateMap = new Map<string, DagNodeState>(nodeStates.map((s) => [s.id, s]));
    const runState: DagRunState = {
      dagId,
      projectId: plan.projectId,
      sessionId: plan.sessionId,
      taskId: plan.taskId,
      title: plan.title.trim() || "并行子弟协作计划",
      status: "running",
      maxConcurrency,
      nodes: nodeStates,
      startedAt: now,
      updatedAt: now,
    };

    this.runs.set(dagId, { state: runState, controller });

    const emitUpdate = async () => {
      runState.updatedAt = new Date().toISOString();
      if (this.onUpdate) {
        await this.onUpdate(structuredClone(runState));
      }
    };

    await emitUpdate();

    let repoRootForMerge: string | undefined;
    const completedBranches: string[] = [];

    try {
      const inFlight = new Set<Promise<void>>();

      const launchNode = (nodeId: string) => {
        const spec = specMap.get(nodeId)!;
        const nodeState = stateMap.get(nodeId)!;
        nodeState.status = "running";
        nodeState.startedAt = new Date().toISOString();

        const promise = (async () => {
          await emitUpdate();
          try {
            let wsDir = this.workspaceRoot;
            let wsBranch: string | undefined;
            if (spec.isolateBranch !== false) {
              const wsInfo = await prepareTaskWorkspace({
                dataDir: this.dataDir,
                taskId: `${dagId}-${spec.id}`,
                sourceWorkspaceRoot: this.workspaceRoot,
              });
              wsDir = wsInfo.workspaceDir;
              wsBranch = wsInfo.branchName;
              if (wsInfo.repoRoot) {
                repoRootForMerge = wsInfo.repoRoot;
                const entry = this.runs.get(dagId);
                if (entry) entry.repoRoot = wsInfo.repoRoot;
              }
            }
            nodeState.workspaceDir = wsDir;
            nodeState.workspaceBranch = wsBranch;

            const upstreamOutputs: Record<string, string> = {};
            for (const depId of nodeState.dependsOn) {
              const dep = stateMap.get(depId);
              if (dep?.output) {
                upstreamOutputs[depId] = dep.output;
              }
            }

            const result = await executor({
              dagId,
              node: spec,
              workspaceDir: wsDir,
              workspaceBranch: wsBranch,
              upstreamOutputs,
              signal: controller.signal,
            });

            if (result.workerName) nodeState.workerName = result.workerName;
            nodeState.finishedAt = new Date().toISOString();

            if (controller.signal.aborted) {
              nodeState.status = "cancelled";
              nodeState.error = "并行计划已中止";
            } else if (result.ok) {
              nodeState.status = "completed";
              nodeState.output = result.output;
              if (wsBranch) completedBranches.push(wsBranch);
            } else {
              nodeState.status = "failed";
              nodeState.output = result.output;
              nodeState.error = result.error || result.output || "子任务执行失败";
            }
          } catch (error) {
            nodeState.finishedAt = new Date().toISOString();
            nodeState.status = controller.signal.aborted ? "cancelled" : "failed";
            nodeState.error = error instanceof Error ? error.message : "节点执行异常";
          }
          await emitUpdate();
        })();

        inFlight.add(promise);
        void promise.finally(() => {
          inFlight.delete(promise);
        });
      };

      while (true) {
        if (controller.signal.aborted) {
          for (const node of nodeStates) {
            if (node.status === "pending") {
              node.status = "cancelled";
              node.finishedAt = new Date().toISOString();
            }
          }
          if (inFlight.size > 0) await Promise.allSettled([...inFlight]);
          break;
        }

        // Propagate skips for nodes whose upstream dependencies failed/skipped/cancelled.
        let skippedAny = false;
        for (const node of nodeStates) {
          if (node.status !== "pending") continue;
          const badDep = node.dependsOn.find((depId) => {
            const depStatus = stateMap.get(depId)?.status;
            return depStatus === "failed" || depStatus === "skipped" || depStatus === "cancelled";
          });
          if (badDep) {
            node.status = "skipped";
            node.error = `前置节点 ${badDep} 未完成，已跳过`;
            node.finishedAt = new Date().toISOString();
            skippedAny = true;
          }
        }
        if (skippedAny) {
          await emitUpdate();
        }

        // Launch all ready pending nodes up to maxConcurrency.
        const ready = nodeStates.filter(
          (node) =>
            node.status === "pending" &&
            node.dependsOn.every((depId) => stateMap.get(depId)?.status === "completed"),
        );

        for (const node of ready) {
          if (inFlight.size >= maxConcurrency) break;
          launchNode(node.id);
        }

        if (inFlight.size === 0) {
          break;
        }
        await Promise.race([...inFlight]);
      }

      const anyFailed = nodeStates.some((n) => n.status === "failed");
      const anyCompleted = nodeStates.some((n) => n.status === "completed");
      if (controller.signal.aborted) {
        runState.status = "cancelled";
      } else if (!anyFailed && nodeStates.every((n) => n.status === "completed")) {
        runState.status = "completed";
      } else if (anyCompleted) {
        runState.status = "partial_failed";
      } else {
        runState.status = "failed";
      }

      if (
        plan.autoMerge === true &&
        !controller.signal.aborted &&
        completedBranches.length > 0 &&
        repoRootForMerge
      ) {
        let canMerge = true;
        let deniedReason = "";
        if (options?.beforeMerge) {
          const gate = await options.beforeMerge({
            dagId,
            branches: [...completedBranches],
            repoRoot: repoRootForMerge,
          });
          canMerge = gate.approved === true;
          deniedReason = gate.reason ?? "";
        }
        if (canMerge) {
          runState.mergeResult = await mergeDagBranches({
            dataDir: this.dataDir,
            dagId,
            repoRoot: repoRootForMerge,
            branches: completedBranches,
          });
        } else {
          runState.mergeResult = {
            attempted: false,
            ok: false,
            mergedBranches: [],
            message:
              deniedReason ||
              `未批准合并，已保留 ${completedBranches.length} 条子弟分支供人工查看：${completedBranches.join(", ")}。`,
          };
        }
      } else if (!controller.signal.aborted && completedBranches.length > 0) {
        runState.mergeResult = {
          attempted: false,
          ok: true,
          mergedBranches: [],
          message: `已关闭自动合并，保留 ${completedBranches.length} 条子弟分支待查验后手动合并：${completedBranches.join(", ")}。`,
        };
      }

      runState.finishedAt = new Date().toISOString();
      await emitUpdate();
      return structuredClone(runState);
    } finally {
      externalSignal?.removeEventListener("abort", abortForward);
    }
  }
}
