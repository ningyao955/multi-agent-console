import "server-only";

import type { CheckError, ErrorCode } from "@/lib/domain/project";
import { errorMessage, providerEnvToken, RETRYABLE_CODES } from "./errors";
import { guardHeaders } from "./guard";
import { classifyUserKey, isOfficialProvider, officialBaseURL, OFFICIAL_TARGETS, sharedKeysAllowed } from "./official";
import type { CheckMethod, ProviderKind } from "./protocol-kinds";
import type { InvokeRequest, InvokeResult, TokenUsage } from "./types";

export type { CheckMethod, ProviderKind } from "./protocol-kinds";

export interface ProviderConfig {
  credentialRef: string;
  provider: string;
  kind: ProviderKind;
  baseURL: string;
  apiKey: string;
  checkMethod: CheckMethod;
}

export type KeySource = "user" | "shared" | "none";

export interface SafeLogEntry {
  route: "credentials" | "check" | "invoke";
  code?: string;
  httpStatus?: number | null;
  latencyMs: number;
  keySource?: KeySource;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const KNOWN_PROVIDERS = ["openai", "anthropic", "deepseek", "google", "xai"];

export function resolveProviderConfig(
  credentialRef: string,
  env: Record<string, string | undefined>,
): ProviderConfig | null {
  if (!credentialRef.startsWith("key:")) return null;
  const provider = credentialRef.slice("key:".length);
  if (!provider) return null;
  const token = providerEnvToken(provider);
  const apiKey = env[`CONSOLE_KEY_${token}`]?.trim();
  const kindRaw = env[`CONSOLE_KIND_${token}`]?.trim();
  const baseRaw = env[`CONSOLE_BASEURL_${token}`]?.trim();
  const checkRaw = env[`CONSOLE_CHECK_${token}`]?.trim();
  if (!apiKey) return null;

  let kind: ProviderKind | null = null;
  if (kindRaw === "openai_compatible" || kindRaw === "anthropic") kind = kindRaw;
  else if (!kindRaw && provider === "openai") kind = "openai_compatible";
  else if (!kindRaw && provider === "anthropic") kind = "anthropic";
  else return null;

  let baseURL = baseRaw?.replace(/\/+$/, "") ?? "";
  if (!baseURL && provider === "openai") baseURL = "https://api.openai.com/v1";
  if (!baseURL && provider === "anthropic") baseURL = "https://api.anthropic.com";
  if (!baseURL) return null;

  const checkMethod: CheckMethod = checkRaw === "min_call" ? "min_call" : "list_models";
  return { credentialRef, provider, kind, baseURL, apiKey, checkMethod };
}

export function userKeyConfig(
  provider: string,
  apiKey: string,
  env: Record<string, string | undefined>,
): ProviderConfig | null {
  if (!isOfficialProvider(provider)) return null;
  const target = OFFICIAL_TARGETS[provider];
  return {
    credentialRef: `key:${provider}`,
    provider,
    kind: target.kind,
    baseURL: officialBaseURL(provider, env),
    apiKey,
    checkMethod: "list_models",
  };
}

export function selectProviderConfig(
  credentialRef: string,
  env: Record<string, string | undefined>,
  userKey: string | null,
): { config: ProviderConfig; keySource: "user" | "shared" } | { config: null; keySource: "none" } {
  const provider = credentialRef.startsWith("key:") ? credentialRef.slice("key:".length) : "";
  if (userKey && isOfficialProvider(provider)) {
    const config = userKeyConfig(provider, userKey, env);
    if (config) return { config, keySource: "user" };
  }
  if (sharedKeysAllowed(env)) {
    const config = resolveProviderConfig(credentialRef, env);
    if (config) return { config, keySource: "shared" };
  }
  return { config: null, keySource: "none" };
}

export function missingCredentialError(
  credentialRef: string,
  env: Record<string, string | undefined>,
): { code: "no_key" | "incomplete"; message: string } {
  const provider = credentialRef.startsWith("key:") ? credentialRef.slice("key:".length) : credentialRef;
  const gaps = credentialGaps(provider, env);
  const keyName = `CONSOLE_KEY_${providerEnvToken(provider)}`;
  if (gaps.length === 0 || gaps.includes(keyName)) {
    return { code: "no_key", message: errorMessage("no_key") };
  }
  return { code: "incomplete", message: incompleteMessage(gaps) };
}

export function credentialGaps(provider: string, env: Record<string, string | undefined>): string[] {
  const token = providerEnvToken(provider);
  const missing: string[] = [];
  if (!env[`CONSOLE_KEY_${token}`]?.trim()) missing.push(`CONSOLE_KEY_${token}`);
  const kindRaw = env[`CONSOLE_KIND_${token}`]?.trim();
  const kindReady = kindRaw === "openai_compatible" || kindRaw === "anthropic" || (!kindRaw && (provider === "openai" || provider === "anthropic"));
  if (!kindReady) missing.push(`CONSOLE_KIND_${token}`);
  const baseRaw = env[`CONSOLE_BASEURL_${token}`]?.trim();
  if (!baseRaw && provider !== "openai" && provider !== "anthropic") missing.push(`CONSOLE_BASEURL_${token}`);
  return missing;
}

export function listSharedAvailability(env: Record<string, string | undefined>) {
  const providers = new Set<string>(["openai", "anthropic", "deepseek", "google", "xai"]);
  for (const name of Object.keys(env)) {
    const match = /^CONSOLE_(?:KEY|KIND|BASEURL|CHECK)_([A-Z0-9_]+)$/.exec(name);
    if (!match?.[1]) continue;
    providers.add(match[1].toLowerCase());
  }
  const allowed = sharedKeysAllowed(env);
  return [...providers].map((provider) => ({
    provider,
    sharedAvailable: allowed && credentialGaps(provider, env).length === 0,
  }));
}

export function listCredentialStatus(env: Record<string, string | undefined>) {
  const providers = new Set(KNOWN_PROVIDERS);
  for (const name of Object.keys(env)) {
    const match = /^CONSOLE_(?:KEY|KIND|BASEURL|CHECK)_([A-Z0-9_]+)$/.exec(name);
    if (!match?.[1]) continue;
    providers.add(match[1].toLowerCase());
  }
  return [...providers].map((provider) => {
    const missing = credentialGaps(provider, env);
    return {
      credentialRef: `key:${provider}`,
      provider,
      configured: missing.length === 0,
      missing,
    };
  });
}

/** Cancel a retry wait when the browser aborts the invoke request. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

/** Fixed incomplete copy. Names only, never env values. Shared by check and invoke. */
export function incompleteMessage(missingNames: string[]): string {
  return `服务端配置不完整，还缺 ${missingNames.join("、")}`;
}

function browserStatus(code: ErrorCode, upstream: number | null | undefined): number | null {
  if (code === "timeout") return null;
  return upstream ?? null;
}

function failure(
  code: ErrorCode,
  httpStatus: number | null | undefined,
  latencyMs: number,
  attempts: number,
  message?: string,
): InvokeResult {
  const status = browserStatus(code, httpStatus);
  return {
    ok: false,
    usage: null,
    latencyMs,
    attempts,
    error: {
      code,
      httpStatus: status,
      message: message ?? errorMessage(code, status),
    },
  };
}

function checkFailure(code: ErrorCode, httpStatus: number | null, message?: string, retryAfterMs?: number | null): CheckError {
  const status = browserStatus(code, httpStatus);
  return {
    code,
    httpStatus: status,
    message: message ?? errorMessage(code, status),
    ...(retryAfterMs != null ? { retryAfterMs } : {}),
  };
}

export function classifyStatus(status: number): ErrorCode {
  if (status === 401 || status === 403) return "auth_failed";
  if (status === 404) return "model_not_found";
  if (status === 400 || status === 413 || status === 422) return "bad_request";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "bad_base_url";
}

export function classifyThrown(error: unknown): ErrorCode {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timeout";
  const code = (error as { cause?: { code?: string }; code?: string }).cause?.code ?? (error as { code?: string }).code;
  if (code === "ENOTFOUND" || code === "ECONNREFUSED" || code === "EAI_AGAIN" || code === "ENETUNREACH") {
    return "bad_base_url";
  }
  return "network";
}

function readUsage(value: unknown, inputKey: string, outputKey: string): TokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const input = record[inputKey];
  const output = record[outputKey];
  if (typeof input !== "number" || typeof output !== "number") return null;
  return { inputTokens: input, outputTokens: output };
}

