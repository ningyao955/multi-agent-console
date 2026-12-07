import type { ErrorCode } from "@/lib/domain/project";

export type KeySource = "user" | "shared";
export type KeyTone = "cinnabar" | "ochre" | "ink" | "green" | "blue";

export interface KeyStatusInput {
  keySource: KeySource;
  code?: ErrorCode | string | null;
  httpStatus?: number | null;
  modelId?: string;
  providerLabel: string;
  retryAfterMs?: number | null;
  missingNames?: string;
  sharedAvailable?: boolean;
  checking?: boolean;
  stored?: boolean;
  tail?: string | null;
  reachable?: boolean;
}

export interface KeyStatusView {
  chip: string;
  tone: KeyTone;
  line: string;
  showFailure: boolean;
  warn: boolean;
}

const KNOWN = new Set<string>([
  "auth_failed",
  "bad_key_format",
  "model_not_found",
  "bad_request",
  "bad_base_url",
  "incomplete",
  "rate_limited",
  "timeout",
  "network",
  "server_error",
  "console_unreachable",
  "aborted",
  "no_key",
]);

function http(status: number | null | undefined): string {
  if (status == null) return "";
  return `（HTTP ${status}）`;
}

function retrySentence(ms: number | null | undefined): string {
  if (ms != null && ms > 0) return `约 ${Math.ceil(ms / 1000)} 秒后可重试。`;
  return "请稍后重新查验。";
}

function applicable(code: string, source: KeySource): boolean {
  if (code === "incomplete" && source === "user") return false;
  if (code === "bad_key_format" && source === "shared") return false;
  if (code === "no_key") return false;
  return KNOWN.has(code);
}

/** U11′ cell, with the shared prefix from 第三轮补充 and the timeout text from 补充三. */
export function keyStatusLine(input: KeyStatusInput): string {
  const source = input.keySource;
  const code = input.code ?? "";
  const provider = input.providerLabel;
  const modelId = input.modelId ?? "";
  const names = input.missingNames ?? "";
  const status = input.httpStatus ?? null;
  const retry = retrySentence(input.retryAfterMs);
  if (!applicable(code, source)) {
    const mark = http(status);
    return source === "shared"
      ? `共享未过：查验结果异常${mark}。请稍后重新查验。`
      : `暂未查通：查验结果异常${mark}。请稍后重新查验。`;
  }
  if (code === "auth_failed") {
    const mark = http(status);
    if (source === "shared") return `共享未过：部署方的共享密钥无效或已失效${mark}。可以填自己的密钥。`;
    const tail = input.sharedAvailable ? "不会改用共享额度。" : "";
    return `查验未过：上游拒绝了这把密钥${mark}。请核对或替换。${tail}`;
  }
  if (code === "bad_key_format") {
    return `查验未过：密钥格式不对${http(status)}。只能是可见的 ASCII 字符（不含空格），长度不超过 512。`;
  }
  if (code === "model_not_found") {
    const mark = http(status);
    return source === "shared"
      ? `共享未过：共享密钥下没有 ${modelId}${mark}。请手填 modelId 或换模型。`
      : `查验未过：这把密钥下没有 ${modelId}${mark}。密钥本身可能没问题，请手填 modelId 或换模型。`;
  }
  if (code === "bad_request") {
    const mark = http(status);
    return source === "shared"
      ? `共享未过：请求被 ${provider} 拒绝${mark}。请换模型后再查验。`
      : `查验未过：请求被 ${provider} 拒绝${mark}。密钥本身可能没问题，请换模型后再查验。`;
  }
  if (code === "bad_base_url") {
    const mark = http(status);
    return source === "shared"
      ? `共享未过：连不上共享密钥配置的地址${mark}。这是部署方的设置问题，可以填自己的密钥。`
      : `暂未查通：连不上 ${provider} 的官方地址${mark}。不是你的密钥的问题，请稍后重新查验。`;
  }
  if (code === "incomplete") {
    return `共享未过：部署方的共享配置不完整，缺 ${names}。可以填自己的密钥。`;
  }
  if (code === "rate_limited") {
    const mark = http(status);
    return source === "shared"
      ? `共享未过：共享额度被限流${mark}。${retry}也可以填自己的密钥。`
      : `暂未查通：被 ${provider} 限流${mark}。${retry}`;
  }
  if (code === "timeout") {
    return source === "shared"
      ? "共享未过：请求超时。请稍后重新查验。"
      : "暂未查通：请求超时。请稍后重新查验。";
  }
  if (code === "network") {
    const mark = http(status);
    return source === "shared"
      ? `共享未过：网络中断${mark}。请检查网络后重新查验。`
      : `暂未查通：网络中断${mark}。请检查网络后重新查验。`;
  }
  if (code === "server_error") {
    const mark = http(status);
    return source === "shared"
      ? `共享未过：${provider} 服务异常${mark}。请稍后重新查验。`
      : `暂未查通：${provider} 服务异常${mark}。不是你的密钥的问题，请稍后重新查验。`;
  }
  if (code === "console_unreachable") return "暂时无法确认通联状态。";
  return "";
}

