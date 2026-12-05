"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { assertTaskReady } from "./domain/task";
import type {
  Agent,
  AuthRequest,
  AuthState,
  Session,
  SessionMessage,
  Task,
  User,
} from "./domain";
import {
  agents as seedAgents,
  auths as seedAuths,
  currentUserId,
  demoProject,
  messages as seedMessages,
  sessions as seedSessions,
  tasks as seedTasks,
  users as seedUsers,
} from "./fixtures";
import { loadConsoleEffect, mayPersistConsole, type ConsoleHydrationPhase } from "./console-hydrate";
import { registerMonitorTimers } from "./monitor-timers";
import { fetchCredentialProbe, getProviderAdapter, rememberCredentials } from "./providers";
import { buildTaskRequest, taskSystemPrompt, taskUserContent } from "./providers/prompts";
import {
  cancelHarnessTurn,
  fetchHarnessKeyTails,
  fetchPendingHarnessRequests,
  importLegacyToHarness,
  loadHarnessState,
  pauseHarnessTurn,
  probeHarness,
  resumeHarnessTurn,
  resolveHarnessRequest,
  saveHarnessState,
  startHarnessTurn,
  submitIntakeEvent,
  subscribeHarnessEvents,
} from "./harness/client";
import {
  resolveEffectivePermissionMode,
  type HarnessAgentSpec,
  type HarnessKeyTailMap,
  type HarnessWorkerSpec,
  type IntakeEventInput,
  type IntakeProcessResult,
  type LegacyImportResult,
  type StorageMeta,
} from "./harness/protocol";
import { tasksAwaitingInvoke } from "./project-machine";
import {
  clearAllUserKeys,
  clearUserKey,
  readAllUserKeySecrets,
  userKeyCount,
} from "./user-keys";
import {
  STORAGE_KEY,
  coercePersisted,
  loadPersisted,
  savePersisted,
  snapshotForStorage,
  type PersistedConsole,
} from "./persist";
import { restoreConsole } from "./restore";
import {
  applyProjectAction,
  autoScan,
  dispatchTrace,
  guardDispatch,
  isProjectAction,
  type MachineState,
  type ProjectAction,
} from "./project-machine";

export type TaskFilter =
  | "all"
  | "draft"
  | "active"
  | "pending_auth"
  | "blocked"
  | "pending_review"
  | "done";

export interface ConsoleState extends MachineState {
  users: User[];
  agents: Agent[];
  tasks: Task[];
  auths: AuthRequest[];
  sessions: Session[];
  messages: SessionMessage[];
  currentUserId: string;
  selectedTaskId: string | null;
  editing: Task | null;
  touched: string[];
  submitAttempted: boolean;
  taskFilter: TaskFilter;
  mineOnly: boolean;
  activeOnly: boolean;
  query: string;
  selectedSessionId: string | null;
  selectedMessageId: string | null;
}

type Action =
  | ProjectAction
  | { type: "select-task"; id: string }
  | { type: "start-compose"; projectId: string }
  | { type: "close-drawer" }
  | { type: "patch-editing"; patch: Partial<Task> }
  | { type: "touch"; field: string }
  | { type: "save-draft" }
  | { type: "submit" }
  | { type: "set-filter"; filter: TaskFilter }
  | { type: "toggle-mine" }
  | { type: "toggle-active" }
  | { type: "set-query"; query: string }
  | { type: "clear-filters" }
  | { type: "select-session"; id: string }
  | { type: "select-message"; id: string }
  | {
      type: "resolve-auth";
      id: string;
      decision: Exclude<AuthState, "pending">;
      scope?: string;
    }
  | { type: "hydrate"; snapshot: PersistedConsole };

function emptyTask(now: string, projectId: string): Task {
  return {
    id: "new",
    goal: "",
    role: "",
    ownerId: "",
    artifact: "",
    agentId: "",
    status: "draft",
    updatedAt: now,
    parallel: false,
    projectId,
    outOfScope: "",
    driftMarked: false,
  };
}

