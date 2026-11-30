import type { ModelBinding } from "@/lib/domain/project";
import { readUserKeySecret } from "@/lib/user-keys";
import { RECHECK } from "@/lib/ui-terms";
import { classifyUserKey, isOfficialProvider } from "./official";
import { ERROR_TEXT, errorMessage } from "./errors";
import { checkBindingSync, createMockAdapter, defaultCredentialRef } from "./mock-adapter";
import type {
  CatalogItem,
  CheckInput,
  CredentialView,
  InvokeRequest,
  InvokeResult,
  ProviderAdapter,
} from "./types";

const mock = createMockAdapter();

export type Transport = (path: string, init?: RequestInit) => Promise<Response>;

let transport: Transport = (path, init) => fetch(path, init);
const configured = new Map<string, boolean>();
const missingByRef = new Map<string, string[]>();
const checkUsage = new Map<string, { inputTokens: number; outputTokens: number } | null>();

export function takeCheckUsage(credentialRef: string, modelId: string) {
  const key = `${credentialRef}:${modelId}`;
  const usage = checkUsage.get(key) ?? null;
  checkUsage.delete(key);
  return usage;
}

export function setProviderTransport(next: Transport | null) {
  transport = next ?? ((path, init) => fetch(path, init));
}

export function rememberCredentials(
  rows: { credentialRef: string; configured: boolean; missing?: string[] }[],
) {
  configured.clear();
  missingByRef.clear();
  for (const row of rows) {
    configured.set(row.credentialRef, row.configured);
    if (row.missing) missingByRef.set(row.credentialRef, row.missing);
  }
}

function setupHint(provider: string, ready: boolean): string {
  if (ready) return "已配置。密钥只在服务端。";
  const missing = missingByRef.get(`key:${provider}`);
  if (missing && missing.length > 0) {
    return `未配置。还缺 ${missing.join("、")}。写进 .env.local 后重启，再点${RECHECK}。`;
  }
  const token = provider.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return `未配置。在 .env.local 填 CONSOLE_KEY_${token}，重启后点${RECHECK}。`;
}

function apiViews(): CredentialView[] {
  const listed = mock
    .credentialViews()
    .filter((item) => item.channel === "api_key")
    .map((item) => {
      const ready = configured.get(item.credentialRef) === true;
      return {
        ...item,
        last4: null,
        installed: ready,
        hint: setupHint(item.provider, ready),
      };
    });
  const known = new Set(listed.map((item) => item.credentialRef));
  for (const [credentialRef, ready] of configured) {
    if (known.has(credentialRef)) continue;
    const provider = credentialRef.startsWith("key:") ? credentialRef.slice(4) : credentialRef;
    listed.push({
      credentialRef,
      provider,
      providerLabel: provider,
      channel: "api_key",
      last4: null,
      installed: ready,
      hint: setupHint(provider, ready),
    });
  }
  return listed;
}

function unreachable(input: CheckInput, now: string): ModelBinding {
  const credentialRef = input.credentialRef ?? defaultCredentialRef(input.channel, input.provider);
  return {
    provider: input.provider,
    modelId: input.modelId,
    channel: input.channel,
    credentialRef,
    availability: "unverified",
    checkedAt: now,
    checkError: { code: "network", message: ERROR_TEXT.network, httpStatus: null },
  };
}

