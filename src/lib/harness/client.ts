import type { ModelBinding } from "@/lib/domain/project";
import { ERROR_TEXT } from "@/lib/providers/errors";
import {
  DEFAULT_HARNESS_URL,
  type BudgetPolicy,
  type BudgetSnapshot,
  type CiHealPollResult,
  type CiHealerConfig,
  type CiHealerStatus,
  type CreateMemoryInput,
  type DagRunState,
  type ExternalWatchdogIncident,
  type ExternalWatchdogStatus,
  type GitHubPollRunResult,
  type GitHubPollerConfig,
  type GitHubPollerStatus,
  type HarnessEvent,
  type HarnessHealth,
  type HarnessKeyTailMap,
  type HarnessStateResponse,
  type HarnessStatus,
  type HarnessTurnSummary,
  type IntakeEventInput,
  type IntakeLogEntry,
  type IntakePolicy,
  type IntakeProcessResult,
  type LegacyImportResult,
  type MemoryEntry,
  type PendingApprovalItem,
  type ResolveRequestBody,
  type SandboxConfig,
  type SandboxStatus,
  type StartTurnRequest,
  type StartTurnResponse,
  type TaskWorkspaceInfo,
  type ThreadRouteEntry,
} from "./protocol";
import type { PersistedConsole } from "@/lib/persist";
import type { DesktopUpdaterBridge } from "./updater";

declare global {
  interface Window {
    __YISHITANG_DESKTOP__?: {
      isDesktop?: boolean;
      harnessUrl?: string;
      harnessToken?: string;
      platform?: string;
      updater?: DesktopUpdaterBridge;
    };
  }
}

export interface SaveKeyResult {
  present: boolean;
  tail: string | null;
  error?: string;
}

export interface HarnessClientTransport {
  isLocalHost?: () => boolean;
  probe?: () => Promise<HarnessHealth | null>;
  startTurn?: (request: StartTurnRequest) => Promise<StartTurnResponse>;
  pauseTurn?: (turnId: string) => Promise<HarnessTurnSummary | null>;
  resumeTurn?: (turnId: string) => Promise<HarnessTurnSummary | null>;
  cancelTurn?: (turnId: string) => Promise<HarnessTurnSummary | null>;
  resolveRequest?: (requestId: string, body: ResolveRequestBody) => Promise<boolean>;
  fetchPending?: () => Promise<PendingApprovalItem[]>;
  subscribeEvents?: (
    onEvent: (event: HarnessEvent) => void,
    onStatusChange?: (status: HarnessStatus) => void,
  ) => () => void;
  loadState?: () => Promise<HarnessStateResponse | null>;
  saveState?: (snapshot: PersistedConsole) => Promise<boolean>;
  fetchKeyTails?: () => Promise<HarnessKeyTailMap | null>;
  saveKey?: (provider: string, secret: string) => Promise<SaveKeyResult | null>;
  deleteKey?: (provider: string) => Promise<boolean>;
  clearKeys?: () => Promise<boolean>;
  checkProviderModel?: (
    provider: string,
    modelId: string,
    now: string,
    signal?: AbortSignal,
  ) => Promise<ModelBinding>;
  importLegacy?: (payload: {
    snapshot?: PersistedConsole | null;
    keys?: Record<string, string>;
  }) => Promise<LegacyImportResult | null>;
  fetchIntakePolicy?: () => Promise<IntakePolicy | null>;
  updateIntakePolicy?: (patch: Partial<IntakePolicy>) => Promise<IntakePolicy | null>;
  fetchIntakeLog?: () => Promise<IntakeLogEntry[]>;
  fetchIntakeRoutes?: () => Promise<ThreadRouteEntry[]>;
  submitIntakeEvent?: (event: IntakeEventInput) => Promise<IntakeProcessResult | null>;
  fetchExternalWatchdogStatus?: () => Promise<{
    status: ExternalWatchdogStatus;
    incidents: ExternalWatchdogIncident[];
  } | null>;
  fetchGitHubPollerStatus?: () => Promise<GitHubPollerStatus | null>;
  updateGitHubPollerConfig?: (patch: Partial<GitHubPollerConfig>) => Promise<GitHubPollerStatus | null>;
  triggerGitHubPollNow?: () => Promise<GitHubPollRunResult | null>;
  fetchTaskWorkspaces?: () => Promise<TaskWorkspaceInfo[]>;
  deleteTaskWorkspace?: (taskId: string) => Promise<boolean>;
  fetchBudgetSnapshot?: (projectId: string) => Promise<BudgetSnapshot | null>;
  updateBudgetPolicy?: (
    projectId: string,
    patch: Partial<BudgetPolicy>,
  ) => Promise<BudgetSnapshot | null>;
  resetDailyBudget?: (projectId: string) => Promise<BudgetSnapshot | null>;
  fetchMemories?: (projectId: string) => Promise<MemoryEntry[]>;
  addMemory?: (projectId: string, input: CreateMemoryInput) => Promise<MemoryEntry | null>;
  deleteMemory?: (projectId: string, entryId: string) => Promise<boolean>;
  fetchDagRuns?: (projectId?: string) => Promise<DagRunState[]>;
  mergeDagRun?: (dagId: string) => Promise<DagRunState | null>;
  fetchCiHealerStatus?: () => Promise<CiHealerStatus | null>;
  updateCiHealerConfig?: (patch: Partial<CiHealerConfig>) => Promise<CiHealerStatus | null>;
  triggerCiHealerPollNow?: () => Promise<CiHealPollResult | null>;
  resetCiHealerAttempts?: (branchKey?: string) => Promise<CiHealerStatus | null>;
  fetchSandboxStatus?: (refresh?: boolean) => Promise<SandboxStatus | null>;
  updateSandboxConfig?: (patch: Partial<SandboxConfig>) => Promise<SandboxStatus | null>;
}