const initialState: ConsoleState = {
  users: seedUsers,
  agents: seedAgents,
  tasks: seedTasks,
  auths: seedAuths,
  sessions: seedSessions,
  messages: seedMessages,
  projects: [demoProject],
  alerts: [],
  events: [],
  traces: [],
  watchdogMessages: [],
  faults: [],
  ciFailures: [],
  emittedKeys: [],
  usage: {},
  usageUnknownCalls: {},
  callFailures: {},
  consoleBanner: null,
  monitorResume: {},
  dispatchError: null,
  notice: null,
  currentUserId,
  selectedTaskId: null,
  editing: null,
  touched: [],
  submitAttempted: false,
  taskFilter: "all",
  mineOnly: false,
  activeOnly: false,
  query: "",
  selectedSessionId: seedSessions[0]?.id ?? null,
  selectedMessageId: null,
  harnessStatus: "checking",
  harnessEvents: [],
  activeTurns: {},
};

function persistEditing(state: ConsoleState, task: Task): ConsoleState {
  const tasks =
    task.id === "new" || !state.tasks.some((item) => item.id === task.id)
      ? [task, ...state.tasks.filter((item) => item.id !== task.id)]
      : state.tasks.map((item) => (item.id === task.id ? task : item));
  return {
    ...state,
    tasks,
    editing: task,
    selectedTaskId: task.id,
  };
}

const launchedTasks = new Set<string>();

function reducer(state: ConsoleState, action: Action): ConsoleState {
  if (action.type === "hydrate") {
    return {
      ...restoreConsole(state, action.snapshot),
      editing: null,
      touched: [],
      submitAttempted: false,
    };
  }
  const next = reduce(state, action);
  if (
    action.type === "scan-monitors" ||
    action.type === "scan-quiet" ||
    action.type === "scan-all-quiet"
  ) {
    return next;
  }
  return autoScan(state, next);
}

