import type {
  Agent,
  AuthRequest,
  AuthState,
  AuthorizationEnvelope,
  PermissionMode,
  Risk,
  StructuredQuestion,
} from "@/lib/domain/types";
import type { InvokeError, TokenUsage } from "@/lib/providers/types";

/**
 * Browser-safe harness protocol definitions shared between the Next.js UI
 * and the local 127.0.0.1 Node harness runtime. Must never import node:* modules.
 */

export const DEFAULT_HARNESS_PORT = 3141;
export const DEFAULT_HARNESS_URL = `http://127.0.0.1:${DEFAULT_HARNESS_PORT}`;

export type ToolName =
  | "read_file"
  | "list_dir"
  | "write_file"
  | "edit_file"
  | "run_command"
  | "web_fetch"
  | "github_api"
  | "delegate_task"
  | "dispatch_parallel_plan"
  | "merge_dag_branches"
  | "ask_user_question"
  | "budget_override";

export type HarnessStatus = "checking" | "connected" | "offline" | "web_only";

export type HarnessItemKind =
  | "user_message"
  | "assistant_message"
  | "tool_call"
  | "tool_result"
  | "delegation"
  | "worker_report"
  | "status";

export type HarnessItemStatus = "running" | "completed" | "failed" | "paused" | "resumed";

export interface HarnessEventBase {
  seq: number;
  id: string;
  sessionId: string;
  turnId: string;
  projectId: string;
  agentId: string;
  taskId?: string;
  at: string;
}

export interface ItemStartedEvent extends HarnessEventBase {
  type: "item.started";
  itemKind: HarnessItemKind;
  status?: HarnessItemStatus;
  toolName?: ToolName;
  toolCallId?: string;
  summary: string;
  payload?: Record<string, unknown>;
}

export interface RequestOpenedEvent extends HarnessEventBase {
  type: "request.opened";
  requestId: string;
  toolName: ToolName;
  toolCallId: string;
  risk: Risk;
  actionType: AuthRequest["actionType"];
  title: string;
  summary: string;
  scope: string;
  impact: string;
  argsPreview: Record<string, unknown>;
  structuredQuestion?: StructuredQuestion;
}

export interface RequestResolvedEvent extends HarnessEventBase {
  type: "request.resolved";
  requestId: string;
  decision: Exclude<AuthState, "pending">;
  scope?: string;
  selectedOptionId?: string;
  answerText?: string;
  resolvedBy: "user" | "policy";
}

export type TurnOutcome = "completed" | "rejected" | "failed" | "cancelled";

export interface TurnCompletedEvent extends HarnessEventBase {
  type: "turn.completed";
  outcome: TurnOutcome;
  finalText?: string;
  usage: TokenUsage | null;
  error?: InvokeError;
}

export type HarnessEvent =
  | ItemStartedEvent
  | RequestOpenedEvent
  | RequestResolvedEvent
  | TurnCompletedEvent;

export type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
export type HarnessEventInput = DistributiveOmit<HarnessEvent, "seq">;

export interface HarnessWorkerSpec {
  id: string;
  name: string;
  role: Agent["role"];
  duty?: string;
  projectRole: "worker";
  reportsTo: string;
  canTalkToUser: false;
  permissionMode?: PermissionMode;
  model: {
    provider: string;
    modelId: string;
    channel: "api_key" | "cli";
    credentialRef: string;
  };
}

export interface HarnessAgentSpec {
  id: string;
  name: string;
  role: Agent["role"];
  duty?: string;
  projectRole: "lead" | "worker" | "watchdog";
  reportsTo?: string;
  canTalkToUser?: boolean;
  permissionMode?: PermissionMode;
  model: {
    provider: string;
    modelId: string;
    channel: "api_key" | "cli";
    credentialRef: string;
  };
}