export function keyStatusChip(input: KeyStatusInput): { chip: string; tone: KeyTone } | null {
  const code = input.code ?? "";
  const source = input.keySource;
  if (code === "aborted") return null;
  if (!code || code === "no_key") return null;
  if (!applicable(code, source)) {
    return source === "shared" ? { chip: "共享未过", tone: "ochre" } : { chip: "暂未查通", tone: "ochre" };
  }
  if (code === "console_unreachable") return { chip: "通联不明", tone: "ochre" };
  if (source === "shared") {
    const ochre = code === "bad_base_url" || code === "rate_limited" || code === "timeout" || code === "network" || code === "server_error" || code === "incomplete";
    return { chip: "共享未过", tone: ochre ? "ochre" : "cinnabar" };
  }
  if (code === "auth_failed" || code === "bad_key_format" || code === "model_not_found" || code === "bad_request") {
    return { chip: "查验未过", tone: "cinnabar" };
  }
  return { chip: "暂未查通", tone: "ochre" };
}

const PROVIDER_LABEL: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  google: "Google",
  xai: "xAI",
};

function missingFrom(message: string | undefined): string {
  const mark = "还缺 ";
  const at = message?.lastIndexOf(mark) ?? -1;
  if (at < 0 || !message) return "";
  return message.slice(at + mark.length).replace(/。$/, "");
}

/** Card / task / wizard reason. Null keeps the existing status line. */
export function agentKeyLine(
  model: {
    channel?: string;
    availability?: string;
    provider?: string;
    modelId?: string;
    checkError?: { code?: string; message?: string; httpStatus?: number | null; retryAfterMs?: number | null } | null;
  } | null | undefined,
  source: KeySource,
): { line: string; showLink: boolean; provider: string } | null {
  if (!model || model.channel !== "api_key" || model.availability === "ok") return null;
  const code = model.checkError?.code || (model.availability === "missing_key" ? "no_key" : "");
  if (!code) return null;
  const provider = model.provider ?? "";
  const line = blockedKeyReason({
    keySource: source,
    code,
    httpStatus: model.checkError?.httpStatus ?? null,
    modelId: model.modelId,
    providerLabel: PROVIDER_LABEL[provider] ?? provider,
    retryAfterMs: model.checkError?.retryAfterMs,
    missingNames: missingFrom(model.checkError?.message),
  });
  return {
    line,
    showLink: code === "no_key" || code === "auth_failed" || (code === "bad_key_format" && source === "user"),
    provider,
  };
}

/** Reason sentence for a bot card or task: drop the card prefix and add 受阻：. */
export function blockedKeyReason(input: KeyStatusInput): string {
  if (input.code === "no_key" || !input.code) return "受阻：缺密钥。在通联里填自己的密钥。";
  const line = keyStatusLine(input);
  const body = line.replace(/^(查验未过：|暂未查通：|共享未过：)/, "");
  return `受阻：${body}`;
}

export function keyCardView(input: KeyStatusInput): KeyStatusView {
  if (input.checking) {
    return {
      chip: "查验中",
      tone: "blue",
      line: input.keySource === "shared" ? "正在用共享密钥查验…" : "正在用你的密钥查验…",
      showFailure: false,
      warn: false,
    };
  }
  if (!input.reachable) {
    return {
      chip: "通联不明",
      tone: "ochre",
      line: "暂时无法确认通联状态。",
      showFailure: true,
      warn: false,
    };
  }
  if (input.code === "aborted") {
    return {
      chip: "查验中",
      tone: "blue",
      line: input.keySource === "shared" ? "正在用共享密钥查验…" : "正在用你的密钥查验…",
      showFailure: false,
      warn: false,
    };
  }
  if (!input.stored && input.sharedAvailable && !input.code) {
    return {
      chip: "用共享",
      tone: "ink",
      line: "你没填密钥，暂用部署方的共享额度。还没查验。",
      showFailure: false,
      warn: false,
    };
  }
  if (!input.stored && input.sharedAvailable && input.code === "ok") {
    return {
      chip: "用共享",
      tone: "green",
      line: "你没填密钥，正在用部署方的共享额度，可用。",
      showFailure: false,
      warn: false,
    };
  }
  if (input.stored && !input.code) {
    const chip = input.tail ? `已存 ····${input.tail}` : "已存";
    return { chip, tone: "ink", line: "还没查验这把密钥。", showFailure: false, warn: false };
  }
  if (input.stored && input.code === "ok") {
    const chip = input.tail ? `已存 ····${input.tail}` : "已存";
    return { chip, tone: "green", line: "用你的密钥，可用。", showFailure: false, warn: false };
  }
  if ((!input.stored && !input.code) || input.code === "no_key") {
    return {
      chip: "缺密钥",
      tone: "ochre",
      line: "在通联里填自己的密钥。",
      showFailure: false,
      warn: false,
    };
  }
  const chip = keyStatusChip(input);
  const warn = !applicable(input.code ?? "", input.keySource);
  return {
    chip: chip?.chip ?? "暂未查通",
    tone: chip?.tone ?? "ochre",
    line: keyStatusLine(input),
    showFailure: input.code !== "aborted",
    warn,
  };
}