function reduce(state: ConsoleState, action: Action): ConsoleState {
  if (action.type === "delete-project") {
    const next = applyProjectAction(state, action);
    const taskStillExists = next.tasks.some((item) => item.id === state.selectedTaskId);
    const editingDeleted = state.editing?.projectId === action.projectId;
    const messageStillExists = next.messages.some((item) => item.id === state.selectedMessageId);
    return {
      ...next,
      selectedTaskId: taskStillExists ? state.selectedTaskId : null,
      editing: editingDeleted ? null : state.editing,
      selectedMessageId: messageStillExists ? state.selectedMessageId : null,
    };
  }
  if (action.type === "retry-task") {
    const next = applyProjectAction(state, action);
    const task = next.tasks.find((item) => item.id === action.taskId);
    if (state.editing?.id === action.taskId && task) return { ...next, editing: { ...task } };
    return next;
  }
  if (isProjectAction(action)) return applyProjectAction(state, action);
  switch (action.type) {
    case "select-task": {
      const task = state.tasks.find((item) => item.id === action.id);
      if (!task) return state;
      return {
        ...state,
        selectedTaskId: task.id,
        editing: { ...task },
        touched: [],
        submitAttempted: false,
        dispatchError: null,
      };
    }
    case "start-compose":
      return {
        ...state,
        selectedTaskId: null,
        editing: emptyTask(new Date().toISOString(), action.projectId),
        touched: [],
        submitAttempted: false,
        dispatchError: null,
      };
    case "close-drawer":
      return {
        ...state,
        selectedTaskId: null,
        editing: null,
        touched: [],
        submitAttempted: false,
        dispatchError: null,
      };
    case "patch-editing":
      if (!state.editing) return state;
      return {
        ...state,
        editing: { ...state.editing, ...action.patch },
        dispatchError: null,
      };
    case "touch":
      if (state.touched.includes(action.field)) return state;
      return { ...state, touched: [...state.touched, action.field] };
    case "save-draft": {
      if (!state.editing) return state;
      const now = new Date().toISOString();
      const id =
        state.editing.id === "new" ? `task-${crypto.randomUUID()}` : state.editing.id;
      const existing = state.tasks.find((item) => item.id === id);
      const task: Task = {
        ...state.editing,
        id,
        status: existing && existing.status !== "draft" ? existing.status : "draft",
        updatedAt: now,
      };
      return persistEditing(state, task);
    }
    case "submit": {
      if (!state.editing) return state;
      const editing = state.editing;
      const isNew = editing.id === "new";
      if (!isNew && editing.status !== "draft") return state;
      if (assertTaskReady(editing).length > 0) {
        return { ...state, submitAttempted: true, dispatchError: null };
      }
      const guarded = guardDispatch(state, editing);
      if (!guarded.ok) return guarded.state;
      const now = new Date().toISOString();
      const id = editing.id === "new" ? `task-${crypto.randomUUID()}` : editing.id;
      const executor = state.agents.find((agent) => agent.id === editing.agentId);
      const task: Task = {
        ...editing,
        id,
        status: "active",
        updatedAt: now,
        lastReportAt: now,
        blockReason: undefined,
        modelRun: executor?.model?.channel === "api_key" ? "pending" : undefined,
        runNonce: (editing.runNonce ?? 0) + 1,
      };
      const agentName =
        state.agents.find((agent) => agent.id === task.agentId)?.name ?? "执行 bot";
      const project = state.projects.find((item) => item.id === task.projectId);
      const traced = {
        ...persistEditing(guarded.state, task),
        submitAttempted: false,
        touched: [],
        dispatchError: null,
        traces: project
          ? [...guarded.state.traces, dispatchTrace(project, agentName, now)]
          : guarded.state.traces,
      };
      return traced;
    }
    case "set-filter":
      return { ...state, taskFilter: action.filter };
    case "toggle-mine":
      return { ...state, mineOnly: !state.mineOnly };
    case "toggle-active":
      return { ...state, activeOnly: !state.activeOnly };
    case "set-query":
      return { ...state, query: action.query };
    case "clear-filters":
      return {
        ...state,
        taskFilter: "all",
        mineOnly: false,
        activeOnly: false,
        query: "",
      };
    case "select-session":
      return {
        ...state,
        selectedSessionId: action.id,
        selectedMessageId: null,
        sessions: state.sessions.map((session) =>
          session.id === action.id ? { ...session, unread: false } : session,
        ),
      };
    case "select-message":
      return { ...state, selectedMessageId: action.id };
    case "resolve-auth": {
      const current = state.auths.find((item) => item.id === action.id);
      if (!current || current.state !== "pending") return state;
      const now = new Date().toISOString();
      const auths = state.auths.map((item) =>
        item.id === action.id
          ? {
              ...item,
              state: action.decision,
              scope: action.scope ?? item.scope,
            }
          : item,
      );
      const stillPending = auths.some(
        (item) => item.taskId === current.taskId && item.state === "pending",
      );
      const tasks = state.tasks.map((task) => {
        if (task.id !== current.taskId || stillPending) return task;
        const status =
          action.decision === "approved"
            ? "active"
            : action.decision === "rejected"
              ? "blocked"
              : "draft";
        return { ...task, status, updatedAt: now } as Task;
      });
      const editing =
        state.editing && state.editing.id === current.taskId
          ? (tasks.find((task) => task.id === current.taskId) ?? state.editing)
          : state.editing;
      return { ...state, auths, tasks, editing };
    }
    default:
      return state;
  }
}

