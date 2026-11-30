import type { ModelBinding } from "@/lib/domain/project";
import { ERROR_TEXT } from "./errors";
import type { CatalogItem, CheckInput, CredentialView, InvokeResult, ProviderAdapter } from "./types";
import { dataContainsSecret, hasSecret, peekLast4, putSecret, revokeSecret } from "./vault";

interface CliTool {
  provider: string;
  label: string;
  modelId: string;
  modelLabel: string;
  installHint: string;
  installedByDefault: boolean;
}

interface ApiVendor {
  provider: string;
  label: string;
  modelId: string;
  modelLabel: string;
}

const CLI_TOOLS: CliTool[] = [
  {
    provider: "claude",
    label: "Claude CLI",
    modelId: "claude-sonnet",
    modelLabel: "Claude Sonnet",
    installHint: "安装 Claude Code CLI 后再选。",
    installedByDefault: true,
  },
  {
    provider: "codex",
    label: "Codex CLI",
    modelId: "codex",
    modelLabel: "Codex",
    installHint: "安装 Codex CLI 后再选。",
    installedByDefault: false,
  },
  {
    provider: "gemini",
    label: "Gemini CLI",
    modelId: "gemini-flash",
    modelLabel: "Gemini Flash",
    installHint: "安装 Gemini CLI 后再选。",
    installedByDefault: false,
  },
  {
    provider: "ollama",
    label: "Ollama",
    modelId: "llama3",
    modelLabel: "Llama 3",
    installHint: "安装 Ollama 后再选。",
    installedByDefault: true,
  },
];

const API_VENDORS: ApiVendor[] = [
  { provider: "openai", label: "OpenAI", modelId: "gpt-4.1", modelLabel: "GPT-4.1" },
  { provider: "anthropic", label: "Anthropic", modelId: "claude-sonnet", modelLabel: "Claude Sonnet" },
  { provider: "deepseek", label: "DeepSeek", modelId: "deepseek-flash", modelLabel: "DeepSeek Flash" },
  { provider: "deepseek", label: "DeepSeek", modelId: "deepseek-v4-pro", modelLabel: "DeepSeek V4 Pro" },
  { provider: "google", label: "Google", modelId: "gemini-flash", modelLabel: "Gemini Flash" },
];

const installed = new Set(
  CLI_TOOLS.filter((tool) => tool.installedByDefault).map((tool) => tool.provider),
);
const downRefs = new Set<string>();

function cliTool(provider: string): CliTool | undefined {
  return CLI_TOOLS.find((tool) => tool.provider === provider);
}

function apiVendor(provider: string): ApiVendor | undefined {
  return API_VENDORS.find((vendor) => vendor.provider === provider);
}

export function firstListedModel(provider: string): string {
  return API_VENDORS.find((vendor) => vendor.provider === provider)?.modelId ?? "";
}

export function defaultCredentialRef(channel: CheckInput["channel"], provider: string): string {
  return channel === "cli" ? `cli:${provider}` : `key:${provider}`;
}

/** Each bot gets its own CLI ref so one dropout does not silently retarget the others. */
export function specializeCliRef(credentialRef: string, agentId: string): string {
  if (!credentialRef.startsWith("cli:")) return credentialRef;
  const provider = credentialRef.split(":")[1] ?? "";
  return `cli:${provider}:${agentId}`;
}

function cliReady(provider: string, credentialRef: string): boolean {
  return installed.has(provider) && !downRefs.has(credentialRef);
}

export function checkBindingSync(input: CheckInput, now: string): ModelBinding {
  const credentialRef = input.credentialRef ?? defaultCredentialRef(input.channel, input.provider);
  let availability: ModelBinding["availability"] = "unverified";
  if (input.channel === "cli") {
    availability = cliReady(input.provider, credentialRef) ? "ok" : "missing_cli";
  } else {
    availability = hasSecret(credentialRef) && !downRefs.has(credentialRef) ? "ok" : "missing_key";
  }
  return {
    provider: input.provider,
    modelId: input.modelId,
    channel: input.channel,
    credentialRef,
    availability,
    checkedAt: now,
    checkError: null,
  };
}

