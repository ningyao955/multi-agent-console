import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HarnessKeyTailMap, LegacyImportResult, StorageMeta } from "@/lib/harness/protocol";
import { coercePersisted, snapshotForStorage, type PersistFallback, type PersistedConsole } from "@/lib/persist";
import { classifyUserKey, isOfficialProvider, OFFICIAL_PROVIDERS } from "@/lib/providers/official";
import { keyTail } from "@/lib/user-keys";
import { defaultMonitors } from "@/lib/domain/project";

interface StoredKeyRecord {
  secret: string;
  tail: string | null;
  updatedAt: string;
}

type KeyFileShape = Record<string, StoredKeyRecord>;

const EMPTY_FALLBACK: PersistFallback = {
  users: [],
  agents: [],
  tasks: [],
  auths: [],
  sessions: [],
  messages: [],
  projects: [],
  alerts: [],
  events: [],
  traces: [],
  watchdogMessages: [],
  faults: [],
  ciFailures: [],
  emittedKeys: [],
  usage: {},
  usageUnknownCalls: {},
  monitorResume: {},
};

async function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
  await rename(tmpPath, filePath);
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function isAllowedKeySlot(provider: string): boolean {
  return isOfficialProvider(provider) || provider === "github";
}

export class LocalKeyStore {
  readonly filePath: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "keys.json");
  }

  private async enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readAllInternal(): Promise<KeyFileShape> {
    const parsed = await readJsonSafe<unknown>(this.filePath);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: KeyFileShape = {};
    for (const [provider, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isAllowedKeySlot(provider) || !value || typeof value !== "object") continue;
      const rec = value as Partial<StoredKeyRecord>;
      if (typeof rec.secret !== "string" || classifyUserKey(rec.secret) !== "present") continue;
      clean[provider] = {
        secret: rec.secret,
        tail: typeof rec.tail === "string" ? rec.tail : keyTail(rec.secret),
        updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
      };
    }
    return clean;
  }

  async listTails(): Promise<HarnessKeyTailMap> {
    const records = await this.readAllInternal();
    const result: HarnessKeyTailMap = {};
    for (const provider of OFFICIAL_PROVIDERS) {
      const entry = records[provider];
      result[provider] = entry
        ? { present: true, tail: entry.tail }
        : { present: false, tail: null };
    }
    if (records.github) {
      result.github = { present: true, tail: records.github.tail };
    }
    return result;
  }

  async getSecret(provider: string): Promise<string | null> {
    if (!isAllowedKeySlot(provider)) return null;
    const records = await this.readAllInternal();
    return records[provider]?.secret ?? null;
  }

  async getAllSecrets(): Promise<Record<string, string>> {
    const records = await this.readAllInternal();
    const secrets: Record<string, string> = {};
    for (const [provider, entry] of Object.entries(records)) {
      if (entry.secret) secrets[provider] = entry.secret;
    }
    return secrets;
  }

  async saveKey(
    provider: string,
    secret: string,
  ): Promise<{ provider: string; present: boolean; tail: string | null }> {
    if (!isAllowedKeySlot(provider)) {
      throw new Error(`不支持的密钥槽位：${provider}`);
    }
    const trimmed = secret.trim();
    if (classifyUserKey(trimmed) !== "present") {
      throw new Error("密钥格式无效（仅支持可见 ASCII，最多 512 字符）。");
    }
    const tail = keyTail(trimmed);
    await this.enqueue(async () => {
      const records = await this.readAllInternal();
      records[provider] = {
        secret: trimmed,
        tail,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(this.filePath, records, 0o600);
    });
    return { provider, present: true, tail };
  }

  async deleteKey(provider: string): Promise<void> {
    if (!isAllowedKeySlot(provider)) return;
    await this.enqueue(async () => {
      const records = await this.readAllInternal();
      if (!(provider in records)) return;
      delete records[provider];
      await atomicWriteJson(this.filePath, records, 0o600);
    });
  }

  async clearAll(): Promise<void> {
    await this.enqueue(async () => {
      try {
        await unlink(this.filePath);
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") throw error;
      }
    });
  }
}

