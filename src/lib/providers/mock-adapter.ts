import type { ModelBinding } from "@/lib/domain/project";
import type { CatalogItem, CheckInput, CredentialView, ProviderAdapter } from "./types";
import { dataContainsSecret, hasSecret, peekLast4, putSecret, revokeSecret } from "./vault";

interface ApiVendor {
  provider: string;
  label: string;
  modelId: string;
  modelLabel: string;
}

const API_VENDORS: ApiVendor[] = [
  { provider: "openai", label: "OpenAI", modelId: "gpt-4.1", modelLabel: "GPT-4.1" },
  { provider: "anthropic", label: "Anthropic", modelId: "claude-sonnet", modelLabel: "Claude Sonnet" },
  { provider: "deepseek", label: "DeepSeek", modelId: "deepseek-flash", modelLabel: "DeepSeek Flash" },
  { provider: "deepseek", label: "DeepSeek", modelId: "deepseek-v4-pro", modelLabel: "DeepSeek V4 Pro" },
  { provider: "google", label: "Google", modelId: "gemini-flash", modelLabel: "Gemini Flash" },
  { provider: "xai", label: "xAI", modelId: "grok-4.7", modelLabel: "Grok 4.7" },
  { provider: "xai", label: "xAI", modelId: "grok-4.3", modelLabel: "Grok 4.3" },
];

const downRefs = new Set<string>();

function apiVendor(provider: string): ApiVendor | undefined {
  return API_VENDORS.find((vendor) => vendor.provider === provider);
}

export function firstListedModel(provider: string): string {
  return API_VENDORS.find((vendor) => vendor.provider === provider)?.modelId ?? "";
}

export function defaultCredentialRef(channel: CheckInput["channel"], provider: string): string {
  return channel === "cli" ? `cli:${provider}` : `key:${provider}`;
}

/** Preserved for legacy snapshot compatibility; CLI channel is no longer listed or supported. */
export function specializeCliRef(credentialRef: string, agentId: string): string {
  if (!credentialRef.startsWith("cli:")) return credentialRef;
  const provider = credentialRef.split(":")[1] ?? "";
  return `cli:${provider}:${agentId}`;
}

export function checkBindingSync(input: CheckInput, now: string): ModelBinding {
  const credentialRef = input.credentialRef ?? defaultCredentialRef(input.channel, input.provider);
  const availability: ModelBinding["availability"] =
    input.channel === "cli"
      ? "missing_cli"
      : hasSecret(credentialRef) && !downRefs.has(credentialRef)
        ? "ok"
        : "missing_key";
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

export type CatalogVaultAdapter = Omit<ProviderAdapter, "invoke">;

export function createCatalogVaultAdapter(): CatalogVaultAdapter {
  return {
    listCatalog() {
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
          hint: ready ? "已保存 API Key。" : `未连接。到通联页填写 ${vendor.label} 的 Key。`,
        };
      });
      return api;
    },

    check(input: CheckInput, now: string, signal?: AbortSignal) {
      void signal;
      return Promise.resolve(checkBindingSync(input, now));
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
      const apiVendors = API_VENDORS.filter(
        (vendor, index) => API_VENDORS.findIndex((item) => item.provider === vendor.provider) === index,
      );
      return apiVendors.map((vendor) => {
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

const adapter = createCatalogVaultAdapter();

export function getProviderAdapter(): CatalogVaultAdapter {
  return adapter;
}

/** Stable clock for the first paint so server and client render the same binding. */
export const SEED_CHECKED_AT = "2026-11-13T00:00:00.000Z";
