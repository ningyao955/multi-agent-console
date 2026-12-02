import type { CheckError, ErrorCode } from "@/lib/domain/project";
import type { ToolName } from "@/lib/harness/protocol";
import { errorMessage } from "@/lib/providers/errors";
import { classifyUserKey, isOfficialProvider, officialBaseURL, OFFICIAL_TARGETS } from "@/lib/providers/official";
import type { ProviderKind } from "@/lib/providers/protocol-kinds";
import type { InvokeError, TokenUsage } from "@/lib/providers/types";

export interface ToolSchema {
  name: ToolName;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolCallRequest {
  id: string;
  name: ToolName;
  arguments: Record<string, unknown>;
}

export type LoopMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCallRequest[] }
  | { role: "tool"; toolCallId: string; name: ToolName; content: string; isError?: boolean };

export interface LlmTurnRequest {
  provider: string;
  modelId: string;
  apiKey: string;
  system: string;
  messages: LoopMessage[];
  tools: ToolSchema[];
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface LlmTurnResult {
  ok: boolean;
  text: string;
  toolCalls: ToolCallRequest[];
  usage: TokenUsage | null;
  error?: InvokeError;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function classifyStatus(status: number): ErrorCode {
  if (status === 401 || status === 403) return "auth_failed";
  if (status === 404) return "model_not_found";
  if (status === 400 || status === 413 || status === 422) return "bad_request";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "bad_base_url";
}

function classifyThrown(error: unknown): ErrorCode {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "timeout";
  }
  const code =
    (error as { cause?: { code?: string }; code?: string }).cause?.code ??
    (error as { code?: string }).code;
  if (
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "EAI_AGAIN" ||
    code === "ENETUNREACH"
  ) {
    return "bad_base_url";
  }
  return "network";
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1000);
}

function readUsage(value: unknown, inputKey: string, outputKey: string): TokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const input = record[inputKey];
  const output = record[outputKey];
  if (typeof input !== "number" || typeof output !== "number") return null;
  return { inputTokens: input, outputTokens: output };
}

function parseArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function toOpenAIMessages(system: string, messages: LoopMessage[]) {
  const wire: Record<string, unknown>[] = [{ role: "system", content: system }];
  for (const msg of messages) {
    if (msg.role === "user") {
      wire.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      const item: Record<string, unknown> = {
        role: "assistant",
        content: msg.content || null,
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        item.tool_calls = msg.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        }));
      }
      wire.push(item);
    } else if (msg.role === "tool") {
      wire.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: msg.content,
      });
    }
  }
  return wire;
}

function toAnthropicMessages(messages: LoopMessage[]) {
  const wire: Record<string, unknown>[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      wire.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      if (msg.content) blocks.push({ type: "text", text: msg.content });
      for (const call of msg.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: call.arguments,
        });
      }
      wire.push({ role: "assistant", content: blocks.length > 0 ? blocks : [{ type: "text", text: "" }] });
    } else if (msg.role === "tool") {
      const block = {
        type: "tool_result",
        tool_use_id: msg.toolCallId,
        content: msg.content,
        ...(msg.isError ? { is_error: true } : {}),
      };
      const prev = wire[wire.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as Record<string, unknown>[]).push(block);
      } else {
        wire.push({ role: "user", content: [block] });
      }
    }
  }
  return wire;
}

function fail(code: ErrorCode, httpStatus: number | null, retryAfter?: number): LlmTurnResult {
  return {
    ok: false,
    text: "",
    toolCalls: [],
    usage: null,
    error: {
      code,
      httpStatus: code === "timeout" ? null : httpStatus,
      ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
      message: errorMessage(code, code === "timeout" ? null : httpStatus),
    },
  };
}

