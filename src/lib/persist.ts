import type {
  Agent,
  AuthRequest,
  Session,
  SessionMessage,
  Task,
  User,
} from "./domain";
import type {
  Alert,
  CiFailure,
  MonitorEvent,
  Project,
  ResumeMap,
  RuntimeFault,
  TraceEntry,
  WatchdogMessage,
} from "./domain/project";

export const STORAGE_KEY = "console-project-store-v1";

/** Projects, bots, and monitor bookkeeping. Credential secrets are never included. */
export interface PersistedConsole {
  version: 1;
  users: User[];
  agents: Agent[];
  tasks: Task[];
  auths: AuthRequest[];
  sessions: Session[];
  messages: SessionMessage[];
  projects: Project[];
  alerts: Alert[];
  events: MonitorEvent[];
  traces: TraceEntry[];
  watchdogMessages: WatchdogMessage[];
  faults: RuntimeFault[];
  ciFailures: CiFailure[];
  emittedKeys: string[];
  usage: Record<string, number>;
  usageUnknownCalls?: Record<string, number>;
  monitorResume: Record<string, ResumeMap>;
}

export type PersistFallback = Omit<PersistedConsole, "version">;

function asArray<T>(value: unknown, fallback: T[]): T[] {
  return Array.isArray(value) ? (value as T[]) : fallback;
}

/** Collapse error:agent:<id>:availability[:timestamp] into error:agent:<id>. */
export function migrateEmittedKey(key: string): string {
  const match = key.match(/^error:agent:([^:]+)/);
  if (!match) return key;
  return `error:agent:${match[1]}`;
}

function asRecord<T extends Record<string, unknown>>(value: unknown, fallback: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  return value as T;
}

/**
 * Version 1 records are merged field by field.
 * A missing, null, or wrong-shaped field keeps the demo fallback instead of blanking the console.
 * Anything that is not version 1 is ignored.
 */
export function coercePersisted(raw: unknown, fallback: PersistFallback): PersistedConsole | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = raw as Partial<PersistedConsole>;
  if (parsed.version !== 1) return null;
  return {
    version: 1,
    users: asArray(parsed.users, fallback.users),
    agents: asArray(parsed.agents, fallback.agents),
    tasks: asArray(parsed.tasks, fallback.tasks),
    auths: asArray(parsed.auths, fallback.auths),
    sessions: asArray(parsed.sessions, fallback.sessions),
    messages: asArray(parsed.messages, fallback.messages),
    projects: asArray(parsed.projects, fallback.projects),
    alerts: asArray(parsed.alerts, fallback.alerts),
    events: asArray(parsed.events, fallback.events),
    traces: asArray(parsed.traces, fallback.traces),
    watchdogMessages: asArray(parsed.watchdogMessages, fallback.watchdogMessages),
    faults: asArray(parsed.faults, fallback.faults),
    ciFailures: asArray(parsed.ciFailures, fallback.ciFailures),
    emittedKeys: [
      ...new Set(asArray(parsed.emittedKeys, fallback.emittedKeys).map((key) => migrateEmittedKey(String(key)))),
    ],
    usage: asRecord(parsed.usage, fallback.usage),
    usageUnknownCalls: asRecord(parsed.usageUnknownCalls, fallback.usageUnknownCalls ?? {}),
    monitorResume: asRecord(parsed.monitorResume, fallback.monitorResume),
  };
}

export function snapshotForStorage(state: PersistFallback): PersistedConsole {
  return {
    version: 1,
    users: state.users,
    agents: state.agents,
    tasks: state.tasks,
    auths: state.auths,
    sessions: state.sessions,
    messages: state.messages,
    projects: state.projects,
    alerts: state.alerts,
    events: state.events,
    traces: state.traces,
    watchdogMessages: state.watchdogMessages,
    faults: state.faults,
    ciFailures: state.ciFailures,
    emittedKeys: state.emittedKeys,
    usage: state.usage,
    usageUnknownCalls: state.usageUnknownCalls ?? {},
    monitorResume: state.monitorResume,
  };
}

export function loadPersisted(fallback: PersistFallback): PersistedConsole | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return coercePersisted(JSON.parse(raw) as unknown, fallback);
  } catch {
    return null;
  }
}

export function savePersisted(state: PersistFallback): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshotForStorage(state)));
  } catch {
    // Quota or a locked private mode. The in-memory console keeps running.
  }
}
