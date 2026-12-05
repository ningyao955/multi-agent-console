"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Crown,
  GitFork,
  Minus,
  Plus,
  RotateCcw,
  Shield,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/console/status-chip";
import type { Agent, Alert, AuthRequest, Project, Task } from "@/lib/domain";
import { formatStamp } from "@/lib/format";
import type { DagRunState, HarnessEvent } from "@/lib/harness/protocol";
import {
  AUTH_ENVELOPE_TITLE,
  LEAD,
  PROGRESS_COLLAPSE_LEAVES,
  PROGRESS_EXPAND_ALL,
  RISK,
  STATUS,
  WATCHDOG,
  WORKER,
  displayAgentName,
} from "@/lib/ui-terms";

export type MindRoleRef =
  | { kind: "lead" }
  | { kind: "watchdog" }
  | { kind: "worker"; agentId: string };

type MindTone =
  | "root"
  | "done"
  | "active"
  | "pending_auth"
  | "blocked"
  | "pending_review"
  | "draft"
  | "alert";

interface MindNode {
  id: string;
  level: 0 | 1 | 2 | 3;
  title: string;
  subtitle?: string;
  badge?: string;
  tone: MindTone;
  kind: "project" | "role" | "task" | "auth" | "alert" | "tool";
  roleRef?: MindRoleRef;
  task?: Task;
  auth?: AuthRequest;
  alert?: Alert;
  children: MindNode[];
}

interface PositionedNode {
  node: MindNode;
  x: number;
  y: number;
  w: number;
  h: number;
  collapsed: boolean;
  hiddenDescendantCount: number;
}

interface MindEdge {
  id: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  tone: MindTone;
}

const LEVEL_WIDTH: Record<MindNode["level"], number> = {
  0: 184,
  1: 172,
  2: 224,
  3: 184,
};

const LEVEL_HEIGHT: Record<MindNode["level"], number> = {
  0: 76,
  1: 58,
  2: 68,
  3: 52,
};

const GAP_X = 52;
const GAP_Y = 14;
const PAD_X = 22;
const PAD_Y = 22;

function countDescendants(node: MindNode): number {
  let count = 0;
  for (const child of node.children) {
    count += 1 + countDescendants(child);
  }
  return count;
}

function summarizeRoleTone(tasks: Task[]): MindTone {
  if (tasks.some((task) => task.status === "blocked")) return "blocked";
  if (tasks.some((task) => task.status === "pending_auth")) return "pending_auth";
  if (tasks.some((task) => task.status === "active")) return "active";
  if (tasks.some((task) => task.status === "pending_review")) return "pending_review";
  if (tasks.length > 0 && tasks.every((task) => task.status === "done")) return "done";
  return "draft";
}