async function readJson(response: Response): Promise<unknown | "not-json"> {
  const text = await response.text();
  if (!text.trim()) return "not-json";
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return "not-json";
  }
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1000);
}

async function upstream(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parent?: AbortSignal,
): Promise<{ response: Response } | { error: ErrorCode | "aborted" }> {
  if (parent?.aborted) return { error: "aborted" };
  const timeout = AbortSignal.timeout(timeoutMs);
  const controller = new AbortController();
  const abort = () => controller.abort();
  timeout.addEventListener("abort", abort, { once: true });
  parent?.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetchImpl(url, { ...init, redirect: "error", signal: controller.signal });
    return { response };
  } catch (error) {
    if (parent?.aborted) return { error: "aborted" };
    return { error: classifyThrown(error) };
  } finally {
    timeout.removeEventListener("abort", abort);
    parent?.removeEventListener("abort", abort);
  }
}

function authHeaders(config: ProviderConfig): Record<string, string> {
  if (config.kind === "anthropic") {
    return {
      "content-type": "application/json",
      "x-api-key": config.apiKey,
      "anthropic-version": "2023-06-01",
    };
  }
  return {
    "content-type": "application/json",
    authorization: `Bearer ${config.apiKey}`,
  };
}

export interface CheckUpstreamResult {
  availability: "ok" | "missing_key" | "unverified";
  checkError: CheckError | null;
  latencyMs: number;
  usage: TokenUsage | null;
  httpStatus?: number | null;
}

