"use client";

import {
  createContext,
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
import { buildTaskRequest } from "./providers/prompts";
import { tasksAwaitingInvoke } from "./project-machine";
import { loadPersisted, savePersisted, type PersistedConsole } from "./persist";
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
}

const ConsoleContext = createContext<ConsoleContextValue | null>(null);

export function ConsoleProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [phase, setPhase] = useState<ConsoleHydrationPhase>("boot");
  const projectsRef = useRef(state.projects);
  const pendingCount = useMemo(
    () => state.auths.filter((item) => item.state === "pending").length,
    [state.auths],
  );
  const scheduleKey = state.projects
    .map((project) => `${project.id}:${project.watchdog.checkInterval}`)
    .join("|");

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
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!mayPersistConsole(phase)) return;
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
  }, [state.tasks, state.agents, state.users]);

  useEffect(() => {
    return registerMonitorTimers(
      projectsRef.current.map((project) => ({
        id: project.id,
        checkInterval: project.watchdog.checkInterval,
      })),
      (projectId) => dispatch({ type: "scan-quiet", projectId }),
    );
  }, [scheduleKey]);

  const hydrated = phase === "hydrated";
  const value = useMemo(
    () => ({ state, dispatch, pendingCount, hydrated }),
    [state, pendingCount, hydrated],
  );
  return <ConsoleContext value={value}>{children}</ConsoleContext>;
}

export function useConsole() {
  const context = useContext(ConsoleContext);
  if (!context) {
    throw new Error("useConsole 必须在 ConsoleProvider 内使用");
  }
  return context;
}
