import type { ErrorCode } from "@/lib/domain/project";
import { KEY_FORMAT, NO_KEY_HINT } from "@/lib/ui-terms";

/** Fixed copy shared by checkError and invoke errors. No upstream text. */
export const ERROR_TEXT: Record<ErrorCode, string> = {
  no_key: NO_KEY_HINT,
  bad_key_format: KEY_FORMAT,
  incomplete: "服务端配置不完整，还缺协议或 baseURL",
  auth_failed: "key 无效或已失效",
  bad_base_url: "baseURL 无法连接，或不是该协议的服务",
  model_not_found: "该 key 下没有这个模型",
  bad_request: "请求被厂商拒绝（如上下文过长）",
  rate_limited: "被厂商限流",
  timeout: "请求超时",
  network: "网络中断",
  server_error: "厂商服务异常",
  console_unreachable: "服务端不可达",
};

export function errorMessage(code: ErrorCode | string, httpStatus?: number | null): string {
  const known = Object.prototype.hasOwnProperty.call(ERROR_TEXT, code)
    ? ERROR_TEXT[code as ErrorCode]
    : undefined;
  // Unknown codes must not fall through to the no_key sentence.
  const base = known ?? ERROR_TEXT.network;
  if (code === "console_unreachable" || code === "timeout" || httpStatus == null) return base;
  return `${base}（HTTP ${httpStatus}）`;
}

/** Drop a status suffix when the browser was not given a status. */
export function presentError(message: string, httpStatus?: number | null): string {
  if (httpStatus == null) return message.replace(/（HTTP [^）]*）/g, "");
  return message;
}

export function providerEnvToken(provider: string): string {
  return provider.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export const RETRYABLE_CODES = new Set<ErrorCode>([
  "rate_limited",
  "timeout",
  "network",
  "server_error",
]);

export const IMMEDIATE_OFFLINE_CODES = new Set<ErrorCode>([
  "no_key",
  "incomplete",
  "auth_failed",
  "model_not_found",
  "bad_base_url",
]);

export function availabilityForCode(code: ErrorCode): "missing_key" | "unverified" {
  if (code === "no_key" || code === "auth_failed") return "missing_key";
  return "unverified";
}