let clientOverride: HarnessClientTransport | null = null;

export function setHarnessClientOverride(override: HarnessClientTransport | null) {
  clientOverride = override;
}

export function harnessBaseUrl(): string {
  if (typeof window !== "undefined" && window.__YISHITANG_DESKTOP__?.harnessUrl) {
    return window.__YISHITANG_DESKTOP__.harnessUrl.replace(/\/+$/, "");
  }
  if (typeof process !== "undefined" && process.env?.NEXT_PUBLIC_HARNESS_URL) {
    return process.env.NEXT_PUBLIC_HARNESS_URL.replace(/\/+$/, "");
  }
  return DEFAULT_HARNESS_URL;
}

export function harnessAuthToken(): string | null {
  if (typeof window !== "undefined" && window.__YISHITANG_DESKTOP__?.harnessToken) {
    return window.__YISHITANG_DESKTOP__.harnessToken.trim() || null;
  }
  if (typeof process !== "undefined" && process.env?.NEXT_PUBLIC_HARNESS_TOKEN) {
    return process.env.NEXT_PUBLIC_HARNESS_TOKEN.trim() || null;
  }
  return null;
}

function harnessHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token = harnessAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export function isLocalHost(): boolean {
  if (clientOverride?.isLocalHost) return clientOverride.isLocalHost();
  if (typeof window === "undefined") return false;
  if (window.__YISHITANG_DESKTOP__?.isDesktop) return true;
  if (typeof process !== "undefined" && process.env?.NEXT_PUBLIC_HARNESS_URL) return true;
  const host = window.location.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost";
}