export function createMockAdapter(): ProviderAdapter {
  return {
    listCatalog() {
      const cli: CatalogItem[] = CLI_TOOLS.map((tool) => {
        const credentialRef = defaultCredentialRef("cli", tool.provider);
        const ready = cliReady(tool.provider, credentialRef);
        return {
          provider: tool.provider,
          providerLabel: tool.label,
          channel: "cli",
          modelId: tool.modelId,
          modelLabel: tool.modelLabel,
          credentialRef,
          ready,
          hint: ready ? "本机 CLI 可用。" : `未安装。${tool.installHint}`,
        };
      });
      const api: CatalogItem[] = API_VENDORS.map((vendor) => {
        const credentialRef = defaultCredentialRef("api_key", vendor.provider);
        const ready = hasSecret(credentialRef) && !downRefs.has(credentialRef);
        return {
          provider: vendor.provider,
          providerLabel: vendor.label,
          channel: "api_key",
          modelId: vendor.modelId,
          modelLabel: vendor.modelLabel,
          credentialRef,
          ready,
          hint: ready ? "已保存 API Key。" : `未连接。到连接页填写 ${vendor.label} 的 Key。`,
        };
      });
      return [...cli, ...api];
    },

    check(input: CheckInput, now: string, signal?: AbortSignal) {
      void signal;
      return Promise.resolve(checkBindingSync(input, now));
    },

    invoke(): Promise<InvokeResult> {
      return Promise.resolve({
        ok: false,
        usage: null,
        latencyMs: 0,
        attempts: 1,
        error: { code: "no_key", message: ERROR_TEXT.no_key },
      });
    },

    saveApiKey(provider: string, secret: string): CredentialView {
      const vendor = apiVendor(provider);
      const credentialRef = defaultCredentialRef("api_key", provider);
      const trimmed = secret.trim();
      putSecret(credentialRef, trimmed);
      downRefs.delete(credentialRef);
      return {
        credentialRef,
        provider,
        providerLabel: vendor?.label ?? provider,
        channel: "api_key",
        last4: peekLast4(credentialRef),
        installed: true,
        hint: "已保存。项目里只记 credentialRef。",
      };
    },

    credentialViews(): CredentialView[] {
      const cli = CLI_TOOLS.map((tool) => {
        const credentialRef = defaultCredentialRef("cli", tool.provider);
        const ready = cliReady(tool.provider, credentialRef);
        return {
          credentialRef,
          provider: tool.provider,
          providerLabel: tool.label,
          channel: "cli" as const,
          last4: null,
          installed: installed.has(tool.provider),
          hint: ready ? "已安装。" : tool.installHint,
        };
      });
      const apiVendors = API_VENDORS.filter(
        (vendor, index) => API_VENDORS.findIndex((item) => item.provider === vendor.provider) === index,
      );
      const api = apiVendors.map((vendor) => {
        const credentialRef = defaultCredentialRef("api_key", vendor.provider);
        const last4 = peekLast4(credentialRef);
        return {
          credentialRef,
          provider: vendor.provider,
          providerLabel: vendor.label,
          channel: "api_key" as const,
          last4,
          installed: last4 !== null && !downRefs.has(credentialRef),
          hint: last4 ? "只显示末四位。" : `填写 ${vendor.label} 的 API Key。`,
        };
      });
      return [...cli, ...api];
    },

    uninstallCli(provider: string) {
      installed.delete(provider);
    },

    installCli(provider: string) {
      if (cliTool(provider)) installed.add(provider);
    },

    markRefDown(credentialRef: string) {
      downRefs.add(credentialRef);
    },

    restoreRef(credentialRef: string) {
      downRefs.delete(credentialRef);
    },

    revokeKey(credentialRef: string) {
      revokeSecret(credentialRef);
      downRefs.add(credentialRef);
    },

    projectDataLeaksSecret(data: unknown) {
      return dataContainsSecret(data);
    },
  };
}

const adapter = createMockAdapter();

export function getProviderAdapter(): ProviderAdapter {
  return adapter;
}

/** Stable clock for the first paint so server and client render the same binding. */
export const SEED_CHECKED_AT = "2026-11-13T00:00:00.000Z";