export async function callLlmTurn(
  req: LlmTurnRequest,
  options?: {
    fetchImpl?: FetchLike;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
  },
): Promise<LlmTurnResult> {
  if (!isOfficialProvider(req.provider)) {
    return fail("bad_base_url", null);
  }
  const keyClass = classifyUserKey(req.apiKey);
  if (keyClass === "absent") return fail("no_key", 401);
  if (keyClass === "invalid") return fail("bad_key_format", 400);

  const fetchImpl = options?.fetchImpl ?? fetch;
  const env = options?.env ?? process.env;
  const target = OFFICIAL_TARGETS[req.provider];
  const baseURL = officialBaseURL(req.provider, env);
  const kind: ProviderKind = target.kind;
  const maxTokens = Math.min(Math.max(req.maxOutputTokens ?? 2000, 1), 8192);
  const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 60_000, 1), 120_000);

  const url =
    kind === "anthropic" ? `${baseURL}/v1/messages` : `${baseURL}/chat/completions`;

  const headers: Record<string, string> =
    kind === "anthropic"
      ? {
          "content-type": "application/json",
          "x-api-key": req.apiKey,
          "anthropic-version": "2023-06-01",
        }
      : {
          "content-type": "application/json",
          authorization: `Bearer ${req.apiKey}`,
        };

  const payload =
    kind === "anthropic"
      ? {
          model: req.modelId,
          max_tokens: maxTokens,
          system: req.system,
          messages: toAnthropicMessages(req.messages),
          ...(req.tools.length > 0
            ? {
                tools: req.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  input_schema: tool.parameters,
                })),
              }
            : {}),
        }
      : {
          model: req.modelId,
          max_tokens: maxTokens,
          messages: toOpenAIMessages(req.system, req.messages),
          ...(req.tools.length > 0
            ? {
                tools: req.tools.map((tool) => ({
                  type: "function",
                  function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  },
                })),
              }
            : {}),
        };

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  timeoutSignal.addEventListener("abort", onAbort, { once: true });
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "error",
      signal: controller.signal,
    });
  } catch (error) {
    if (options?.signal?.aborted) {
      return fail("timeout", null);
    }
    return fail(classifyThrown(error), null);
  } finally {
    timeoutSignal.removeEventListener("abort", onAbort);
    options?.signal?.removeEventListener("abort", onAbort);
  }

  if (response.status !== 200) {
    return fail(
      classifyStatus(response.status),
      response.status,
      retryAfterMs(response.headers.get("retry-after")),
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(await response.text()) as unknown;
  } catch {
    return fail("bad_base_url", response.status);
  }
  if (!body || typeof body !== "object") {
    return fail("bad_base_url", response.status);
  }

  if (kind === "anthropic") {
    const content = (body as { content?: unknown }).content;
    const usage = readUsage((body as { usage?: unknown }).usage, "input_tokens", "output_tokens");
    if (!Array.isArray(content)) return fail("bad_base_url", response.status);
    const texts: string[] = [];
    const toolCalls: ToolCallRequest[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        texts.push(rec.text);
      } else if (rec.type === "tool_use" && typeof rec.name === "string") {
        toolCalls.push({
          id: typeof rec.id === "string" && rec.id ? rec.id : `call-${toolCalls.length + 1}`,
          name: rec.name as ToolName,
          arguments: parseArguments(rec.input),
        });
      }
    }
    return { ok: true, text: texts.join(""), toolCalls, usage };
  }

  const choice = (
    body as {
      choices?: {
        message?: {
          content?: unknown;
          tool_calls?: {
            id?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          }[];
        };
      }[];
    }
  ).choices?.[0];
  const msg = choice?.message;
  if (!msg) return fail("bad_base_url", response.status);
  const usage = readUsage((body as { usage?: unknown }).usage, "prompt_tokens", "completion_tokens");
  const text = typeof msg.content === "string" ? msg.content : "";
  const toolCalls: ToolCallRequest[] = [];
  if (Array.isArray(msg.tool_calls)) {
    for (const call of msg.tool_calls) {
      const fnName = call?.function?.name;
      if (typeof fnName !== "string") continue;
      toolCalls.push({
        id: typeof call.id === "string" && call.id ? call.id : `call-${toolCalls.length + 1}`,
        name: fnName as ToolName,
        arguments: parseArguments(call.function?.arguments),
      });
    }
  }
  return { ok: true, text, toolCalls, usage };
}