export async function probeHarness(): Promise<{ status: HarnessStatus; health: HarnessHealth | null }> {
  if (!isLocalHost()) {
    return { status: "web_only", health: null };
  }
  if (clientOverride?.probe) {
    const health = await clientOverride.probe();
    return { status: health ? "connected" : "offline", health };
  }
  try {
    const response = await fetch(`${harnessBaseUrl()}/health`, {
      method: "GET",
      headers: harnessHeaders(),
      signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) return { status: "offline", health: null };
    const health = (await response.json()) as HarnessHealth;
    if (!health?.ok || health.authenticated === false) {
      return { status: "offline", health: null };
    }
    return { status: "connected", health };
  } catch {
    return { status: "offline", health: null };
  }
}

export async function fetchPendingHarnessRequests(): Promise<PendingApprovalItem[]> {
  if (!isLocalHost()) return [];
  if (clientOverride?.fetchPending) return clientOverride.fetchPending();
  try {
    const response = await fetch(`${harnessBaseUrl()}/requests/pending`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return [];
    const body = (await response.json()) as { requests?: PendingApprovalItem[] };
    return Array.isArray(body.requests) ? body.requests : [];
  } catch {
    return [];
  }
}

export async function startHarnessTurn(request: StartTurnRequest): Promise<StartTurnResponse> {
  if (clientOverride?.startTurn) return clientOverride.startTurn(request);
  // Desktop/local harness resolves secrets directly from encrypted ~/.yishitang/keys.json.
  // Never read or forward plaintext keys from browser localStorage.
  const response = await fetch(`${harnessBaseUrl()}/turns`, {
    method: "POST",
    headers: harnessHeaders({
      "Content-Type": "application/json",
    }),
    body: JSON.stringify(request),
  });
  if (!response.ok) {
    let message = `启动本机引擎失败（HTTP ${response.status}）`;
    try {
      const err = (await response.json()) as { error?: string };
      if (err?.error) message = err.error;
    } catch {
      // Keep status message
    }
    throw new Error(message);
  }
  return (await response.json()) as StartTurnResponse;
}

export async function pauseHarnessTurn(turnId: string): Promise<HarnessTurnSummary | null> {
  if (clientOverride?.pauseTurn) return clientOverride.pauseTurn(turnId);
  try {
    const response = await fetch(`${harnessBaseUrl()}/turns/${encodeURIComponent(turnId)}/pause`, {
      method: "POST",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { turn?: HarnessTurnSummary };
    return body.turn ?? null;
  } catch {
    return null;
  }
}

export async function resumeHarnessTurn(turnId: string): Promise<HarnessTurnSummary | null> {
  if (clientOverride?.resumeTurn) return clientOverride.resumeTurn(turnId);
  try {
    const response = await fetch(`${harnessBaseUrl()}/turns/${encodeURIComponent(turnId)}/resume`, {
      method: "POST",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { turn?: HarnessTurnSummary };
    return body.turn ?? null;
  } catch {
    return null;
  }
}

export async function cancelHarnessTurn(turnId: string): Promise<HarnessTurnSummary | null> {
  if (clientOverride?.cancelTurn) return clientOverride.cancelTurn(turnId);
  try {
    const response = await fetch(`${harnessBaseUrl()}/turns/${encodeURIComponent(turnId)}/cancel`, {
      method: "POST",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { turn?: HarnessTurnSummary };
    return body.turn ?? null;
  } catch {
    return null;
  }
}

export async function resolveHarnessRequest(
  requestId: string,
  body: ResolveRequestBody,
): Promise<boolean> {
  if (clientOverride?.resolveRequest) return clientOverride.resolveRequest(requestId, body);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/requests/${encodeURIComponent(requestId)}/resolve`,
      {
        method: "POST",
        headers: harnessHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(body),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Authenticated SSE subscription via fetch() streaming so the Bearer token is
 * passed in the Authorization header (never exposed in URL query strings).
 */
export function subscribeHarnessEvents(
  onEvent: (event: HarnessEvent) => void,
  onStatusChange?: (status: HarnessStatus) => void,
): () => void {
  if (!isLocalHost()) {
    onStatusChange?.("web_only");
    return () => {};
  }
  if (clientOverride?.subscribeEvents) {
    return clientOverride.subscribeEvents(onEvent, onStatusChange);
  }
  if (typeof fetch === "undefined") {
    return () => {};
  }

  let closed = false;
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEventId = "";
  let retryDelayMs = 1_500;

  const scheduleReconnect = () => {
    if (closed) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 2, 10_000);
  };

  const connect = async () => {
    if (closed) return;
    controller = new AbortController();
    try {
      const headers = harnessHeaders({
        Accept: "text/event-stream",
        ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
      });
      const response = await fetch(`${harnessBaseUrl()}/events`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        onStatusChange?.("offline");
        return;
      }
      if (!response.ok || !response.body) {
        onStatusChange?.("offline");
        scheduleReconnect();
        return;
      }

      retryDelayMs = 1_500;
      onStatusChange?.("connected");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          let frameId = "";
          const dataLines: string[] = [];
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith("id:")) {
              frameId = line.slice(3).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (frameId) lastEventId = frameId;
          if (dataLines.length === 0) continue;
          try {
            const parsed = JSON.parse(dataLines.join("\n")) as HarnessEvent;
            if (parsed && typeof parsed.type === "string") {
              onEvent(parsed);
            }
          } catch {
            // Ignore malformed SSE payload
          }
        }
      }

      if (!closed) {
        onStatusChange?.("offline");
        scheduleReconnect();
      }
    } catch {
      if (!closed) {
        onStatusChange?.("offline");
        scheduleReconnect();
      }
    }
  };

  void connect();

  return () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    controller?.abort();
  };
}

export async function loadHarnessState(): Promise<HarnessStateResponse | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.loadState) return clientOverride.loadState();
  try {
    const response = await fetch(`${harnessBaseUrl()}/storage/state`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    return (await response.json()) as HarnessStateResponse;
  } catch {
    return null;
  }
}

export async function saveHarnessState(snapshot: PersistedConsole): Promise<boolean> {
  if (!isLocalHost()) return false;
  if (clientOverride?.saveState) return clientOverride.saveState(snapshot);
  try {
    const response = await fetch(`${harnessBaseUrl()}/storage/state`, {
      method: "PUT",
      headers: harnessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(snapshot),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function fetchHarnessKeyTails(): Promise<HarnessKeyTailMap | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.fetchKeyTails) return clientOverride.fetchKeyTails();
  try {
    const response = await fetch(`${harnessBaseUrl()}/storage/keys`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { keys?: HarnessKeyTailMap };
    return body.keys ?? null;
  } catch {
    return null;
  }
}

export async function saveHarnessKey(
  provider: string,
  secret: string,
): Promise<SaveKeyResult | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.saveKey) return clientOverride.saveKey(provider, secret);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/storage/keys/${encodeURIComponent(provider)}`,
      {
        method: "PUT",
        headers: harnessHeaders({
          "Content-Type": "application/json",
          "X-Console-Key": secret.trim(),
        }),
        body: JSON.stringify({}),
      },
    );
    if (!response.ok) {
      let errMessage = `保存密钥失败（HTTP ${response.status}）`;
      try {
        const errBody = (await response.json()) as { error?: string };
        if (errBody?.error) errMessage = errBody.error;
      } catch {
        // Keep status message
      }
      return { present: false, tail: null, error: errMessage };
    }
    return (await response.json()) as SaveKeyResult;
  } catch {
    return { present: false, tail: null, error: "无法连接本机引擎，密钥未保存。" };
  }
}

export async function deleteHarnessKey(provider: string): Promise<boolean> {
  if (!isLocalHost()) return false;
  if (clientOverride?.deleteKey) return clientOverride.deleteKey(provider);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/storage/keys/${encodeURIComponent(provider)}`,
      { method: "DELETE", headers: harnessHeaders() },
    );
    return response.ok;
  } catch {
    return false;
  }
}

export async function clearHarnessKeys(): Promise<boolean> {
  if (!isLocalHost()) return false;
  if (clientOverride?.clearKeys) return clientOverride.clearKeys();
  try {
    const response = await fetch(`${harnessBaseUrl()}/storage/keys`, {
      method: "DELETE",
      headers: harnessHeaders(),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function encodeKeysMapBase64(keys: Record<string, string>): string {
  const json = JSON.stringify(keys);
  if (typeof TextEncoder !== "undefined" && typeof btoa !== "undefined") {
    const bytes = new TextEncoder().encode(json);
    let bin = "";
    for (const byte of bytes) bin += String.fromCharCode(byte);
    return btoa(bin);
  }
  return Buffer.from(json, "utf8").toString("base64");
}

export async function importLegacyToHarness(payload: {
  snapshot?: PersistedConsole | null;
  keys?: Record<string, string>;
}): Promise<LegacyImportResult | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.importLegacy) return clientOverride.importLegacy(payload);
  try {
    const headers = harnessHeaders({ "Content-Type": "application/json" });
    if (payload.keys && Object.keys(payload.keys).length > 0) {
      headers["X-Console-Keys-Map"] = encodeKeysMapBase64(payload.keys);
    }
    const response = await fetch(`${harnessBaseUrl()}/storage/import-legacy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ snapshot: payload.snapshot ?? null }),
    });
    if (!response.ok) return null;
    return (await response.json()) as LegacyImportResult;
  } catch {
    return null;
  }
}

export async function fetchIntakePolicy(): Promise<IntakePolicy | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.fetchIntakePolicy) return clientOverride.fetchIntakePolicy();
  try {
    const response = await fetch(`${harnessBaseUrl()}/intake/policy`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { policy?: IntakePolicy };
    return body.policy ?? null;
  } catch {
    return null;
  }
}