interface ConsoleContextValue {
  state: ConsoleState;
  dispatch: (action: Action) => void;
  pendingCount: number;
  hydrated: boolean;
  harnessDataDir: string | null;
  storageMeta: StorageMeta | null;
  legacyImportAvailable: boolean;
  localKeyTails: HarnessKeyTailMap;
  refreshKeyTails: () => Promise<void>;
  importLegacyData: (clearBrowserAfter?: boolean) => Promise<LegacyImportResult | null>;
  sendLeadMessage: (projectId: string, sessionId: string, text: string) => Promise<void>;
  pauseTurn: (turnId: string) => Promise<void>;
  resumeTurn: (turnId: string) => Promise<void>;
  cancelTurn: (turnId: string) => Promise<void>;
  resolveAuth: (
    id: string,
    decision: Exclude<AuthState, "pending">,
    scope?: string,
    answer?: { selectedOptionId?: string; answerText?: string },
  ) => Promise<void>;
  ingestIntakeEvent: (event: IntakeEventInput) => Promise<IntakeProcessResult | null>;
  refreshHarness: () => Promise<void>;
}

function hasLegacyBrowserData(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return Boolean(window.localStorage.getItem(STORAGE_KEY)) || userKeyCount() > 0;
  } catch {
    return false;
  }
}

async function fetchHarnessSyncData() {
  const probed = await probeHarness();
  if (probed.status !== "connected") {
    return { status: probed.status };
  }
  const [pending, remoteState, tails] = await Promise.all([
    fetchPendingHarnessRequests(),
    loadHarnessState(),
    fetchHarnessKeyTails(),
  ]);
  return {
    status: probed.status,
    dataDir: probed.health?.dataDir,
    pending,
    remoteState,
    tails,
  };
}

const ConsoleContext = createContext<ConsoleContextValue | null>(null);

function toAgentSpec(agent: Agent): HarnessAgentSpec | null {
  if (!agent.model) return null;
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    duty: agent.duty,
    projectRole: agent.projectRole ?? "worker",
    reportsTo: agent.reportsTo,
    canTalkToUser: agent.canTalkToUser,
    permissionMode: agent.permissionMode,
    model: {
      provider: agent.model.provider,
      modelId: agent.model.modelId,
      channel: agent.model.channel,
      credentialRef: agent.model.credentialRef,
    },
  };
}

function projectWorkerSpecs(agents: Agent[], projectId: string, leadId: string): HarnessWorkerSpec[] {
  return agents
    .filter(
      (item): item is Agent & { model: NonNullable<Agent["model"]> } =>
        item.projectId === projectId &&
        item.projectRole === "worker" &&
        item.reportsTo === leadId &&
        item.canTalkToUser === false &&
        item.model != null &&
        item.model.channel === "api_key",
    )
    .map((item) => ({
      id: item.id,
      name: item.name,
      role: item.role,
      duty: item.duty,
      projectRole: "worker",
      reportsTo: leadId,
      canTalkToUser: false,
      permissionMode: item.permissionMode,
      model: {
        provider: item.model.provider,
        modelId: item.model.modelId,
        channel: item.model.channel,
        credentialRef: item.model.credentialRef,
      },
    }));
}

