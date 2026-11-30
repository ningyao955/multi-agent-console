import type { Agent, AuthRequest, SessionMessage, Task } from "@/lib/domain";
import { MARK_DRIFT } from "@/lib/ui-terms";
import {
  hoursSince,
  messageText,
  type CiFailure,
  type MonitorType,
  type Project,
  type RuntimeFault,
} from "@/lib/domain/project";

export interface Finding {
  key: string;
  type: MonitorType;
  message: string;
  subjectId: string;
}

export interface EvalInput {
  tasks: Task[];
  auths: AuthRequest[];
  agents: Agent[];
  sessions: { id: string; taskId: string }[];
  messages: SessionMessage[];
  faults: RuntimeFault[];
  ciFailures: CiFailure[];
  usage: number;
  /** Calls whose provider omitted usage. Does not by itself raise a cost event. */
  usageUnknown?: number;
  now: string;
}

function monitorOf(project: Project, type: MonitorType) {
  return project.monitors.find((item) => item.type === type);
}

/** 「不做什么」 is a list. Split on fullwidth and ASCII commas, semicolons, and newlines. */
export function driftNeedles(outOfScope: string): string[] {
  return outOfScope
    .split(/[；,，;\r\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function taskCorpus(taskId: string, input: EvalInput): string {
  const sessionIds = new Set(
    input.sessions.filter((session) => session.taskId === taskId).map((session) => session.id),
  );
  const fromMessages = input.messages
    .filter((message) => sessionIds.has(message.sessionId))
    .map((message) => messageText(message))
    .join("\n");
  const report = input.tasks.find((task) => task.id === taskId)?.reportBody ?? "";
  return [fromMessages, report].filter((part) => part.length > 0).join("\n");
}

/**
 * Rule layer only. No model calls. Returns nothing when Watchdog is off,
 * because every monitor is defined to be off with it.
 */
export function evaluateMonitors(project: Project, input: EvalInput): Finding[] {
  if (!project.watchdog.enabled) return [];
  const findings: Finding[] = [];
  const tasks = input.tasks.filter((task) => task.projectId === project.id);
  const auths = input.auths.filter((auth) => auth.projectId === project.id);

  const progress = monitorOf(project, "progress");
  if (progress?.enabled) {
    const hours = progress.threshold.hours ?? 2;
    for (const task of tasks) {
      if (task.status !== "active") continue;
      const stamp = task.lastReportAt || task.updatedAt;
      if (hoursSince(stamp, input.now) < hours) continue;
      findings.push({
        key: `progress:${task.id}:${hours}`,
        type: "progress",
        subjectId: task.id,
        message: `任务「${task.goal || "未命名任务"}」已超过 ${hours} 小时没有新回报。`,
      });
    }
  }

  const drift = monitorOf(project, "drift");
  if (drift?.enabled) {
    for (const task of tasks) {
      if (task.driftMarked) {
        findings.push({
          key: `drift:mark:${task.id}`,
          type: "drift",
          subjectId: task.id,
          message: `任务「${task.goal || "未命名任务"}」被${MARK_DRIFT}。`,
        });
        continue;
      }
      const needles = driftNeedles(task.outOfScope ?? "");
      if (needles.length === 0) continue;
      const corpus = taskCorpus(task.id, input);
      const hit = needles.filter((needle) => corpus.includes(needle));
      if (hit.length === 0) continue;
      findings.push({
        key: `drift:text:${task.id}:${hit.join("|")}`,
        type: "drift",
        subjectId: task.id,
        message: `任务「${task.goal || "未命名任务"}」的回报命中了「不做什么」：${hit.join("、")}。`,
      });
    }
  }

  const pending = monitorOf(project, "auth_pending");
  if (pending?.enabled) {
    const hours = pending.threshold.hours ?? 1;
    for (const auth of auths) {
      if (auth.state !== "pending") continue;
      if (hoursSince(auth.createdAt, input.now) < hours) continue;
      findings.push({
        key: `auth_pending:${auth.id}:${hours}`,
        type: "auth_pending",
        subjectId: auth.id,
        message: `授权「${auth.title}」待批已超过 ${hours} 小时。授权状态没有被改动。`,
      });
    }
  }

  const outbound = monitorOf(project, "outbound");
  if (outbound?.enabled) {
    for (const auth of auths) {
      if (auth.state !== "pending" || auth.actionType !== "send") continue;
      findings.push({
        key: `outbound:${auth.id}`,
        type: "outbound",
        subjectId: auth.id,
        message: `出现对外发送待批「${auth.title}」。`,
      });
    }
  }

  const error = monitorOf(project, "error");
  if (error?.enabled) {
    for (const fault of input.faults) {
      if (fault.projectId !== project.id) continue;
      findings.push({
        key: `error:fault:${fault.id}`,
        type: "error",
        subjectId: fault.id,
        message: fault.message,
      });
    }
    for (const agent of input.agents) {
      if (agent.projectId !== project.id || !agent.model) continue;
      const unreachable = agent.model.checkError?.code === "console_unreachable";
      const down =
        agent.runtime === "blocked" || (agent.model.availability !== "ok" && !unreachable);
      if (!down) continue;
      const statusLabel =
        agent.runtime === "blocked" ? "阻塞" : agent.model.availability;
      findings.push({
        key: `error:agent:${agent.id}`,
        type: "error",
        subjectId: agent.id,
        message: `${agent.name} 不可用（${statusLabel}）。模型仍为 ${agent.model.modelId}，没有自动更换。`,
      });
    }
  }

  const ci = monitorOf(project, "ci");
  if (ci?.enabled && ci.threshold.repo) {
    const repo = ci.threshold.repo;
    for (const failure of input.ciFailures) {
      if (failure.projectId !== project.id || failure.repo !== repo) continue;
      findings.push({
        key: `ci:${failure.id}`,
        type: "ci",
        subjectId: failure.id,
        message: `仓库 ${repo} 的 CI 失败。`,
      });
    }
  }

  const cost = monitorOf(project, "cost");
  if (cost?.enabled && cost.threshold.budget && cost.threshold.budget > 0) {
    const budget = cost.threshold.budget;
    const ratio = cost.threshold.budgetRatio ?? 0.8;
    if (input.usage / budget >= ratio) {
      const unknown = input.usageUnknown ?? 0;
      const extra = unknown > 0 ? `另有 ${unknown} 次调用用量未知，实际用量可能更高。` : "";
      findings.push({
        key: `cost:${project.id}:${budget}:${ratio}`,
        type: "cost",
        subjectId: project.id,
        message: `累计用量 ${input.usage} 已达到预算 ${budget} 的 ${Math.round(ratio * 100)}%。${extra}`,
      });
    }
  }

  return findings;
}
