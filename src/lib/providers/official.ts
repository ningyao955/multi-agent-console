import type { ProviderKind } from "./protocol-kinds";

/**
 * User-key targets. These addresses are fixed in code.
 * Env baseURL/kind never retarget a user key. Custom providers are absent on purpose.
 */
export const OFFICIAL_PROVIDERS = ["openai", "anthropic", "deepseek", "google", "xai"] as const;

export type OfficialProvider = (typeof OFFICIAL_PROVIDERS)[number];

export interface OfficialTarget {
  provider: OfficialProvider;
  kind: ProviderKind;
  baseURL: string;
  auth: "bearer" | "x-api-key";
}

export const OFFICIAL_TARGETS: Record<OfficialProvider, OfficialTarget> = {
  openai: {
    provider: "openai",
    kind: "openai_compatible",
    baseURL: "https://api.openai.com/v1",
    auth: "bearer",
  },
  deepseek: {
    provider: "deepseek",
    kind: "openai_compatible",
    baseURL: "https://api.deepseek.com/v1",
    auth: "bearer",
  },
  anthropic: {
    provider: "anthropic",
    kind: "anthropic",
    baseURL: "https://api.anthropic.com",
    auth: "x-api-key",
  },
  google: {
    provider: "google",
    kind: "openai_compatible",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    auth: "bearer",
  },
  xai: {
    provider: "xai",
    kind: "openai_compatible",
    baseURL: "https://api.x.ai/v1",
    auth: "bearer",
  },
};

export function isOfficialProvider(provider: string): provider is OfficialProvider {
  return Object.prototype.hasOwnProperty.call(OFFICIAL_TARGETS, provider);
}

/** Visible ASCII only, no spaces, at most 512 characters. Empty is "not provided", not invalid. */
export function classifyUserKey(value: string | null): "absent" | "invalid" | "present" {
  if (value == null || value === "") return "absent";
  if (value.length > 512 || /[^\x21-\x7E]/.test(value)) return "invalid";
  return "present";
}

export function sharedKeysAllowed(env: Record<string, string | undefined>): boolean {
  return env.CONSOLE_ALLOW_SHARED_KEYS === "1";
}

let overrideWarned = false;

/** Test-only retarget of the official hosts. Ignored in production and when the JSON is invalid. */
export function officialBaseURL(provider: OfficialProvider, env: Record<string, string | undefined>): string {
  const fallback = OFFICIAL_TARGETS[provider].baseURL;
  if (process.env.NODE_ENV === "production") return fallback;
  const raw = env.CONSOLE_TEST_UPSTREAM_OVERRIDE;
  if (!raw?.trim()) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    warnOverrideOnce("invalid JSON");
    return fallback;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnOverrideOnce("wrong value type");
    return fallback;
  }
  const record = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, provider)) return fallback;
  const value = record[provider];
  if (typeof value !== "string") {
    warnOverrideOnce("wrong value type");
    return fallback;
  }
  const target = value.trim().replace(/\/+$/, "");
  if (!isHttpUrl(target)) {
    warnOverrideOnce("entry not an http(s) URL");
    return fallback;
  }
  return target;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function warnOverrideOnce(reason: "invalid JSON" | "entry not an http(s) URL" | "wrong value type") {
  if (overrideWarned) return;
  overrideWarned = true;
  console.warn(`CONSOLE_TEST_UPSTREAM_OVERRIDE was ignored: ${reason}.`);
}

export function resetOfficialOverrideWarning() {
  overrideWarned = false;
}