export async function checkUpstream(
  config: ProviderConfig,
  modelId: string,
  fetchImpl: FetchLike,
): Promise<CheckUpstreamResult> {
  const started = Date.now();
  if (config.checkMethod === "min_call") {
    const invoked = await invokeOnce(config, {
      credentialRef: config.credentialRef,
      modelId,
      system: "ping",
      messages: [{ role: "user", content: "ping" }],
      maxOutputTokens: 1,
      timeoutMs: 10_000,
    }, fetchImpl);
    return {
      availability: invoked.ok ? "ok" : invoked.error?.code === "no_key" || invoked.error?.code === "auth_failed" ? "missing_key" : "unverified",
      checkError: invoked.ok || !invoked.error
        ? null
        : checkFailure(invoked.error.code, invoked.error.httpStatus ?? null, invoked.error.message),
      latencyMs: Date.now() - started,
      usage: invoked.usage,
      httpStatus: invoked.error?.code === "timeout" ? undefined : invoked.error?.httpStatus,
    };
  }
  const headers = authHeaders(config);
  const url =
    config.kind === "anthropic"
      ? `${config.baseURL}/v1/models/${encodeModelPath(modelId)}`
      : `${config.baseURL}/models`;
  const result = await upstream(fetchImpl, url, { method: "GET", headers }, 10_000);
  const latencyMs = Date.now() - started;
  if ("error" in result) {
    if (result.error === "aborted") {
      return {
        availability: "unverified",
        checkError: checkFailure("timeout", null),
        latencyMs,
        usage: null,
      };
    }
    const code = result.error;
    return {
      availability: code === "auth_failed" ? "missing_key" : "unverified",
      checkError: checkFailure(code, null),
      latencyMs,
      usage: null,
    };
  }
  const status = result.response.status;
  if (status !== 200) {
    const code = classifyStatus(status);
    const availability = code === "auth_failed" ? "missing_key" : "unverified";
    return {
      availability,
      checkError: checkFailure(code, status, undefined, retryAfterMs(result.response.headers.get("retry-after")) ?? null),
      latencyMs,
      usage: null,
      httpStatus: status,
    };
  }
  const body = await readJson(result.response);
  if (body === "not-json") {
    return {
      availability: "unverified",
      checkError: checkFailure("bad_base_url", status),
      latencyMs,
      usage: null,
      httpStatus: status,
    };
  }
  if (config.kind === "anthropic") {
    return { availability: "ok", checkError: null, latencyMs, usage: null, httpStatus: status };
  }
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    return {
      availability: "unverified",
      checkError: checkFailure("bad_base_url", status),
      latencyMs,
      usage: null,
      httpStatus: status,
    };
  }
  const found = data.some((item) => item && typeof item === "object" && (item as { id?: unknown }).id === modelId);
  if (!found) {
    return {
      availability: "unverified",
      checkError: checkFailure("model_not_found", status),
      latencyMs,
      usage: null,
      httpStatus: status,
    };
  }
  return { availability: "ok", checkError: null, latencyMs, usage: null, httpStatus: status };
}