const httpAdapter: ProviderAdapter = {
  listCatalog(): CatalogItem[] {
    const listed = mock.listCatalog().map((item) => {
      if (item.channel !== "api_key") return item;
      const ready = configured.get(item.credentialRef) === true;
      return {
        ...item,
        ready,
        hint: ready ? "已配置，选定后才会检查模型。" : "未配置。到连接页查看如何填写 .env.local。",
      };
    });
    const known = new Set(listed.filter((item) => item.channel === "api_key").map((item) => item.credentialRef));
    for (const [credentialRef, ready] of configured) {
      if (!ready || known.has(credentialRef)) continue;
      const provider = credentialRef.startsWith("key:") ? credentialRef.slice(4) : credentialRef;
      listed.push({
        provider,
        providerLabel: provider,
        channel: "api_key",
        modelId: "",
        modelLabel: "手填模型",
        credentialRef,
        ready: false,
        hint: "已配置，选定后才会检查模型。",
      });
    }
    return listed;
  },

  async check(input: CheckInput, now: string, signal?: AbortSignal): Promise<ModelBinding> {
    if (input.channel === "cli") return checkBindingSync(input, now);
    const credentialRef = input.credentialRef ?? defaultCredentialRef("api_key", input.provider);
    const invalid = invalidStoredKey(input.provider);
    if (invalid) {
      return {
        provider: input.provider,
        modelId: input.modelId,
        channel: input.channel,
        credentialRef,
        availability: "unverified",
        checkedAt: now,
        checkError: invalid,
        keySource: "user",
      };
    }
    try {
      const response = await transport("/api/providers/check", {
        method: "POST",
        headers: { "content-type": "application/json", ...userKeyHeader(input.provider) },
        body: JSON.stringify({ credentialRef, modelId: input.modelId }),
        signal,
      });
      const body = (await response.json().catch(() => null)) as {
        availability?: ModelBinding["availability"];
        checkError?: ModelBinding["checkError"];
        latencyMs?: number;
        usage?: { inputTokens: number; outputTokens: number } | null;
        keySource?: ModelBinding["keySource"];
      } | null;
      if (!response.ok && response.status >= 500) {
        const checkError = body?.checkError?.code
          ? body.checkError
          : { code: "server_error" as const, message: ERROR_TEXT.server_error, httpStatus: null };
        return {
          provider: input.provider,
          modelId: input.modelId,
          channel: input.channel,
          credentialRef,
          availability: body?.availability === "missing_key" ? "missing_key" : "unverified",
          checkedAt: now,
          checkError,
          checkLatencyMs: body?.latencyMs,
          keySource: body?.keySource,
        };
      }
      checkUsage.set(`${credentialRef}:${input.modelId}`, body?.usage ?? null);
      return {
        provider: input.provider,
        modelId: input.modelId,
        channel: "api_key",
        credentialRef,
        availability: body?.availability ?? "unverified",
        checkedAt: now,
        checkError: body?.availability === "ok" ? null : body?.checkError ?? null,
        checkLatencyMs: body?.latencyMs,
        keySource: body?.keySource,
      };
    } catch {
      return unreachable(input, now);
    }
  },

  async invoke(request: InvokeRequest): Promise<InvokeResult> {
    const provider = request.credentialRef.startsWith("key:") ? request.credentialRef.slice(4) : "";
    const invalid = invalidStoredKey(provider);
    if (invalid) {
      return {
        ok: false,
        usage: null,
        latencyMs: 0,
        attempts: 1,
        error: invalid,
        keySource: "user",
      };
    }
    try {
      const response = await transport("/api/providers/invoke", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...userKeyHeader(provider),
        },
        body: JSON.stringify({
          credentialRef: request.credentialRef,
          modelId: request.modelId,
          system: request.system,
          messages: request.messages,
          maxOutputTokens: request.maxOutputTokens,
          timeoutMs: request.timeoutMs,
        }),
      });
      const body = (await response.json()) as InvokeResult;
      if (body && typeof body.ok === "boolean") return body;
      return {
        ok: false,
        usage: null,
        latencyMs: 0,
        attempts: 1,
        error: { code: "network", message: errorMessage("network") },
      };
    } catch {
      return {
        ok: false,
        usage: null,
        latencyMs: 0,
        attempts: 1,
        error: { code: "network", message: errorMessage("network") },
      };
    }
  },

  saveApiKey() {
    return apiViews()[0] ?? mock.credentialViews()[0]!;
  },

  credentialViews() {
    const cli = mock.credentialViews().filter((item) => item.channel === "cli");
    return [...cli, ...apiViews()];
  },

  uninstallCli(provider: string) {
    mock.uninstallCli(provider);
  },
  installCli(provider: string) {
    mock.installCli(provider);
  },
  markRefDown(credentialRef: string) {
    mock.markRefDown(credentialRef);
  },
  restoreRef(credentialRef: string) {
    mock.restoreRef(credentialRef);
  },
  revokeKey(credentialRef: string) {
    mock.revokeKey(credentialRef);
  },
  projectDataLeaksSecret(data: unknown) {
    return mock.projectDataLeaksSecret(data);
  },
};

export function getProviderAdapter(): ProviderAdapter {
  return httpAdapter;
}

function invalidStoredKey(provider: string): { code: "bad_key_format"; httpStatus: 400; message: string } | null {
  if (!isOfficialProvider(provider)) return null;
  if (classifyUserKey(readUserKeySecret(provider)) !== "invalid") return null;
  return { code: "bad_key_format", httpStatus: 400, message: errorMessage("bad_key_format") };
}

function userKeyHeader(provider: string): Record<string, string> {
  if (!isOfficialProvider(provider)) return {};
  const secret = readUserKeySecret(provider);
  if (classifyUserKey(secret) !== "present" || !secret) return {};
  return { "x-console-key": secret };
}

export function checkModel(input: CheckInput, now: string, signal?: AbortSignal) {
  return getProviderAdapter().check(input, now, signal);
}

export function invokeModel(request: InvokeRequest) {
  return getProviderAdapter().invoke(request);
}

export const CREDENTIALS_TIMEOUT_MS = 10_000;

export async function fetchCredentialProbe(options?: { timeoutMs?: number }): Promise<
  | {
      ok: true;
      configured: { credentialRef: string; provider: string; configured: boolean; missing?: string[] }[];
      shared: { provider: string; sharedAvailable: boolean }[];
    }
  | { ok: false }
> {
  const timeoutMs = options?.timeoutMs ?? CREDENTIALS_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await transport("/api/providers/credentials", {
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false };
    const body = (await response.json()) as {
      providers?: { provider: string; sharedAvailable?: boolean }[];
    };
    const configuredRows = Array.isArray(body.providers)
      ? body.providers.map((item) => ({
          credentialRef: `key:${item.provider}`,
          provider: item.provider,
          configured: item.sharedAvailable === true || Boolean(readUserKeySecret(item.provider)),
        }))
      : [];
    rememberCredentials(configuredRows);
    return {
      ok: true,
      configured: configuredRows,
      shared: (body.providers ?? []).map((item) => ({
        provider: item.provider,
        sharedAvailable: item.sharedAvailable === true,
      })),
    };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}