export class LocalStateStore {
  readonly statePath: string;
  readonly metaPath: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.statePath = path.join(dataDir, "state.json");
    this.metaPath = path.join(dataDir, "meta.json");
  }

  private async enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async readState(): Promise<PersistedConsole | null> {
    const raw = await readJsonSafe<unknown>(this.statePath);
    if (!raw) return null;
    return coercePersisted(raw, EMPTY_FALLBACK);
  }

  async writeState(
    snapshot: PersistedConsole,
    knownSecrets: string[] = [],
  ): Promise<{ lastSavedAt: string }> {
    const normalized = coercePersisted(snapshot, EMPTY_FALLBACK);
    if (!normalized) {
      throw new Error("无效的状态快照格式（必须为 version: 1）。");
    }
    const clean = snapshotForStorage(normalized);
    const serialized = JSON.stringify(clean);
    for (const secret of knownSecrets) {
      if (secret && secret.length >= 6 && serialized.includes(secret)) {
        throw new Error("安全拒绝：状态快照不得包含明文密钥。");
      }
    }
    const lastSavedAt = new Date().toISOString();
    await this.enqueue(async () => {
      await atomicWriteJson(this.statePath, clean, 0o600);
      const currentMeta = await this.readMeta();
      await atomicWriteJson(
        this.metaPath,
        {
          schemaVersion: 1,
          ...(currentMeta?.importedLegacyAt ? { importedLegacyAt: currentMeta.importedLegacyAt } : {}),
          lastSavedAt,
        } satisfies StorageMeta,
        0o600,
      );
    });
    return { lastSavedAt };
  }

  async readMeta(): Promise<StorageMeta | null> {
    const raw = await readJsonSafe<Partial<StorageMeta>>(this.metaPath);
    if (!raw || raw.schemaVersion !== 1) return null;
    return {
      schemaVersion: 1,
      ...(typeof raw.importedLegacyAt === "string" ? { importedLegacyAt: raw.importedLegacyAt } : {}),
      ...(typeof raw.lastSavedAt === "string" ? { lastSavedAt: raw.lastSavedAt } : {}),
    };
  }

  async markLegacyImported(importedAt: string): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.readMeta();
      await atomicWriteJson(
        this.metaPath,
        {
          schemaVersion: 1,
          importedLegacyAt: importedAt,
          ...(current?.lastSavedAt ? { lastSavedAt: current.lastSavedAt } : {}),
        } satisfies StorageMeta,
        0o600,
      );
    });
  }
}

export async function importLegacyPayload(
  stateStore: LocalStateStore,
  keyStore: LocalKeyStore,
  payload: {
    snapshot?: unknown;
    keys?: Record<string, string>;
  },
): Promise<LegacyImportResult> {
  const importedAt = new Date().toISOString();
  let importedKeyCount = 0;

  if (payload.keys && typeof payload.keys === "object") {
    for (const [provider, secret] of Object.entries(payload.keys)) {
      if (!isOfficialProvider(provider) || typeof secret !== "string") continue;
      const trimmed = secret.trim();
      if (classifyUserKey(trimmed) !== "present") continue;
      await keyStore.saveKey(provider, trimmed);
      importedKeyCount += 1;
    }
  }

  const allSecrets = Object.values(await keyStore.getAllSecrets());
  let importedState = false;
  let importedProjects = 0;
  let importedTasks = 0;
  let importedSessions = 0;

  if (payload.snapshot != null) {
    const coerced = coercePersisted(payload.snapshot, EMPTY_FALLBACK);
    if (coerced) {
      // Ensure monitors array is well-formed on any imported legacy projects.
      coerced.projects = coerced.projects.map((p) => ({
        ...p,
        monitors: Array.isArray(p.monitors) && p.monitors.length > 0 ? p.monitors : defaultMonitors(),
      }));
      await stateStore.writeState(coerced, allSecrets);
      importedState = true;
      importedProjects = coerced.projects.length;
      importedTasks = coerced.tasks.length;
      importedSessions = coerced.sessions.length;
    }
  }

  await stateStore.markLegacyImported(importedAt);

  return {
    ok: true,
    importedState,
    importedProjects,
    importedTasks,
    importedSessions,
    importedKeyCount,
    importedAt,
  };
}
