import type { CheckError, ModelBinding } from "./project";

/**
 * v0 domain types for the command console.
 *
 * This folder is the place to grow User, Agent, Task, and Session.
 * The names below match what the three pages already show. They are
 * not a backend contract. Replace them when the domain spec lands.
 *
 * Task 五项 (required before a draft can become 进行中):
 * 目标、角色、负责人、输出物、执行 Agent.
 */

export type Id = string;

export interface User {
  id: Id;
  name: string;
}

export const ROLES = ["研究", "执行", "审阅", "协调"] as const;
export type Role = (typeof ROLES)[number];

export interface Agent {
  id: Id;
  name: string;
  role: Role;
  /** Free-text duty. The chip still uses `role` when duty is empty. */
  duty?: string;
  projectId?: Id;
  projectRole?: "lead" | "worker" | "watchdog";
  model?: ModelBinding;
  /** Required for workers. Always the project's leadAgentId. */
  reportsTo?: Id;
  /** lead and watchdog true. Workers are fixed false. */
  canTalkToUser?: boolean;
  runtime?: "ready" | "blocked";
  /** Set when a model switch fails. The current model stays; this is the rejected one. */
  modelSwitchAttempt?: {
    provider: string;
    modelId: string;
    channel: ModelBinding["channel"];
    credentialRef: string;
    checkError: CheckError | null;
  } | null;
}

export const ARTIFACTS = ["纪要", "方案", "数据表", "评审意见"] as const;
export type ArtifactKind = (typeof ARTIFACTS)[number];

/** Frozen status copy lives next to these values in `task.ts`. */
export type TaskStatus =
  | "draft"
  | "active"
  | "pending_auth"
  | "blocked"
  | "pending_review"
  | "done";

export interface Task {
  id: Id;
  goal: string;
  role: Role | "";
  ownerId: Id | "";
  artifact: ArtifactKind | "";
  agentId: Id | "";
  status: TaskStatus;
  updatedAt: string;
  /** Parallel work. Marked with a 1px dashed rail, never a filled row. */
  parallel: boolean;
  projectId: Id;
  /** Last report timestamp. Progress uses this, then updatedAt. */
  lastReportAt?: string;
  /** 不做什么. Drift fires when a report contains this text. */
  outOfScope?: string;
  driftMarked?: boolean;
  /** Shown on a blocked task after a model call fails. */
  blockReason?: string;
  /** Full report text written back for the lead. */
  reportBody?: string;
  /** Optional 完成标准. The prompt uses a fixed line when this is empty. */
  acceptance?: string;
  /** Set while an api_key call is waiting. Cleared when the call settles. Not a redispatch. */
  modelRun?: "pending";
  runNonce?: number;
}

export type Risk = "low" | "medium" | "high";

export type AuthState = "pending" | "approved" | "rejected" | "scope_changed";

export interface AuthRequest {
  id: Id;
  title: string;
  summary: string;
  risk: Risk;
  requesterId: Id;
  taskId: Id;
  createdAt: string;
  state: AuthState;
  scope: string;
  /** Shown in the high-risk confirm dialog. */
  impact: string;
  projectId: Id;
  /** Outbound monitor fires on pending items whose action is send. */
  actionType: "send" | "merge" | "push" | "other";
}

export interface Session {
  id: Id;
  title: string;
  taskId: Id;
  projectId: Id;
  updatedAt: string;
  unread: boolean;
  preview: string;
  /** Lead inbox receives Watchdog notices and forwarded requests. */
  channel?: "lead" | "work";
}

interface MessageBase {
  id: Id;
  sessionId: Id;
  role: Role | "负责人" | "Watchdog";
  authorName: string;
  at: string;
  /** True only for a message inserted after the first paint. */
  fresh?: boolean;
}

export type SessionMessage =
  | (MessageBase & {
      kind: "note";
      body: string;
      source?: { label: string; taskId?: string };
    })
  | (MessageBase & {
      kind: "directive";
      body: string;
    })
  | (MessageBase & {
      kind: "report";
      conclusion: string;
      points: string[];
      source: { label: string };
      needsAuthId?: Id;
    });