interface Attempt {
  ok: boolean;
  text?: string;
  usage: TokenUsage | null;
  code?: ErrorCode;
  aborted?: boolean;
  httpStatus?: number;
  retryAfterMs?: number;
  latencyMs: number;
}

async function oneAttempt(
  config: ProviderConfig,
  request: InvokeRequest,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<Attempt> {
  const started = Date.now();
  const headers = authHeaders(config);
  const timeoutMs = Math.min(Math.max(request.timeoutMs || 60_000, 1), 60_000);
  const url =
    config.kind === "anthropic" ? `${config.baseURL}/v1/messages` : `${config.baseURL}/chat/completions`;
  const maxTokens = Math.min(Math.max(request.maxOutputTokens || 1, 1), 2000);
  const body =
    config.kind === "anthropic"
      ? {
          model: request.modelId,
          max_tokens: maxTokens,
          system: request.system,
          messages: request.messages,
        }
      : {
          model: request.modelId,
          max_tokens: maxTokens,
          messages: [{ role: "system", content: request.system }, ...request.messages],
        };
  const result = await upstream(
    fetchImpl,
    url,
    { method: "POST", headers, body: JSON.stringify(body) },
    timeoutMs,
    signal,
  );
  const latencyMs = Date.now() - started;
  if ("error" in result) {
    if (result.error === "aborted") return { ok: false, usage: null, aborted: true, latencyMs };
    return { ok: false, usage: null, code: result.error, latencyMs };
  }
  const status = result.response.status;
  if (status !== 200) {
    return {
      ok: false,
      usage: null,
      code: classifyStatus(status),
      httpStatus: status,
      retryAfterMs: retryAfterMs(result.response.headers.get("retry-after")),
      latencyMs,
    };
  }
  const parsed = await readJson(result.response);
  if (parsed === "not-json") {
    return { ok: false, usage: null, code: "bad_base_url", httpStatus: status, latencyMs };
  }
  if (config.kind === "anthropic") {
    const content = (parsed as { content?: unknown }).content;
    const usage = readUsage((parsed as { usage?: unknown }).usage, "input_tokens", "output_tokens");
    if (!Array.isArray(content)) return { ok: false, usage: null, code: "bad_base_url", httpStatus: status, latencyMs };
    const text = content
      .map((block) => (block && typeof block === "object" ? (block as { text?: unknown }).text : undefined))
      .filter((item): item is string => typeof item === "string")
      .join("");
    if (!text) return { ok: false, usage: null, code: "bad_base_url", httpStatus: status, latencyMs };
    return { ok: true, text, usage, latencyMs };
  }
  const choice = (parsed as { choices?: { message?: { content?: unknown } }[] }).choices?.[0];
  const text = choice?.message?.content;
  const usage = readUsage((parsed as { usage?: unknown }).usage, "prompt_tokens", "completion_tokens");
  if (typeof text !== "string") return { ok: false, usage: null, code: "bad_base_url", httpStatus: status, latencyMs };
  return { ok: true, text, usage, latencyMs };
}

export async function invokeOnce(
  config: ProviderConfig,
  request: InvokeRequest,
  fetchImpl: FetchLike,
): Promise<InvokeResult> {
  const last = await oneAttempt(config, request, fetchImpl);
  if (last.ok && last.text != null) {
    return { ok: true, text: last.text, usage: last.usage, latencyMs: last.latencyMs, attempts: 1 };
  }
  const code = last.code ?? "network";
  const result = failure(code, last.httpStatus, last.latencyMs, 1);
  if (last.retryAfterMs != null && result.error) result.error.retryAfterMs = last.retryAfterMs;
  return result;
}

function stopped(spent: number, attempts: number, last: Attempt | null): InvokeResult {
  const result = failure("timeout", null, spent, attempts);
  if (last?.latencyMs != null) result.lastLatencyMs = last.latencyMs;
  return result;
}

export async function invokeUpstream(
  config: ProviderConfig,
  request: InvokeRequest,
  fetchImpl: FetchLike,
  sleep: Sleep,
  signal?: AbortSignal,
): Promise<InvokeResult> {
  const schedule = [1000, 2000];
  let attempts = 0;
  let spent = 0;
  let last: Attempt | null = null;
  while (attempts < 3) {
    if (signal?.aborted) return stopped(spent, attempts, last);
    attempts += 1;
    last = await oneAttempt(config, request, fetchImpl, signal);
    spent += last.latencyMs;
    if (last.aborted || signal?.aborted) return stopped(spent, attempts, last);
    if (last.ok && last.text != null) {
      return {
        ok: true,
        text: last.text,
        usage: last.usage,
        latencyMs: spent,
        lastLatencyMs: last.latencyMs,
        attempts,
      };
    }
    const code = last.code ?? "network";
    const retryable = RETRYABLE_CODES.has(code);
    const tooLong = code === "rate_limited" && last.retryAfterMs != null && last.retryAfterMs > 20_000;
    if (!retryable || tooLong || attempts === 3) {
      const result = failure(code, last.httpStatus, spent, attempts);
      if (last.retryAfterMs != null && result.error) result.error.retryAfterMs = last.retryAfterMs;
      result.lastLatencyMs = last.latencyMs;
      return result;
    }
    const wait =
      last.retryAfterMs != null && last.retryAfterMs <= 20_000 ? last.retryAfterMs : schedule[attempts - 1] ?? 2000;
    try {
      await sleep(wait, signal);
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        return stopped(spent, attempts, last);
      }
      throw error;
    }
    if (signal?.aborted) return stopped(spent, attempts, last);
    spent += wait;
  }
  const result = failure(last?.code ?? "network", last?.httpStatus, spent, attempts);
  if (last) result.lastLatencyMs = last.latencyMs;
  return result;
}