export async function updateIntakePolicy(
  patch: Partial<IntakePolicy>,
): Promise<IntakePolicy | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.updateIntakePolicy) return clientOverride.updateIntakePolicy(patch);
  try {
    const response = await fetch(`${harnessBaseUrl()}/intake/policy`, {
      method: "PUT",
      headers: harnessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { policy?: IntakePolicy };
    return body.policy ?? null;
  } catch {
    return null;
  }
}

export async function fetchIntakeLog(): Promise<IntakeLogEntry[]> {
  if (!isLocalHost()) return [];
  if (clientOverride?.fetchIntakeLog) return clientOverride.fetchIntakeLog();
  try {
    const response = await fetch(`${harnessBaseUrl()}/intake/log`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return [];
    const body = (await response.json()) as { entries?: IntakeLogEntry[] };
    return Array.isArray(body.entries) ? body.entries : [];
  } catch {
    return [];
  }
}

export async function fetchIntakeRoutes(): Promise<ThreadRouteEntry[]> {
  if (!isLocalHost()) return [];
  if (clientOverride?.fetchIntakeRoutes) return clientOverride.fetchIntakeRoutes();
  try {
    const response = await fetch(`${harnessBaseUrl()}/intake/routes`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return [];
    const body = (await response.json()) as { routes?: ThreadRouteEntry[] };
    return Array.isArray(body.routes) ? body.routes : [];
  } catch {
    return [];
  }
}

export async function submitIntakeEvent(
  event: IntakeEventInput,
): Promise<IntakeProcessResult | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.submitIntakeEvent) return clientOverride.submitIntakeEvent(event);
  try {
    const response = await fetch(`${harnessBaseUrl()}/intake/events`, {
      method: "POST",
      headers: harnessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(event),
    });
    if (!response.ok) return null;
    return (await response.json()) as IntakeProcessResult;
  } catch {
    return null;
  }
}

export async function fetchExternalWatchdogStatus(): Promise<{
  status: ExternalWatchdogStatus;
  incidents: ExternalWatchdogIncident[];
} | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.fetchExternalWatchdogStatus) {
    return clientOverride.fetchExternalWatchdogStatus();
  }
  try {
    const response = await fetch(`${harnessBaseUrl()}/watchdog/status`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    return (await response.json()) as {
      status: ExternalWatchdogStatus;
      incidents: ExternalWatchdogIncident[];
    };
  } catch {
    return null;
  }
}

