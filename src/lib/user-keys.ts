import { OFFICIAL_PROVIDERS } from "./providers/official";

export const USER_KEYS_STORAGE = "console.userKeys.v1";

export interface StoredUserKey {
  secret: string;
  /** Last 4 characters when the trimmed secret is longer than 12. Otherwise null. */
  tail: string | null;
}

const OFFICIAL = new Set<string>(OFFICIAL_PROVIDERS);

export function keyTail(secret: string): string | null {
  const trimmed = secret.trim();
  if (trimmed.length <= 12) return null;
  return trimmed.slice(-4);
}

function memory(): Storage | null {
  if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  if (typeof localStorage !== "undefined") return localStorage;
  return null;
}

function readAll(storage: Storage | null): Record<string, StoredUserKey> {
  if (!storage) return {};
  const raw = storage.getItem(USER_KEYS_STORAGE);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const next: Record<string, StoredUserKey> = {};
    for (const [provider, value] of Object.entries(parsed)) {
      if (!OFFICIAL.has(provider) || !value || typeof value !== "object") continue;
      const secret = (value as { secret?: unknown }).secret;
      const tail = (value as { tail?: unknown }).tail;
      if (typeof secret !== "string" || !secret) continue;
      next[provider] = { secret, tail: typeof tail === "string" && tail.length === 4 ? tail : null };
    }
    return next;
  } catch {
    return {};
  }
}

const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function subscribeUserKeys(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === USER_KEYS_STORAGE) listener();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

function writeAll(storage: Storage, records: Record<string, StoredUserKey>) {
  if (Object.keys(records).length === 0) {
    storage.removeItem(USER_KEYS_STORAGE);
  } else {
    storage.setItem(USER_KEYS_STORAGE, JSON.stringify(records));
  }
  emit();
}

export function readUserKeyTail(provider: string): { present: boolean; tail: string | null } {
  const record = readAll(memory())[provider];
  if (!record) return { present: false, tail: null };
  return { present: true, tail: record.tail };
}

export function readUserKeySecret(provider: string): string | null {
  return readAll(memory())[provider]?.secret ?? null;
}

export function saveUserKey(provider: string, secret: string) {
  const storage = memory();
  if (!storage || !OFFICIAL.has(provider)) return;
  const trimmed = secret.trim();
  if (!trimmed) return;
  const records = readAll(storage);
  records[provider] = { secret: trimmed, tail: keyTail(trimmed) };
  writeAll(storage, records);
}

export function clearUserKey(provider: string) {
  const storage = memory();
  if (!storage) return;
  const records = readAll(storage);
  if (!(provider in records)) {
    if (storage.getItem(USER_KEYS_STORAGE) === "{}") {
      storage.removeItem(USER_KEYS_STORAGE);
    }
    return;
  }
  delete records[provider];
  writeAll(storage, records);
}

export function clearAllUserKeys() {
  memory()?.removeItem(USER_KEYS_STORAGE);
  emit();
}

/** Stable snapshot for useSyncExternalStore. "absent" on the server and before a key exists. */
export function userKeyToken(provider: string): string {
  const value = readUserKeyTail(provider);
  if (!value.present) return "absent";
  return value.tail ? `tail:${value.tail}` : "stored";
}

export function userKeyCount(): number {
  return Object.keys(readAll(memory())).length;
}

export function readAllUserKeySecrets(): Record<string, string> {
  const all = readAll(memory());
  const out: Record<string, string> = {};
  for (const [provider, record] of Object.entries(all)) {
    if (record?.secret) out[provider] = record.secret;
  }
  return out;
}