export interface HarnessCheckResult {
  availability: "ok" | "missing_key" | "unverified";
  checkError: CheckError | null;
  latencyMs: number;
}

export async function checkModelWithKey(
  provider: string,
  modelId: string,
  apiKey: string | null,
  options?: {
    fetchImpl?: FetchLike;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
  },
): Promise<HarnessCheckResult> {
  const started = Date.now();
  if (!isOfficialProvider(provider)) {
    return {
      availability: "unverified",
      checkError: { code: "bad_base_url", httpStatus: null, message: errorMessage("bad_base_url") },
      latencyMs: Date.now() - started,
    };
  }
  const keyState = classifyUserKey(apiKey);
  if (keyState === "absent") {
    return {
      availability: "missing_key",
      checkError: { code: "no_key", httpStatus: null, message: errorMessage("no_key") },
      latencyMs: Date.now() - started,
    };
  }
  if (keyState === "invalid" || !apiKey) {
    return {
      availability: "missing_key",
      checkError: { code: "bad_key_format", httpStatus: 400, message: errorMessage("bad_key_format") },
      latencyMs: Date.now() - started,
    };
  }

  const target = OFFICIAL_TARGETS[provider];
  const baseURL = officialBaseURL(provider, options?.env ?? process.env);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const headers: Record<string, string> =
    target.kind === "anthropic"
      ? {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        }
      : {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        };

  const encoded = modelId.trim().split("/").map(encodeURIComponent).join("/");
  const url =
    target.kind === "anthropic" ? `${baseURL}/v1/models/${encoded}` : `${baseURL}/models`;

  const timeout = AbortSignal.timeout(10_000);
  const controller = new AbortController();
  const abort = () => controller.abort();
  timeout.addEventListener("abort", abort, { once: true });
  options?.signal?.addEventListener("abort", abort, { once: true });

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: controller.signal,
    });
  } catch (error) {
    const code = classifyThrown(error);
    return {
      availability: code === "auth_failed" ? "missing_key" : "unverified",
      checkError: {
        code,
        httpStatus: null,
        message: errorMessage(code, null),
      },
      latencyMs: Date.now() - started,
    };
  } finally {
    timeout.removeEventListener("abort", abort);
    options?.signal?.removeEventListener("abort", abort);
  }

  const latencyMs = Date.now() - started;
  if (response.status !== 200) {
    const code = classifyStatus(response.status);
    return {
      availability: code === "auth_failed" ? "missing_key" : "unverified",
      checkError: {
        code,
        httpStatus: response.status,
        retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
        message: errorMessage(code, response.status),
      },
      latencyMs,
    };
  }

  if (target.kind === "anthropic") {
    return { availability: "ok", checkError: null, latencyMs };
  }

  try {
    const parsed = JSON.parse(await response.text()) as { data?: unknown };
    if (!Array.isArray(parsed.data)) {
      return {
        availability: "unverified",
        checkError: { code: "bad_base_url", httpStatus: response.status, message: errorMessage("bad_base_url", response.status) },
        latencyMs,
      };
    }
    const found = parsed.data.some(
      (item) => item && typeof item === "object" && (item as { id?: unknown }).id === modelId.trim(),
    );
    if (!found) {
      return {
        availability: "unverified",
        checkError: {
          code: "model_not_found",
          httpStatus: response.status,
          message: errorMessage("model_not_found", response.status),
        },
        latencyMs,
      };
    }
    return { availability: "ok", checkError: null, latencyMs };
  } catch {
    return {
      availability: "unverified",
      checkError: { code: "bad_base_url", httpStatus: response.status, message: errorMessage("bad_base_url", response.status) },
      latencyMs,
    };
  }
}