export interface HarnessHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface StartTurnRequest {
  projectId: string;
  sessionId: string;
  taskId?: string;
  agent: HarnessAgentSpec;
  workers?: HarnessWorkerSpec[];
  userText: string;
  systemPrompt?: string;
  history?: HarnessHistoryMessage[];
  permissionMode?: PermissionMode;
  workspaceDir?: string;
  maxSteps?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface StartTurnResponse {
  turnId: string;
  sessionId: string;
  status: "running";
  permissionMode: PermissionMode;
}

export interface ResolveRequestBody {
  decision: Exclude<AuthState, "pending">;
  scope?: string;
  selectedOptionId?: string;
  answerText?: string;
}

export interface PendingApprovalItem {
  requestId: string;
  sessionId: string;
  turnId: string;
  projectId: string;
  agentId: string;
  taskId?: string;
  toolName: ToolName;
  toolCallId: string;
  risk: Risk;
  actionType: AuthRequest["actionType"];
  title: string;
  summary: string;
  scope: string;
  impact: string;
  argsPreview: Record<string, unknown>;
  structuredQuestion?: StructuredQuestion;
  createdAt: string;
}

export interface HarnessTurnSummary {
  turnId: string;
  sessionId: string;
  projectId: string;
  agentId: string;
  taskId?: string;
  status: "running" | "paused" | "awaiting_approval" | "completed" | "rejected" | "failed" | "cancelled";
  permissionMode: PermissionMode;
  startedAt: string;
  updatedAt: string;
}

export interface HarnessHealth {
  ok: true;
  service: "yishitang-harness";
  version: string;
  authRequired?: boolean;
  authenticated?: boolean;
  workspaceRoot: string;
  dataDir: string;
  activeTurns: number;
  pendingRequests: number;
  externalWatchdog?: ExternalWatchdogStatus;
}

export type IntakeMode = "observe" | "auto";
export type IntakeSource = "github_issue" | "github_comment" | "github_pr" | "user_paste";
export type IntakeDecision = "accept" | "ignore" | "would_accept" | "followup_direct";

export interface IntakePolicy {
  mode: IntakeMode;
  policyVersion: string;
  allowedAuthors: string[];
  allowedRepos: string[];
  ignoreAuthors: string[];
  ignoreLabels: string[];
  triggerKeywords: string[];
  defaultMaxStep: string;
}

export interface IntakeEventInput {
  projectId: string;
  source: IntakeSource;
  threadKey: string;
  repo?: string;
  author: string;
  title: string;
  body: string;
  labels?: string[];
}

export interface ThreadRouteEntry {
  threadKey: string;
  projectId: string;
  taskId: string;
  sessionId: string;
  policyVersion: string;
  createdAt: string;
}

export interface IntakeLogEntry {
  id: string;
  at: string;
  event: IntakeEventInput;
  decision: IntakeDecision;
  reason: string;
  policyVersion: string;
  taskId?: string;
  sessionId?: string;
  authorizationEnvelope?: AuthorizationEnvelope;
}

export interface IntakeProcessResult {
  decision: IntakeDecision;
  reason: string;
  policyVersion: string;
  route?: ThreadRouteEntry;
  authorizationEnvelope?: AuthorizationEnvelope;
  entry: IntakeLogEntry;
}

export interface ExternalWatchdogIncident {
  id: string;
  at: string;
  kind: "process_exit" | "health_failed" | "turn_stalled" | "restarted";
  detail: string;
  turnId?: string;
  restartCount?: number;
}

export interface ExternalWatchdogStatus {
  active: boolean;
  supervisorPid?: number;
  harnessPid?: number;
  state: "healthy" | "restarting" | "degraded" | "standalone";
  restartCount: number;
  lastCheckAt?: string;
  lastIncident?: ExternalWatchdogIncident | null;
}

export interface TaskWorkspaceInfo {
  taskId: string;
  workspaceDir: string;
  mode: "git_worktree" | "directory";
  repoRoot?: string;
  branchName?: string;
  baseCommit?: string;
  createdAt: string;
}

export interface GitHubPollerConfig {
  enabled: boolean;
  projectId: string;
  repos: string[];
  intervalSeconds: number;
  includeIssues: boolean;
  includePullRequests: boolean;
  includeComments: boolean;
}

export interface GitHubPollerStatus {
  config: GitHubPollerConfig;
  running: boolean;
  tokenPresent: boolean;
  tokenTail: string | null;
  lastPollAt?: string;
  lastSuccessAt?: string;
  lastError?: string | null;
  totalPolls: number;
  processedCount: number;
  lastBatchCount: number;
}

export interface GitHubPollRunResult {
  polledAt: string;
  reposChecked: number;
  fetchedItems: number;
  processedItems: number;
  acceptedCount: number;
  observedCount: number;
  followupCount: number;
  ignoredCount: number;
  errors: string[];
  status: GitHubPollerStatus;
}

export function resolveEffectivePermissionMode(
  sessionMode?: PermissionMode,
  agentMode?: PermissionMode,
  inheritedMode?: PermissionMode,
): PermissionMode {
  return sessionMode ?? inheritedMode ?? agentMode ?? "ask";
}

export interface StorageMeta {
  schemaVersion: 1;
  importedLegacyAt?: string;
  lastSavedAt?: string;
}

export interface HarnessStateResponse {
  exists: boolean;
  state: unknown | null;
  meta: StorageMeta | null;
  dataDir: string;
}

export type HarnessKeyTailMap = Record<string, { present: boolean; tail: string | null }>;

export interface LegacyImportResult {
  ok: true;
  importedState: boolean;
  importedProjects: number;
  importedTasks: number;
  importedSessions: number;
  importedKeyCount: number;
  importedAt: string;
}

/* ==========================================================================
   Super-Agent v2 Protocols: Budget, Compaction, Memory, DAG, CI Healer, Sandbox
   ========================================================================== */

export interface BudgetPolicy {
  enabled: boolean;
  maxTokensPerTurn: number;
  maxTokensPerTask: number;
  maxTokensPerDay: number;
  compactionThresholdTokens: number;
  maxInlineToolChars: number;
}

export interface BudgetSnapshot {
  projectId: string;
  policy: BudgetPolicy;
  dateKey: string;
  dailyTokensUsed: number;
  taskTokensUsed: Record<string, number>;
  compactionCount: number;
  archivedArtifactsCount: number;
  updatedAt?: string;
}

export type MemoryKind = "rule" | "preference" | "pitfall" | "architecture";
export type MemorySource = "manual" | "auto_approval_feedback" | "auto_task_review";

export interface MemoryEntry {
  id: string;
  projectId: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  source: MemorySource;
  createdAt: string;
  updatedAt: string;
  useCount: number;
  lastUsedAt?: string;
}

export interface CreateMemoryInput {
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
  source?: MemorySource;
}

export interface DagNodeSpec {
  id: string;
  title: string;
  workerId: string;
  goal: string;
  outOfScope?: string;
  artifact?: string;
  dependsOn?: string[];
  isolateBranch?: boolean;
}

export interface DagPlanInput {
  projectId: string;
  sessionId: string;
  taskId?: string;
  title: string;
  maxConcurrency?: number;
  autoMerge?: boolean;
  nodes: DagNodeSpec[];
}

export type DagNodeStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped"
  | "cancelled";

export interface DagNodeState {
  id: string;
  title: string;
  workerId: string;
  workerName?: string;
  dependsOn: string[];
  status: DagNodeStatus;
  workspaceDir?: string;
  workspaceBranch?: string;
  output?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface DagMergeResult {
  attempted: boolean;
  ok: boolean;
  integrationBranch?: string;
  integrationWorkspaceDir?: string;
  mergedBranches: string[];
  conflictBranch?: string;
  conflictFiles?: string[];
  message: string;
}

export interface DagRunState {
  dagId: string;
  projectId: string;
  sessionId: string;
  taskId?: string;
  title: string;
  status: "running" | "completed" | "partial_failed" | "failed" | "cancelled";
  maxConcurrency: number;
  nodes: DagNodeState[];
  mergeResult?: DagMergeResult;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface CiHealerConfig {
  enabled: boolean;
  projectId: string;
  repos: string[];
  intervalSeconds: number;
  maxAutoHealAttempts: number;
  branchAllowlist: string[];
}

export interface CiHealAttemptRecord {
  id: string;
  repo: string;
  runId: number;
  workflowName: string;
  branch: string;
  headSha: string;
  attemptNumber: number;
  maxAttempts: number;
  status: "healing" | "dispatched" | "escalated" | "failed";
  failureSummary: string;
  workspaceDir?: string;
  workspaceBranch?: string;
  at: string;
}

export interface CiHealerStatus {
  config: CiHealerConfig;
  running: boolean;
  tokenPresent: boolean;
  lastPollAt?: string;
  lastError?: string | null;
  totalPolls: number;
  attemptsByBranch: Record<string, number>;
  recentAttempts: CiHealAttemptRecord[];
}

export interface CiHealPollResult {
  polledAt: string;
  reposChecked: number;
  failedRunsFound: number;
  healsTriggered: number;
  escalatedCount: number;
  errors: string[];
  status: CiHealerStatus;
}

export type SandboxMode = "process_hardened" | "docker_container";

export interface SandboxConfig {
  mode: SandboxMode;
  dockerImage: string;
  allowNetwork: boolean;
  memoryLimitMb: number;
  cpuLimit: number;
  pidsLimit: number;
  timeoutMs: number;
}

export interface DockerProbeResult {
  available: boolean;
  version?: string;
  reason?: string;
  checkedAt: string;
}

export interface SandboxStatus {
  config: SandboxConfig;
  docker: DockerProbeResult;
  envAllowlistCount: number;
}