/** Model ids travel in a single path segment. Encoding stops ../ ? # and %2F from rewriting the path. */
export function encodeModelPath(modelId: string): string {
  return encodeURIComponent(modelId);
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function readUserKey(request: Request): { state: "absent" } | { state: "invalid" } | { state: "present"; key: string } {
  const value = request.headers.get("x-console-key");
  const state = classifyUserKey(value);
  if (state === "present" && value) return { state: "present", key: value };
  if (state === "invalid") return { state: "invalid" };
  return { state: "absent" };
}

function logLine(
  log: (entry: SafeLogEntry) => void,
  entry: SafeLogEntry,
) {
  log(entry);
}

export async function handleCredentials(
  request: Request,
  env: Record<string, string | undefined>,
  log: (entry: SafeLogEntry) => void = () => undefined,
): Promise<Response> {
  const started = Date.now();
  if (request.method.toUpperCase() !== "GET") return json({ error: "method_not_allowed" }, 405);
  const guard = guardHeaders(request, env.CONSOLE_ALLOWED_HOSTS);
  if (!guard.ok) {
    logLine(log, { route: "credentials", code: guard.status === 415 ? "unsupported_media_type" : "forbidden", httpStatus: guard.status, latencyMs: Date.now() - started, keySource: "none" });
    return json({ error: guard.status === 415 ? "unsupported_media_type" : "forbidden" }, guard.status);
  }
  logLine(log, { route: "credentials", code: "ok", httpStatus: 200, latencyMs: Date.now() - started, keySource: "none" });
  return json({ providers: listSharedAvailability(env) });
}

export async function handleCheck(
  request: Request,
  env: Record<string, string | undefined>,
  fetchImpl: FetchLike,
  log: (entry: SafeLogEntry) => void = () => undefined,
): Promise<Response> {
  const started = Date.now();
  if (request.method.toUpperCase() !== "POST") return json({ error: "method_not_allowed" }, 405);
  const guard = guardHeaders(request, env.CONSOLE_ALLOWED_HOSTS);
  if (!guard.ok) {
    logLine(log, { route: "check", code: guard.status === 415 ? "unsupported_media_type" : "forbidden", httpStatus: guard.status, latencyMs: Date.now() - started, keySource: "none" });
    return json({ error: guard.status === 415 ? "unsupported_media_type" : "forbidden" }, guard.status);
  }
  const userKey = readUserKey(request);
  if (userKey.state === "invalid") {
    logLine(log, { route: "check", code: "bad_key_format", httpStatus: 400, latencyMs: Date.now() - started, keySource: "user" });
    return json({
      availability: "unverified",
      checkError: checkFailure("bad_key_format", 400, errorMessage("bad_key_format")),
      latencyMs: Date.now() - started,
      usage: null,
      keySource: "user",
    }, 400);
  }
  const body = (await request.json().catch(() => null)) as { credentialRef?: unknown; modelId?: unknown; baseURL?: unknown } | null;
  const credentialRef = typeof body?.credentialRef === "string" ? body.credentialRef : "";
  const modelId = typeof body?.modelId === "string" ? body.modelId : "";
  if (!credentialRef || !modelId) {
    const message = errorMessage("bad_request");
    logLine(log, { route: "check", code: "bad_request", httpStatus: 400, latencyMs: Date.now() - started, keySource: userKey.state === "present" ? "user" : "none" });
    return json({
      availability: "unverified",
      checkError: checkFailure("bad_request", 400, message),
      latencyMs: Date.now() - started,
      usage: null,
      keySource: userKey.state === "present" ? "user" : "none",
    }, 400);
  }
  const selected = selectProviderConfig(credentialRef, env, userKey.state === "present" ? userKey.key : null);
  if (!selected.config) {
    const gap = sharedKeysAllowed(env)
      ? missingCredentialError(credentialRef, env)
      : { code: "no_key" as const, message: errorMessage("no_key") };
    const checkError = checkFailure(gap.code, null, gap.message);
    const availability = checkError.code === "no_key" ? "missing_key" : "unverified";
    const keySource = checkError.code === "incomplete" ? "shared" : "none";
    logLine(log, {
      route: "check",
      code: checkError.code,
      httpStatus: loggedHttpStatus({ code: checkError.code }),
      latencyMs: Date.now() - started,
      keySource,
    });
    return json({ availability, checkError, latencyMs: Date.now() - started, usage: null, keySource });
  }
  const checked = await checkUpstream(selected.config, modelId, fetchImpl);
  const checkCode = checked.checkError?.code ?? "ok";
  logLine(log, {
    route: "check",
    code: checkCode,
    httpStatus: loggedHttpStatus({ code: checkCode, httpStatus: checked.httpStatus }),
    latencyMs: checked.latencyMs,
    keySource: selected.keySource,
  });
  return json({
    availability: checked.availability,
    checkError: checked.checkError,
    latencyMs: checked.latencyMs,
    usage: checked.usage,
    keySource: selected.keySource,
  });
}

export async function handleInvoke(
  request: Request,
  env: Record<string, string | undefined>,
  fetchImpl: FetchLike,
  sleep: Sleep,
  log: (entry: SafeLogEntry) => void = () => undefined,
): Promise<Response> {
  const started = Date.now();
  if (request.method.toUpperCase() !== "POST") return json({ error: "method_not_allowed" }, 405);
  const guard = guardHeaders(request, env.CONSOLE_ALLOWED_HOSTS);
  if (!guard.ok) {
    logLine(log, { route: "invoke", code: guard.status === 415 ? "unsupported_media_type" : "forbidden", httpStatus: guard.status, latencyMs: Date.now() - started, keySource: "none" });
    return json({ error: guard.status === 415 ? "unsupported_media_type" : "forbidden" }, guard.status);
  }
  const userKey = readUserKey(request);
  if (userKey.state === "invalid") {
    const result = failure("bad_key_format", 400, Date.now() - started, 1, errorMessage("bad_key_format"));
    logLine(log, { route: "invoke", code: "bad_key_format", httpStatus: 400, latencyMs: result.latencyMs, keySource: "user" });
    return json({ ...result, keySource: "user" }, 400);
  }
  const raw = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const credentialRef = typeof raw?.credentialRef === "string" ? raw.credentialRef : "";
  const modelId = typeof raw?.modelId === "string" ? raw.modelId : "";
  const system = typeof raw?.system === "string" ? raw.system : "";
  const messages = Array.isArray(raw?.messages) ? raw.messages : null;
  const validMessages =
    messages?.every(
      (item) =>
        item &&
        typeof item === "object" &&
        ((item as { role?: unknown }).role === "user" || (item as { role?: unknown }).role === "assistant") &&
        typeof (item as { content?: unknown }).content === "string",
    ) ?? false;
  if (!credentialRef || !modelId || !validMessages) {
    const result = failure("bad_request", 400, Date.now() - started, 1);
    const keySource = userKey.state === "present" ? "user" : "none";
    logLine(log, { route: "invoke", code: "bad_request", httpStatus: 400, latencyMs: result.latencyMs, keySource });
    return json({ ...result, keySource }, 400);
  }
  const selected = selectProviderConfig(credentialRef, env, userKey.state === "present" ? userKey.key : null);
  if (!selected.config) {
    const checkError = sharedKeysAllowed(env)
      ? missingCredentialError(credentialRef, env)
      : { code: "no_key" as const, message: errorMessage("no_key") };
    const result = failure(checkError.code, undefined, Date.now() - started, 1, checkError.message);
    const keySource = checkError.code === "incomplete" ? "shared" : "none";
    logLine(log, {
      route: "invoke",
      code: checkError.code,
      httpStatus: loggedHttpStatus({ code: checkError.code }),
      latencyMs: result.latencyMs,
      keySource,
    });
    return json({ ...result, keySource });
  }
  const config = selected.config;
  const requestBody: InvokeRequest = {
    credentialRef,
    modelId,
    system,
    messages: (messages as InvokeRequest["messages"]).map((item) => ({ role: item.role, content: item.content })),
    maxOutputTokens: typeof raw?.maxOutputTokens === "number" ? raw.maxOutputTokens : 2000,
    timeoutMs: typeof raw?.timeoutMs === "number" ? raw.timeoutMs : 60_000,
  };
  const result = await invokeUpstream(config, requestBody, fetchImpl, sleep, request.signal);
  const aborted = request.signal.aborted;
  logLine(log, {
    route: "invoke",
    code: invokeLogCode(aborted, result),
    httpStatus: invokeLogStatus(aborted, result),
    latencyMs: result.latencyMs,
    keySource: selected.keySource,
  });
  return json({ ...result, keySource: selected.keySource });
}

export function invokeLogCode(aborted: boolean, result: { ok: boolean; error?: { code?: string } }): string {
  if (aborted) return "aborted";
  if (result.ok) return "ok";
  return result.error?.code ?? "network";
}

/**
 * A status the upstream actually returned is kept.
 * A timeout we classified ourselves, with no response, is 504.
 * Every other miss (network, connection refused, no key) is null.
 */
export function loggedHttpStatus(input: {
  code?: string;
  httpStatus?: number | null;
  aborted?: boolean;
}): number | null {
  if (input.aborted) return null;
  if (input.httpStatus != null) return input.httpStatus;
  if (input.code === "timeout") return 504;
  if (input.code === "ok") return 200;
  return null;
}

export function invokeLogStatus(
  aborted: boolean,
  result: { ok: boolean; error?: { code?: string; httpStatus?: number | null } },
): number | null {
  if (aborted || result.ok) return loggedHttpStatus({ aborted, code: result.ok ? "ok" : "aborted", httpStatus: result.ok ? 200 : null });
  return loggedHttpStatus({ code: result.error?.code, httpStatus: result.error?.httpStatus });
}

export function logSafe(entry: SafeLogEntry): void {
  console.info(
    JSON.stringify({
      route: entry.route,
      code: entry.code ?? "ok",
      httpStatus: entry.httpStatus ?? null,
      latencyMs: entry.latencyMs,
      keySource: entry.keySource ?? "none",
    }),
  );
}