function buildMindTree(args: {
  project: Project | undefined;
  lead: Agent | undefined;
  watchdog: Agent | undefined;
  workers: Agent[];
  tasks: Task[];
  auths: AuthRequest[];
  alerts: Alert[];
  harnessEvents: HarnessEvent[];
}): MindNode {
  const { project, lead, watchdog, workers, tasks, auths, alerts, harnessEvents } = args;
  const pendingAuths = auths.filter((item) => item.state === "pending");
  const unreadAlerts = alerts.filter((item) => !item.acknowledged);
  const toolEvents = harnessEvents.filter(
    (event): event is Extract<HarnessEvent, { type: "item.started" }> =>
      event.type === "item.started" && Boolean(event.toolName),
  );

  function buildTaskNode(task: Task): MindNode {
    const taskPendingAuths = pendingAuths.filter((auth) => auth.taskId === task.id);
    const recentTools = toolEvents.filter((evt) => evt.taskId === task.id).slice(-2);
    const children: MindNode[] = [
      ...taskPendingAuths.map<MindNode>((auth) => ({
        id: `auth-${auth.id}`,
        level: 3,
        title: auth.title,
        subtitle: `${RISK[auth.risk]} · 待批阅`,
        badge: RISK[auth.risk],
        tone: auth.risk === "high" ? "blocked" : "pending_auth",
        kind: "auth",
        auth,
        children: [],
      })),
      ...recentTools.map<MindNode>((evt) => ({
        id: `tool-${evt.id}`,
        level: 3,
        title: evt.summary || evt.toolName || "工具步骤",
        subtitle: `${evt.toolName ?? "tool"} · ${formatStamp(evt.at)}`,
        badge: evt.status === "failed" ? "失败" : "执行",
        tone: evt.status === "failed" ? "blocked" : "active",
        kind: "tool",
        children: [],
      })),
    ];

    return {
      id: `task-${task.id}`,
      level: 2,
      title: task.goal || "未命名差事",
      subtitle: `${task.artifact || "差事"} · ${formatStamp(task.updatedAt)}`,
      badge: STATUS[task.status],
      tone: task.status,
      kind: "task",
      task,
      children,
    };
  }

  const assignedAgentIds = new Set<string>();
  const branches: MindNode[] = [];

  if (lead) {
    assignedAgentIds.add(lead.id);
    const leadTasks = tasks.filter((task) => task.agentId === lead.id);
    const leadDone = leadTasks.filter((task) => task.status === "done").length;
    branches.push({
      id: `role-${lead.id}`,
      level: 1,
      title: displayAgentName(lead.name) || LEAD,
      subtitle: LEAD,
      badge: leadTasks.length > 0 ? `${leadDone}/${leadTasks.length}` : "统筹",
      tone: leadTasks.length > 0 ? summarizeRoleTone(leadTasks) : "active",
      kind: "role",
      roleRef: { kind: "lead" },
      children: leadTasks.map(buildTaskNode),
    });
  }

  for (const worker of workers) {
    assignedAgentIds.add(worker.id);
    const workerTasks = tasks.filter((task) => task.agentId === worker.id);
    const workerDone = workerTasks.filter((task) => task.status === "done").length;
    branches.push({
      id: `role-${worker.id}`,
      level: 1,
      title: displayAgentName(worker.name),
      subtitle: worker.role || worker.duty || WORKER,
      badge: workerTasks.length > 0 ? `${workerDone}/${workerTasks.length}` : "待命",
      tone: summarizeRoleTone(workerTasks),
      kind: "role",
      roleRef: { kind: "worker", agentId: worker.id },
      children: workerTasks.map(buildTaskNode),
    });
  }

  const unassignedTasks = tasks.filter((task) => !task.agentId || !assignedAgentIds.has(task.agentId));
  if (unassignedTasks.length > 0) {
    branches.push({
      id: "role-unassigned",
      level: 1,
      title: "待指派",
      subtitle: "草拟差事",
      badge: `${unassignedTasks.length} 项`,
      tone: "draft",
      kind: "role",
      children: unassignedTasks.map(buildTaskNode),
    });
  }

  if (unreadAlerts.length > 0) {
    branches.push({
      id: "role-watchdog-alerts",
      level: 1,
      title: displayAgentName(watchdog?.name) || WATCHDOG,
      subtitle: "巡查警讯",
      badge: `${unreadAlerts.length} 警讯`,
      tone: "alert",
      kind: "role",
      roleRef: { kind: "watchdog" },
      children: unreadAlerts.map<MindNode>((alert) => ({
        id: `alert-${alert.id}`,
        level: 2,
        title: alert.message,
        subtitle: `巡查警讯 · ${formatStamp(alert.createdAt)}`,
        badge: "未确认",
        tone: "alert",
        kind: "alert",
        alert,
        children: [],
      })),
    });
  }

  // Show live/recent parallel DAG orchestration runs right in the Mind Map
  const dagById = new Map<string, DagRunState>();
  for (const evt of harnessEvents) {
    if (evt.type === "item.started" && evt.payload?.dagState) {
      const candidate = evt.payload.dagState as DagRunState;
      if (candidate && typeof candidate.dagId === "string" && Array.isArray(candidate.nodes)) {
        dagById.set(candidate.dagId, candidate);
      }
    }
  }
  for (const dag of [...dagById.values()].slice(-2)) {
    const doneDag = dag.nodes.filter((n) => n.status === "completed").length;
    const dagTone: MindTone =
      dag.status === "completed"
        ? "done"
        : dag.status === "failed" || dag.status === "partial_failed"
          ? "blocked"
          : "active";
    branches.push({
      id: `dag-${dag.dagId}`,
      level: 1,
      title: `并行 DAG · ${dag.title}`,
      subtitle: dag.mergeResult?.integrationBranch
        ? `集成 ${dag.mergeResult.integrationBranch}`
        : `并发上限 ${dag.maxConcurrency}`,
      badge: `${doneDag}/${dag.nodes.length}`,
      tone: dagTone,
      kind: "tool",
      children: dag.nodes.map<MindNode>((node) => ({
        id: `dag-${dag.dagId}-${node.id}`,
        level: 2,
        title: node.title,
        subtitle: [
          node.workerName || node.workerId,
          node.dependsOn.length > 0 ? `依赖: ${node.dependsOn.join(",")}` : "并行起点",
          node.workspaceBranch ? node.workspaceBranch : "",
        ]
          .filter(Boolean)
          .join(" · "),
        badge:
          node.status === "completed"
            ? "办结"
            : node.status === "running"
              ? "并行中"
              : node.status === "failed"
                ? "失败"
                : node.status === "skipped"
                  ? "跳过"
                  : "待命",
        tone:
          node.status === "completed"
            ? "done"
            : node.status === "running"
              ? "active"
              : node.status === "failed"
                ? "blocked"
                : "draft",
        kind: "tool",
        children: [],
      })),
    });
  }

  const doneCount = tasks.filter((task) => task.status === "done").length;

  return {
    id: `root-${project?.id ?? "project"}`,
    level: 0,
    title: project?.name ?? "当前宗门",
    subtitle: project?.goal || "宗门工作总览",
    badge: `${doneCount}/${tasks.length} 办结`,
    tone: "root",
    kind: "project",
    children: branches,
  };
}