export async function fetchGitHubPollerStatus(): Promise<GitHubPollerStatus | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.fetchGitHubPollerStatus) return clientOverride.fetchGitHubPollerStatus();
  try {
    const response = await fetch(`${harnessBaseUrl()}/intake/poller`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { status?: GitHubPollerStatus };
    return body.status ?? null;
  } catch {
    return null;
  }
}

export async function updateGitHubPollerConfig(
  patch: Partial<GitHubPollerConfig>,
): Promise<GitHubPollerStatus | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.updateGitHubPollerConfig) return clientOverride.updateGitHubPollerConfig(patch);
  try {
    const response = await fetch(`${harnessBaseUrl()}/intake/poller`, {
      method: "PUT",
      headers: harnessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { status?: GitHubPollerStatus };
    return body.status ?? null;
  } catch {
    return null;
  }
}

export async function triggerGitHubPollNow(): Promise<GitHubPollRunResult | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.triggerGitHubPollNow) return clientOverride.triggerGitHubPollNow();
  try {
    const response = await fetch(`${harnessBaseUrl()}/intake/poller/poll-now`, {
      method: "POST",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    return (await response.json()) as GitHubPollRunResult;
  } catch {
    return null;
  }
}

export async function fetchTaskWorkspaces(): Promise<TaskWorkspaceInfo[]> {
  if (!isLocalHost()) return [];
  if (clientOverride?.fetchTaskWorkspaces) return clientOverride.fetchTaskWorkspaces();
  try {
    const response = await fetch(`${harnessBaseUrl()}/workspaces`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return [];
    const body = (await response.json()) as { workspaces?: TaskWorkspaceInfo[] };
    return Array.isArray(body.workspaces) ? body.workspaces : [];
  } catch {
    return [];
  }
}

export async function deleteTaskWorkspace(taskId: string): Promise<boolean> {
  if (!isLocalHost()) return false;
  if (clientOverride?.deleteTaskWorkspace) return clientOverride.deleteTaskWorkspace(taskId);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/workspaces/${encodeURIComponent(taskId)}`,
      { method: "DELETE", headers: harnessHeaders() },
    );
    return response.ok;
  } catch {
    return false;
  }
}

export async function fetchBudgetSnapshot(projectId: string): Promise<BudgetSnapshot | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.fetchBudgetSnapshot) return clientOverride.fetchBudgetSnapshot(projectId);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/budget/${encodeURIComponent(projectId)}`,
      { method: "GET", headers: harnessHeaders() },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { snapshot?: BudgetSnapshot };
    return body.snapshot ?? null;
  } catch {
    return null;
  }
}

export async function updateBudgetPolicy(
  projectId: string,
  patch: Partial<BudgetPolicy>,
): Promise<BudgetSnapshot | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.updateBudgetPolicy) return clientOverride.updateBudgetPolicy(projectId, patch);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/budget/${encodeURIComponent(projectId)}`,
      {
        method: "PUT",
        headers: harnessHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(patch),
      },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { snapshot?: BudgetSnapshot };
    return body.snapshot ?? null;
  } catch {
    return null;
  }
}

export async function resetDailyBudget(projectId: string): Promise<BudgetSnapshot | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.resetDailyBudget) return clientOverride.resetDailyBudget(projectId);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/budget/${encodeURIComponent(projectId)}/reset-daily`,
      { method: "POST", headers: harnessHeaders() },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { snapshot?: BudgetSnapshot };
    return body.snapshot ?? null;
  } catch {
    return null;
  }
}