export function ConsoleProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [phase, setPhase] = useState<ConsoleHydrationPhase>("boot");
  const [harnessDataDir, setHarnessDataDir] = useState<string | null>(null);
  const [storageMeta, setStorageMeta] = useState<StorageMeta | null>(null);
  const [legacyImportAvailable, setLegacyImportAvailable] = useState(false);
  const [localKeyTails, setLocalKeyTails] = useState<HarnessKeyTailMap>({});
  const projectsRef = useRef(state.projects);
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const pendingCount = useMemo(
    () => state.auths.filter((item) => item.state === "pending").length,
    [state.auths],
  );
  const scheduleKey = state.projects
    .map((project) => `${project.id}:${project.watchdog.checkInterval}`)
    .join("|");

  const refreshKeyTails = useCallback(async () => {
    const tails = await fetchHarnessKeyTails();
    if (tails) setLocalKeyTails(tails);
  }, []);

  const applyHarnessSyncResult = useCallback(
    (sync: {
      status: MachineState["harnessStatus"];
      dataDir?: string;
      pending?: Awaited<ReturnType<typeof fetchPendingHarnessRequests>>;
      remoteState?: Awaited<ReturnType<typeof loadHarnessState>>;
      tails?: HarnessKeyTailMap | null;
    }) => {
      if (sync.status) dispatch({ type: "set-harness-status", status: sync.status });
      if (sync.status !== "connected") return;
      if (sync.dataDir) setHarnessDataDir(sync.dataDir);
      if (sync.pending && sync.pending.length > 0) {
        dispatch({ type: "sync-harness-pending", requests: sync.pending });
      }
      if (sync.tails) {
        setLocalKeyTails(sync.tails);
        // Purge any redundant plaintext copies in browser localStorage for keys already safely stored in Harness.
        for (const [provider, entry] of Object.entries(sync.tails)) {
          if (entry?.present) {
            clearUserKey(provider);
          }
        }
      }
      if (sync.remoteState) {
        if (sync.remoteState.dataDir) setHarnessDataDir(sync.remoteState.dataDir);
        setStorageMeta(sync.remoteState.meta);
        if (sync.remoteState.exists && sync.remoteState.state) {
          const coerced = coercePersisted(sync.remoteState.state, initialState);
          if (coerced) dispatch({ type: "hydrate", snapshot: coerced });
        }
        setLegacyImportAvailable(
          (hasLegacyBrowserData() && !sync.remoteState.meta?.importedLegacyAt) ||
            userKeyCount() > 0,
        );
      }
    },
    [],
  );

  const refreshHarness = useCallback(async () => {
    const sync = await fetchHarnessSyncData();
    applyHarnessSyncResult(sync);
  }, [applyHarnessSyncResult]);

  useEffect(() => {
    let cancelled = false;
    loadConsoleEffect({
      load: () => loadPersisted(initialState),
      dispatch,
      afterDispatch: () => {
        if (!cancelled) setPhase("hydrated");
      },
    });
    void fetchCredentialProbe().then((probe) => {
      if (cancelled) return;
      if (probe.ok) rememberCredentials(probe.configured);
      dispatch({ type: "apply-credential-probe", probe });
    });
    void fetchHarnessSyncData().then((sync) => {
      if (cancelled) return;
      applyHarnessSyncResult(sync);
    });
    return () => {
      cancelled = true;
    };
  }, [applyHarnessSyncResult]);

  useEffect(() => {
    if (state.harnessStatus !== "connected") return;
    return subscribeHarnessEvents(
      (event) => dispatch({ type: "harness-event", event }),
      (status) => dispatch({ type: "set-harness-status", status }),
    );
  }, [state.harnessStatus]);

  useEffect(() => {
    if (!mayPersistConsole(phase)) return;
    if (state.harnessStatus === "connected") {
      const timer = setTimeout(() => {
        void saveHarnessState(snapshotForStorage(state));
      }, 200);
      return () => clearTimeout(timer);
    }
    savePersisted(state);
  }, [state, phase]);

  useEffect(() => {
    projectsRef.current = state.projects;
  }, [state.projects]);

  useEffect(() => {
    for (const task of tasksAwaitingInvoke(state.tasks)) {
      const key = `${task.id}:${task.runNonce ?? 0}`;
      if (launchedTasks.has(key)) continue;
      const agent = state.agents.find((item) => item.id === task.agentId);
      if (!agent?.model || agent.model.channel !== "api_key") continue;
      launchedTasks.add(key);
      const owner = state.users.find((user) => user.id === task.ownerId);

      if (state.harnessStatus === "connected") {
        const agentSpec = toAgentSpec(agent);
        if (!agentSpec) continue;
        const project = state.projects.find((p) => p.id === task.projectId);
        const session = state.sessions.find((s) => s.taskId === task.id) ??
          state.sessions.find((s) => s.projectId === task.projectId && s.channel === "lead");
        const sessionId = session?.id ?? `session-task-${task.id}`;
        const workers =
          agent.projectRole === "lead" && project
            ? projectWorkerSpecs(state.agents, project.id, agent.id)
            : [];
        void startHarnessTurn({
          projectId: task.projectId,
          sessionId,
          taskId: task.id,
          agent: agentSpec,
          workers,
          userText: taskUserContent(task, owner?.name ?? "负责人"),
          systemPrompt:
            agent.projectRole === "lead"
              ? undefined
              : taskSystemPrompt(agent.duty?.trim() || agent.role || "执行"),
          permissionMode: resolveEffectivePermissionMode(
            session?.permissionMode,
            agent.permissionMode,
            task.permissionMode,
          ),
        }).catch((error) => {
          dispatch({
            type: "settle-model-call",
            projectId: task.projectId,
            agentId: agent.id,
            taskId: task.id,
            kind: "task",
            result: {
              ok: false,
              usage: null,
              latencyMs: 0,
              attempts: 1,
              error: {
                code: "network",
                httpStatus: null,
                message: error instanceof Error ? error.message : "无法连接本机引擎",
              },
            },
          });
        });
        continue;
      }

      const request = buildTaskRequest({ task, agent, ownerName: owner?.name ?? "负责人" });
      void getProviderAdapter()
        .invoke(request)
        .then((result) => {
          dispatch({
            type: "settle-model-call",
            projectId: task.projectId,
            agentId: agent.id,
            taskId: task.id,
            kind: "task",
            result,
          });
        });
    }
  }, [state.tasks, state.agents, state.users, state.projects, state.sessions, state.harnessStatus]);

  useEffect(() => {
    return registerMonitorTimers(
      projectsRef.current.map((project) => ({
        id: project.id,
        checkInterval: project.watchdog.checkInterval,
      })),
      (projectId) => dispatch({ type: "scan-quiet", projectId }),
    );
  }, [scheduleKey]);

  const sendLeadMessage = useCallback(async (projectId: string, sessionId: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const current = stateRef.current;
    const project = current.projects.find((item) => item.id === projectId);
    const lead = current.agents.find((item) => item.id === project?.leadAgentId);
    if (!project || !lead) return;
    const leadSpec = toAgentSpec(lead);
    if (!leadSpec || leadSpec.model.channel !== "api_key") return;
    const session = current.sessions.find((item) => item.id === sessionId);
    const history = current.messages
      .filter((item) => item.sessionId === sessionId)
      .slice(-10)
      .map((item) => ({
        role: (item.kind === "directive" ? "user" : "assistant") as "user" | "assistant",
        content:
          item.kind === "report"
            ? `${item.conclusion}\n${item.points.join("\n")}`
            : item.body,
      }));
    const workers = projectWorkerSpecs(current.agents, project.id, lead.id);
    const started = await startHarnessTurn({
      projectId,
      sessionId,
      agent: leadSpec,
      workers,
      userText: trimmed,
      history,
      permissionMode: resolveEffectivePermissionMode(session?.permissionMode, lead.permissionMode),
    });
    dispatch({
      type: "update-turn-summary",
      turn: {
        turnId: started.turnId,
        sessionId: started.sessionId,
        projectId,
        agentId: lead.id,
        status: started.status,
        permissionMode: started.permissionMode,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
  }, []);

  const pauseTurn = useCallback(async (turnId: string) => {
    const turn = await pauseHarnessTurn(turnId);
    if (turn) dispatch({ type: "update-turn-summary", turn });
  }, []);

  const resumeTurn = useCallback(async (turnId: string) => {
    const turn = await resumeHarnessTurn(turnId);
    if (turn) dispatch({ type: "update-turn-summary", turn });
  }, []);

  const cancelTurn = useCallback(async (turnId: string) => {
    const turn = await cancelHarnessTurn(turnId);
    if (turn) dispatch({ type: "update-turn-summary", turn });
  }, []);

  const resolveAuth = useCallback(
    async (
      id: string,
      decision: Exclude<AuthState, "pending">,
      scope?: string,
      answer?: { selectedOptionId?: string; answerText?: string },
    ) => {
      const auth = stateRef.current.auths.find((item) => item.id === id);
      if (auth?.harnessRequestId) {
        await resolveHarnessRequest(auth.harnessRequestId, {
          decision,
          scope,
          ...(answer?.selectedOptionId ? { selectedOptionId: answer.selectedOptionId } : {}),
          ...(answer?.answerText ? { answerText: answer.answerText } : {}),
        });
      }
      dispatch({ type: "resolve-auth", id, decision, scope });
    },
    [],
  );

  const ingestIntakeEvent = useCallback(
    async (event: IntakeEventInput): Promise<IntakeProcessResult | null> => {
      const result = await submitIntakeEvent(event);
      if (!result) return null;
      const now = new Date().toISOString();
      if (result.decision === "accept" && result.route && result.authorizationEnvelope) {
        dispatch({
          type: "accept-intake-task",
          projectId: result.route.projectId,
          taskId: result.route.taskId,
          sessionId: result.route.sessionId,
          title: event.title,
          body: event.body,
          author: event.author,
          sourceThreadKey: event.threadKey,
          authorizationEnvelope: result.authorizationEnvelope,
          at: now,
        });
      } else if (result.decision === "followup_direct" && result.route) {
        dispatch({
          type: "append-followup-message",
          sessionId: result.route.sessionId,
          author: event.author,
          body: `${event.title}\n\n${event.body}`,
          at: now,
        });
      }
      return result;
    },
    [],
  );

  const importLegacyData = useCallback(
    async (clearBrowserAfter = true): Promise<LegacyImportResult | null> => {
      const legacySnapshot = loadPersisted(initialState);
      const legacyKeys = readAllUserKeySecrets();
      const result = await importLegacyToHarness({
        snapshot: legacySnapshot,
        keys: legacyKeys,
      });
      if (!result) return null;
      if (legacySnapshot) {
        dispatch({ type: "hydrate", snapshot: legacySnapshot });
      }
      setStorageMeta((prev) => ({
        schemaVersion: 1,
        ...(prev?.lastSavedAt ? { lastSavedAt: prev.lastSavedAt } : {}),
        importedLegacyAt: result.importedAt,
      }));
      setLegacyImportAvailable(false);
      await refreshKeyTails();
      if (typeof window !== "undefined") {
        // Always wipe plaintext browser keys once safely migrated into encrypted ~/.yishitang/keys.json.
        if (clearBrowserAfter || result.importedKeyCount > 0) {
          clearAllUserKeys();
        }
        if (clearBrowserAfter) {
          try {
            window.localStorage.removeItem(STORAGE_KEY);
          } catch {
            // Ignore storage lock
          }
        }
      }
      return result;
    },
    [refreshKeyTails],
  );

  const hydrated = phase === "hydrated";
  const value = useMemo(
    () => ({
      state,
      dispatch,
      pendingCount,
      hydrated,
      harnessDataDir,
      storageMeta,
      legacyImportAvailable,
      localKeyTails,
      refreshKeyTails,
      importLegacyData,
      sendLeadMessage,
      pauseTurn,
      resumeTurn,
      cancelTurn,
      resolveAuth,
      ingestIntakeEvent,
      refreshHarness,
    }),
    [
      state,
      pendingCount,
      hydrated,
      harnessDataDir,
      storageMeta,
      legacyImportAvailable,
      localKeyTails,
      refreshKeyTails,
      importLegacyData,
      sendLeadMessage,
      pauseTurn,
      resumeTurn,
      cancelTurn,
      resolveAuth,
      ingestIntakeEvent,
      refreshHarness,
    ],
  );
  return <ConsoleContext value={value}>{children}</ConsoleContext>;
}

export function useOptionalConsole() {
  return useContext(ConsoleContext);
}

export function useConsole() {
  const context = useContext(ConsoleContext);
  if (!context) {
    throw new Error("useConsole 必须在 ConsoleProvider 内使用");
  }
  return context;
}