function layoutTree(root: MindNode, collapsedIds: ReadonlySet<string>) {
  const heights = new Map<string, number>();

  function measure(node: MindNode): number {
    const visibleChildren = collapsedIds.has(node.id) ? [] : node.children;
    const ownHeight = LEVEL_HEIGHT[node.level];
    if (visibleChildren.length === 0) {
      heights.set(node.id, ownHeight);
      return ownHeight;
    }
    const childTotal =
      visibleChildren.reduce((sum, child) => sum + measure(child), 0) +
      Math.max(0, visibleChildren.length - 1) * GAP_Y;
    const subtreeHeight = Math.max(ownHeight, childTotal);
    heights.set(node.id, subtreeHeight);
    return subtreeHeight;
  }

  const totalHeight = measure(root);
  const nodes: PositionedNode[] = [];
  const edges: MindEdge[] = [];
  let maxX = PAD_X + LEVEL_WIDTH[0];

  function place(node: MindNode, x: number, topY: number): { y: number; h: number } {
    const w = LEVEL_WIDTH[node.level];
    const h = LEVEL_HEIGHT[node.level];
    const subtreeHeight = heights.get(node.id) ?? h;
    const y = topY + (subtreeHeight - h) / 2;
    const collapsed = collapsedIds.has(node.id);
    const visibleChildren = collapsed ? [] : node.children;

    nodes.push({
      node,
      x,
      y,
      w,
      h,
      collapsed,
      hiddenDescendantCount: collapsed ? countDescendants(node) : 0,
    });
    maxX = Math.max(maxX, x + w);

    if (visibleChildren.length > 0) {
      const childTotal =
        visibleChildren.reduce((sum, child) => sum + (heights.get(child.id) ?? LEVEL_HEIGHT[child.level]), 0) +
        (visibleChildren.length - 1) * GAP_Y;
      let cursorY = topY + (subtreeHeight - childTotal) / 2;
      const childX = x + w + GAP_X;

      for (const child of visibleChildren) {
        const chSub = heights.get(child.id) ?? LEVEL_HEIGHT[child.level];
        const placedChild = place(child, childX, cursorY);
        edges.push({
          id: `${node.id}->${child.id}`,
          fromX: x + w,
          fromY: y + h / 2,
          toX: childX,
          toY: placedChild.y + placedChild.h / 2,
          tone: child.tone,
        });
        cursorY += chSub + GAP_Y;
      }
    }

    return { y, h };
  }

  place(root, PAD_X, PAD_Y);

  return {
    nodes,
    edges,
    width: Math.ceil(maxX + PAD_X + 24),
    height: Math.ceil(totalHeight + PAD_Y * 2),
  };
}