export async function fetchMemories(projectId: string): Promise<MemoryEntry[]> {
  if (!isLocalHost()) return [];
  if (clientOverride?.fetchMemories) return clientOverride.fetchMemories(projectId);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/memory/${encodeURIComponent(projectId)}`,
      { method: "GET", headers: harnessHeaders() },
    );
    if (!response.ok) return [];
    const body = (await response.json()) as { entries?: MemoryEntry[] };
    return Array.isArray(body.entries) ? body.entries : [];
  } catch {
    return [];
  }
}

export async function addMemory(
  projectId: string,
  input: CreateMemoryInput,
): Promise<MemoryEntry | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.addMemory) return clientOverride.addMemory(projectId, input);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/memory/${encodeURIComponent(projectId)}`,
      {
        method: "POST",
        headers: harnessHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(input),
      },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { entry?: MemoryEntry };
    return body.entry ?? null;
  } catch {
    return null;
  }
}

export async function deleteMemory(projectId: string, entryId: string): Promise<boolean> {
  if (!isLocalHost()) return false;
  if (clientOverride?.deleteMemory) return clientOverride.deleteMemory(projectId, entryId);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/memory/${encodeURIComponent(projectId)}/${encodeURIComponent(entryId)}`,
      { method: "DELETE", headers: harnessHeaders() },
    );
    return response.ok;
  } catch {
    return false;
  }
}

export async function fetchDagRuns(projectId?: string): Promise<DagRunState[]> {
  if (!isLocalHost()) return [];
  if (clientOverride?.fetchDagRuns) return clientOverride.fetchDagRuns(projectId);
  try {
    const target = projectId
      ? `${harnessBaseUrl()}/dag/${encodeURIComponent(projectId)}`
      : `${harnessBaseUrl()}/dag`;
    const response = await fetch(target, { method: "GET", headers: harnessHeaders() });
    if (!response.ok) return [];
    const body = (await response.json()) as { runs?: DagRunState[] };
    return Array.isArray(body.runs) ? body.runs : [];
  } catch {
    return [];
  }
}

export async function fetchCiHealerStatus(): Promise<CiHealerStatus | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.fetchCiHealerStatus) return clientOverride.fetchCiHealerStatus();
  try {
    const response = await fetch(`${harnessBaseUrl()}/ci-healer/status`, {
      method: "GET",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { status?: CiHealerStatus };
    return body.status ?? null;
  } catch {
    return null;
  }
}

export async function updateCiHealerConfig(
  patch: Partial<CiHealerConfig>,
): Promise<CiHealerStatus | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.updateCiHealerConfig) return clientOverride.updateCiHealerConfig(patch);
  try {
    const response = await fetch(`${harnessBaseUrl()}/ci-healer/config`, {
      method: "PUT",
      headers: harnessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { status?: CiHealerStatus };
    return body.status ?? null;
  } catch {
    return null;
  }
}

export async function triggerCiHealerPollNow(): Promise<CiHealPollResult | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.triggerCiHealerPollNow) return clientOverride.triggerCiHealerPollNow();
  try {
    const response = await fetch(`${harnessBaseUrl()}/ci-healer/poll-now`, {
      method: "POST",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    return (await response.json()) as CiHealPollResult;
  } catch {
    return null;
  }
}

export async function resetCiHealerAttempts(branchKey?: string): Promise<CiHealerStatus | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.resetCiHealerAttempts) return clientOverride.resetCiHealerAttempts(branchKey);
  try {
    const response = await fetch(`${harnessBaseUrl()}/ci-healer/reset-attempts`, {
      method: "POST",
      headers: harnessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(branchKey ? { branchKey } : {}),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { status?: CiHealerStatus };
    return body.status ?? null;
  } catch {
    return null;
  }
}

export async function fetchSandboxStatus(refresh = false): Promise<SandboxStatus | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.fetchSandboxStatus) return clientOverride.fetchSandboxStatus(refresh);
  try {
    const response = await fetch(
      `${harnessBaseUrl()}/sandbox/status${refresh ? "?refresh=1" : ""}`,
      { method: "GET", headers: harnessHeaders() },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { status?: SandboxStatus };
    return body.status ?? null;
  } catch {
    return null;
  }
}

export async function updateSandboxConfig(
  patch: Partial<SandboxConfig>,
): Promise<SandboxStatus | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.updateSandboxConfig) return clientOverride.updateSandboxConfig(patch);
  try {
    const response = await fetch(`${harnessBaseUrl()}/sandbox/config`, {
      method: "PUT",
      headers: harnessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { status?: SandboxStatus };
    return body.status ?? null;
  } catch {
    return null;
  }
}

export async function checkHarnessProviderModel(
  provider: string,
  modelId: string,
  now: string,
  signal?: AbortSignal,
): Promise<ModelBinding> {
  const credentialRef = `key:${provider}`;
  if (clientOverride?.checkProviderModel) {
    return clientOverride.checkProviderModel(provider, modelId, now, signal);
  }
  try {
    const response = await fetch(`${harnessBaseUrl()}/providers/check`, {
      method: "POST",
      headers: harnessHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ provider, modelId }),
      signal,
    });
    const body = (await response.json().catch(() => null)) as {
      availability?: ModelBinding["availability"];
      checkError?: ModelBinding["checkError"];
      latencyMs?: number;
    } | null;
    if (!response.ok && response.status >= 500) {
      return {
        provider,
        modelId,
        channel: "api_key",
        credentialRef,
        availability: "unverified",
        checkedAt: now,
        checkError: body?.checkError ?? { code: "server_error", message: ERROR_TEXT.server_error, httpStatus: null },
        checkLatencyMs: body?.latencyMs,
        keySource: "user",
      };
    }
    const availability = body?.availability ?? "unverified";
    return {
      provider,
      modelId,
      channel: "api_key",
      credentialRef,
      availability,
      checkedAt: now,
      checkError: availability === "ok" ? null : (body?.checkError ?? null),
      checkLatencyMs: body?.latencyMs,
      keySource: "user",
    };
  } catch {
    return {
      provider,
      modelId,
      channel: "api_key",
      credentialRef,
      availability: "unverified",
      checkedAt: now,
      checkError: { code: "network", message: ERROR_TEXT.network, httpStatus: null },
      keySource: "user",
    };
  }
}

export async function mergeDagRun(dagId: string): Promise<DagRunState | null> {
  if (!isLocalHost()) return null;
  if (clientOverride?.mergeDagRun) return clientOverride.mergeDagRun(dagId);
  try {
    const response = await fetch(`${harnessBaseUrl()}/dag/${encodeURIComponent(dagId)}/merge`, {
      method: "POST",
      headers: harnessHeaders(),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { run?: DagRunState };
    return body.run ?? null;
  } catch {
    return null;
  }
}
