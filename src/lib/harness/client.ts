import { readUserKeySecret } from "@/lib/user-keys";
import { OFFICIAL_PROVIDERS } from "@/lib/providers/official";
import {
  DEFAULT_HARNESS_URL,
  type HarnessEvent,
  type HarnessHealth,
  type HarnessStatus,
  type HarnessTurnSummary,
  type PendingApprovalItem,
  type ResolveRequestBody,
  type StartTurnRequest,
  type StartTurnResponse,
} from "./protocol";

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
}

let clientOverride: HarnessClientTransport | null = null;

export function setHarnessClientOverride(override: HarnessClientTransport | null) {
  clientOverride = override;
}

export function harnessBaseUrl(): string {
  if (typeof process !== "undefined" && process.env?.NEXT_PUBLIC_HARNESS_URL) {
    return process.env.NEXT_PUBLIC_HARNESS_URL.replace(/\/+$/, "");
  }
  return DEFAULT_HARNESS_URL;
}

export function isLocalHost(): boolean {
  if (clientOverride?.isLocalHost) return clientOverride.isLocalHost();
  if (typeof window === "undefined") return false;
  if (typeof process !== "undefined" && process.env?.NEXT_PUBLIC_HARNESS_URL) return true;
  const host = window.location.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost";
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

function buildKeyHeaders(primaryProvider: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const primary = readUserKeySecret(primaryProvider);
  if (primary) {
    headers["X-Console-Key"] = primary;
  }
  const map: Record<string, string> = {};
  for (const provider of OFFICIAL_PROVIDERS) {
    const secret = readUserKeySecret(provider);
    if (secret) map[provider] = secret;
  }
  if (Object.keys(map).length > 0) {
    headers["X-Console-Keys-Map"] = encodeKeysMapBase64(map);
  }
  return headers;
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
      signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) return { status: "offline", health: null };
    const health = (await response.json()) as HarnessHealth;
    return health?.ok ? { status: "connected", health } : { status: "offline", health: null };
  } catch {
    return { status: "offline", health: null };
  }
}

export async function fetchPendingHarnessRequests(): Promise<PendingApprovalItem[]> {
  if (!isLocalHost()) return [];
  if (clientOverride?.fetchPending) return clientOverride.fetchPending();
  try {
    const response = await fetch(`${harnessBaseUrl()}/requests/pending`, { method: "GET" });
    if (!response.ok) return [];
    const body = (await response.json()) as { requests?: PendingApprovalItem[] };
    return Array.isArray(body.requests) ? body.requests : [];
  } catch {
    return [];
  }
}

export async function startHarnessTurn(request: StartTurnRequest): Promise<StartTurnResponse> {
  if (clientOverride?.startTurn) return clientOverride.startTurn(request);
  const response = await fetch(`${harnessBaseUrl()}/turns`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...buildKeyHeaders(request.agent.model.provider),
    },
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
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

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
  if (typeof EventSource === "undefined") {
    return () => {};
  }

  const es = new EventSource(`${harnessBaseUrl()}/events`);
  const handle = (raw: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(raw.data) as HarnessEvent;
      if (parsed && typeof parsed.type === "string") {
        onEvent(parsed);
      }
    } catch {
      // Ignore malformed SSE payload
    }
  };

  for (const type of ["item.started", "request.opened", "request.resolved", "turn.completed"] as const) {
    es.addEventListener(type, handle as EventListener);
  }
  es.onopen = () => onStatusChange?.("connected");
  es.onerror = () => onStatusChange?.("offline");

  return () => {
    es.close();
  };
}