function NodeIcon({ node }: { node: MindNode }) {
  if (node.kind === "project") return <GitFork size={13} aria-hidden="true" />;
  if (node.kind === "role") {
    if (node.roleRef?.kind === "lead") return <Crown size={13} aria-hidden="true" />;
    if (node.roleRef?.kind === "watchdog") return <Shield size={13} aria-hidden="true" />;
    return <Bot size={13} aria-hidden="true" />;
  }
  if (node.kind === "auth" || node.kind === "alert") {
    return <AlertTriangle size={13} aria-hidden="true" />;
  }
  if (node.kind === "tool") return <Wrench size={13} aria-hidden="true" />;
  if (node.tone === "done") return <CheckCircle2 size={13} aria-hidden="true" />;
  return <span className={`mm-status-dot is-${node.tone}`} aria-hidden="true" />;
}

export function ProgressMindMap({
  projectId,
  project,
  lead,
  watchdog,
  workers,
  tasks,
  auths,
  alerts,
  harnessEvents,
  onSelectRole,
  onSelectTask,
  onAcknowledgeAlert,
}: {
  projectId: string;
  project: Project | undefined;
  lead: Agent | undefined;
  watchdog: Agent | undefined;
  workers: Agent[];
  tasks: Task[];
  auths: AuthRequest[];
  alerts: Alert[];
  harnessEvents: HarnessEvent[];
  onSelectRole?: (role: MindRoleRef) => void;
  onSelectTask?: (taskId: string) => void;
  onAcknowledgeAlert?: (alertId: string) => void;
}) {
  const [collapsedIds, setCollapsedIds] = useState<string[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(0.92);

  const root = useMemo(
    () =>
      buildMindTree({
        project,
        lead,
        watchdog,
        workers,
        tasks,
        auths,
        alerts,
        harnessEvents,
      }),
    [project, lead, watchdog, workers, tasks, auths, alerts, harnessEvents],
  );

  const collapsedSet = useMemo(() => new Set(collapsedIds), [collapsedIds]);
  const layout = useMemo(() => layoutTree(root, collapsedSet), [root, collapsedSet]);

  const counts = useMemo(() => {
    let done = 0;
    let active = 0;
    let pendingAuth = 0;
    let blocked = 0;
    for (const task of tasks) {
      if (task.status === "done") done += 1;
      else if (task.status === "active" || task.status === "pending_review") active += 1;
      else if (task.status === "pending_auth") pendingAuth += 1;
      else if (task.status === "blocked") blocked += 1;
    }
    const pct = tasks.length > 0 ? Math.round((done / tasks.length) * 100) : 0;
    return { done, active, pendingAuth, blocked, total: tasks.length, pct };
  }, [tasks]);

  const selectedNode = useMemo(
    () => layout.nodes.find((item) => item.node.id === selectedNodeId)?.node ?? null,
    [layout.nodes, selectedNodeId],
  );

  function toggleCollapse(id: string) {
    setCollapsedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  function collapseToBranches() {
    setCollapsedIds(root.children.map((branch) => branch.id));
  }

  function expandAll() {
    setCollapsedIds([]);
  }

  return (
    <div className="mm-wrap" data-testid="progress-mindmap">
      <div className="mm-summary">
        <div className="mm-summary-top">
          <span className="t-xs muted">
            总进度 <strong className="tabular">{counts.done}/{counts.total}</strong> 办结（{counts.pct}%）
          </span>
          <div className="mm-summary-pills">
            {counts.active > 0 ? <span className="mm-stat-pill is-active">进行 {counts.active}</span> : null}
            {counts.pendingAuth > 0 ? (
              <span className="mm-stat-pill is-pending_auth">待批 {counts.pendingAuth}</span>
            ) : null}
            {counts.blocked > 0 ? <span className="mm-stat-pill is-blocked">受阻 {counts.blocked}</span> : null}
          </div>
        </div>
        <div className="mm-progress-track" aria-hidden="true">
          <div className="mm-progress-fill" style={{ width: `${counts.pct}%` }} />
        </div>
      </div>

      <div className="mm-toolbar">
        <div className="mm-toolbar-group">
          <button
            type="button"
            className="mm-tool-btn"
            data-testid="mindmap-expand-all"
            onClick={expandAll}
          >
            {PROGRESS_EXPAND_ALL}
          </button>
          <button
            type="button"
            className="mm-tool-btn"
            data-testid="mindmap-collapse-leaves"
            onClick={collapseToBranches}
          >
            {PROGRESS_COLLAPSE_LEAVES}
          </button>
        </div>
        <div className="mm-toolbar-group" aria-label="缩放思维导图">
          <button
            type="button"
            className="mm-icon-btn"
            aria-label="缩小"
            onClick={() => setZoom((z) => Math.max(0.65, Number((z - 0.1).toFixed(2))))}
          >
            <Minus size={13} aria-hidden="true" />
          </button>
          <span className="t-xs muted tabular">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="mm-icon-btn"
            aria-label="放大"
            onClick={() => setZoom((z) => Math.min(1.25, Number((z + 0.1).toFixed(2))))}
          >
            <Plus size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mm-icon-btn"
            aria-label="重置缩放"
            onClick={() => setZoom(0.92)}
          >
            <RotateCcw size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="mm-canvas-scroll">
        <div
          className="mm-canvas-sizer"
          style={{
            width: Math.ceil(layout.width * zoom),
            height: Math.ceil(layout.height * zoom),
          }}
        >
          <div
            className="mm-stage"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `scale(${zoom})`,
            }}
          >
            <svg
              className="mm-edges"
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              aria-hidden="true"
            >
              {layout.edges.map((edge) => {
                const midX = (edge.fromX + edge.toX) / 2;
                const d = `M ${edge.fromX} ${edge.fromY} C ${midX} ${edge.fromY}, ${midX} ${edge.toY}, ${edge.toX} ${edge.toY}`;
                return (
                  <g key={edge.id} className={`mm-edge is-${edge.tone}`}>
                    <path d={d} />
                    <circle cx={edge.toX} cy={edge.toY} r="2.5" />
                  </g>
                );
              })}
            </svg>

            {layout.nodes.map(({ node, x, y, w, h, collapsed, hiddenDescendantCount }) => {
              const hasChildren = node.children.length > 0;
              const isSelected = selectedNodeId === node.id;
              return (
                <div
                  key={node.id}
                  className={`mm-node is-level-${node.level} is-${node.tone}${isSelected ? " is-selected" : ""}`}
                  style={{ left: x, top: y, width: w, height: h }}
                  data-testid={`mindmap-node-${node.id}`}
                >
                  <button
                    type="button"
                    className="mm-node-btn"
                    onClick={() => setSelectedNodeId(isSelected ? null : node.id)}
                  >
                    <span className="mm-node-top">
                      <span className="mm-node-icon">
                        <NodeIcon node={node} />
                      </span>
                      <strong className="mm-node-title truncate-1">{node.title}</strong>
                      {node.badge ? <span className={`mm-node-badge is-${node.tone}`}>{node.badge}</span> : null}
                    </span>
                    {node.subtitle ? (
                      <span className="mm-node-sub truncate-1">{node.subtitle}</span>
                    ) : null}
                  </button>

                  {hasChildren ? (
                    <button
                      type="button"
                      className="mm-branch-toggle"
                      data-testid={`mindmap-toggle-${node.id}`}
                      aria-label={collapsed ? `展开 ${node.title}` : `收起 ${node.title}`}
                      aria-expanded={!collapsed}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleCollapse(node.id);
                      }}
                    >
                      {collapsed ? `+${hiddenDescendantCount}` : "−"}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {selectedNode ? (
        <div className="mm-inspector" data-testid="mindmap-inspector">
          <div className="mm-inspector-head">
            <strong className="t-sm">{selectedNode.title}</strong>
            {selectedNode.task ? <StatusChip status={selectedNode.task.status} /> : null}
            {selectedNode.auth ? (
              <span className="pending-tag" data-risk={selectedNode.auth.risk}>
                {RISK[selectedNode.auth.risk]}
              </span>
            ) : null}
          </div>

          {selectedNode.task ? (
            <div className="mm-inspector-body">
              <p className="t-xs muted">
                呈交：{selectedNode.task.artifact || "未定"} · 更新：{formatStamp(selectedNode.task.updatedAt)}
              </p>
              {selectedNode.task.authorizationEnvelope ? (
                <p className="t-xs muted">
                  {AUTH_ENVELOPE_TITLE}（{selectedNode.task.authorizationEnvelope.policyVersion}）：
                  {selectedNode.task.authorizationEnvelope.maxStep}
                </p>
              ) : null}
              {selectedNode.task.workspaceBranch ? (
                <p className="t-xs muted mono truncate-1">
                  分支：{selectedNode.task.workspaceBranch}
                  {selectedNode.task.workspaceMode === "git_worktree" ? " (worktree)" : ""}
                </p>
              ) : null}
              {selectedNode.task.workspaceDir ? (
                <p className="t-xs muted mono truncate-1">工作区：{selectedNode.task.workspaceDir}</p>
              ) : null}
              {selectedNode.task.reportBody ? (
                <p className="t-xs">{selectedNode.task.reportBody}</p>
              ) : null}
              <div className="inline-actions">
                <Link
                  href={`/projects/${projectId}/tasks`}
                  className="t-xs"
                  onClick={() => onSelectTask?.(selectedNode.task!.id)}
                >
                  打开差事详情
                </Link>
              </div>
            </div>
          ) : selectedNode.auth ? (
            <div className="mm-inspector-body">
              <p className="t-xs muted">
                {selectedNode.auth.scope} · {selectedNode.auth.impact}
              </p>
              <div className="inline-actions">
                <Link
                  href={`/projects/${projectId}/approvals?focus=${selectedNode.auth.id}`}
                  className="t-xs"
                >
                  前往批阅页处理
                </Link>
              </div>
            </div>
          ) : selectedNode.alert ? (
            <div className="mm-inspector-body">
              <p className="t-xs muted">触发时间：{formatStamp(selectedNode.alert.createdAt)}</p>
              <div className="inline-actions">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => onAcknowledgeAlert?.(selectedNode.alert!.id)}
                >
                  确认警讯
                </Button>
              </div>
            </div>
          ) : selectedNode.roleRef ? (
            <div className="mm-inspector-body">
              <p className="t-xs muted">
                {selectedNode.subtitle} · 关联 {selectedNode.children.length} 项进度节点
              </p>
              <div className="inline-actions">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => onSelectRole?.(selectedNode.roleRef!)}
                >
                  切到此职位
                </Button>
              </div>
            </div>
          ) : (
            <div className="mm-inspector-body">
              <p className="t-xs muted">{selectedNode.subtitle}</p>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
