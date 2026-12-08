import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HarnessKeyTailMap, LegacyImportResult, StorageMeta } from "@/lib/harness/protocol";
import { coercePersisted, snapshotForStorage, type PersistFallback, type PersistedConsole } from "@/lib/persist";
import { classifyUserKey, isOfficialProvider, OFFICIAL_PROVIDERS } from "@/lib/providers/official";
import { keyTail } from "@/lib/user-keys";
import { defaultMonitors } from "@/lib/domain/project";

export type KeyEncryptionScheme =
  | "dpapi-aes-256-gcm"
  | "keychain-aes-256-gcm"
  | "libsecret-aes-256-gcm";

export interface MasterKeyMaterial {
  key: Buffer;
  scheme: KeyEncryptionScheme;
}

export interface MasterKeyProvider {
  loadOrCreate(): Promise<MasterKeyMaterial>;
}

export interface OsKeyProtectorOps {
  dpapiProtect?: (rawKey: Buffer) => Promise<string | null>;
  dpapiUnprotect?: (protectedB64: string) => Promise<Buffer | null>;
  runProcess?: (
    command: string,
    args: string[],
    stdinText: string,
    timeoutMs?: number,
  ) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
}

interface StoredKeyRecord {
  secret: string;
  tail: string | null;
  updatedAt: string;
}

interface EncryptedKeyRecord {
  iv: string;
  tag: string;
  ciphertext: string;
  tail: string | null;
  updatedAt: string;
}

interface EncryptedKeyFileV2 {
  version: 2;
  scheme: KeyEncryptionScheme;
  keys: Record<string, EncryptedKeyRecord>;
}

type KeyFileShape = Record<string, StoredKeyRecord>;

const KEY_FILE_VERSION = 2 as const;
const DPAPI_PREFIX = "dpapi-v1:";
const LOCAL_KEY_PREFIX = "local-v1:";
const OS_TOOL_TIMEOUT_MS = 10_000;

function runProcessWithStdin(
  command: string,
  args: string[],
  stdinText: string,
  timeoutMs = OS_TOOL_TIMEOUT_MS,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // Ignore kill error
      }
      resolve({ ok: false, stdout, stderr: "timeout" });
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: err.message });
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() });
    });
    if (child.stdin) {
      child.stdin.end(stdinText, "utf8");
    }
  });
}

async function dpapiProtect(rawKey: Buffer): Promise<string | null> {
  const script =
    "Add-Type -AssemblyName System.Security; " +
    "$b64 = [Console]::In.ReadToEnd().Trim(); " +
    "$raw = [Convert]::FromBase64String($b64); " +
    "$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[Console]::Out.Write([Convert]::ToBase64String($enc))";
  const res = await runProcessWithStdin(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    rawKey.toString("base64"),
  );
  return res.ok && res.stdout.length > 0 ? res.stdout : null;
}

async function dpapiUnprotect(protectedB64: string): Promise<Buffer | null> {
  const script =
    "Add-Type -AssemblyName System.Security; " +
    "$b64 = [Console]::In.ReadToEnd().Trim(); " +
    "$enc = [Convert]::FromBase64String($b64); " +
    "$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[Console]::Out.Write([Convert]::ToBase64String($raw))";
  const res = await runProcessWithStdin(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    protectedB64.trim(),
  );
  if (!res.ok || !res.stdout) return null;
  const buf = Buffer.from(res.stdout, "base64");
  return buf.length === 32 ? buf : null;
}

function keychainServiceName(dataDir: string): string {
  const hash = crypto.createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 12);
  return `yishitang-master-key-${hash}`;
}

async function atomicWriteText(filePath: string, text: string, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, text, { encoding: "utf8", mode });
  await rename(tmpPath, filePath);
}

export function createDefaultMasterKeyProvider(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  ops?: OsKeyProtectorOps,
): MasterKeyProvider {
  const masterKeyPath = path.join(dataDir, ".master.key");
  const service = keychainServiceName(dataDir);
  const protectWithDpapi = ops?.dpapiProtect ?? dpapiProtect;
  const unprotectWithDpapi = ops?.dpapiUnprotect ?? dpapiUnprotect;
  const runOsTool = ops?.runProcess ?? runProcessWithStdin;

  async function tryUnlinkLegacyMasterKey(): Promise<void> {
    try {
      await unlink(masterKeyPath);
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }

  return {
    async loadOrCreate(): Promise<MasterKeyMaterial> {
      // 1. Windows: native DPAPI ProtectedData (CurrentUser) wrapping a 32-byte master key.
      // Fail-closed: never fall back to storing a plaintext master key on disk.
      if (platform === "win32") {
        try {
          const existing = (await readFile(masterKeyPath, "utf8")).trim();
          if (existing.startsWith(DPAPI_PREFIX)) {
            const raw = await unprotectWithDpapi(existing.slice(DPAPI_PREFIX.length));
            if (raw && raw.length === 32) return { key: raw, scheme: "dpapi-aes-256-gcm" };
            throw new Error("无法通过 Windows DPAPI 解密本机主密钥，已拒绝读取或回退明文。");
          }
          if (existing.startsWith(LOCAL_KEY_PREFIX)) {
            const raw = Buffer.from(existing.slice(LOCAL_KEY_PREFIX.length), "base64");
            if (raw.length === 32) {
              const upgraded = await protectWithDpapi(raw);
              if (upgraded) {
                await atomicWriteText(masterKeyPath, `${DPAPI_PREFIX}${upgraded}\n`, 0o600);
                return { key: raw, scheme: "dpapi-aes-256-gcm" };
              }
              throw new Error(
                "安全拒绝：Windows DPAPI 主密钥加密失败，已拒绝继续使用旧版明文主密钥；请检查 Windows 凭据保护服务后重试。",
              );
            }
          }
          throw new Error("本机主密钥文件格式异常，已拒绝覆盖或回退明文。");
        } catch (error) {
          if ((error as { code?: string }).code !== "ENOENT") {
            throw error;
          }
        }

        const fresh = crypto.randomBytes(32);
        const protectedB64 = await protectWithDpapi(fresh);
        if (protectedB64) {
          await atomicWriteText(masterKeyPath, `${DPAPI_PREFIX}${protectedB64}\n`, 0o600);
          return { key: fresh, scheme: "dpapi-aes-256-gcm" };
        }
        throw new Error(
          "安全拒绝：Windows DPAPI 主密钥加密失败，已拒绝保存密钥（不会退回明文落盘）。",
        );
      }

      // 2. macOS: login Keychain via `security` CLI (stdin mode avoids leaking key in argv).
      if (platform === "darwin") {
        const found = await runOsTool(
          "security",
          ["find-generic-password", "-s", service, "-a", "yishitang", "-w"],
          "",
        );
        if (found.ok && found.stdout) {
          const raw = Buffer.from(found.stdout.trim(), "base64");
          if (raw.length === 32) return { key: raw, scheme: "keychain-aes-256-gcm" };
        }
        // Upgrade any legacy plaintext local-v1 file into Keychain and delete the plaintext file.
        try {
          const existing = (await readFile(masterKeyPath, "utf8")).trim();
          if (existing.startsWith(LOCAL_KEY_PREFIX)) {
            const raw = Buffer.from(existing.slice(LOCAL_KEY_PREFIX.length), "base64");
            if (raw.length === 32) {
              const migrated = await runOsTool(
                "security",
                ["-i"],
                `add-generic-password -U -s ${service} -a yishitang -w ${raw.toString("base64")}\n`,
              );
              if (migrated.ok) {
                await tryUnlinkLegacyMasterKey();
                return { key: raw, scheme: "keychain-aes-256-gcm" };
              }
              throw new Error(
                "安全拒绝：macOS 钥匙串写入失败，已拒绝继续使用旧版明文主密钥。",
              );
            }
          }
        } catch (error) {
          if ((error as { code?: string }).code !== "ENOENT") {
            throw error;
          }
        }
        const fresh = crypto.randomBytes(32);
        const stored = await runOsTool(
          "security",
          ["-i"],
          `add-generic-password -U -s ${service} -a yishitang -w ${fresh.toString("base64")}\n`,
        );
        if (stored.ok) {
          return { key: fresh, scheme: "keychain-aes-256-gcm" };
        }
        throw new Error(
          "安全拒绝：macOS 钥匙串（Keychain）主密钥存储失败，已拒绝保存密钥（不会退回明文落盘）。",
        );
      }

      // 3. Linux: libsecret (`secret-tool`) only — fail closed if Secret Service is unavailable.
      if (platform === "linux") {
        const found = await runOsTool(
          "secret-tool",
          ["lookup", "service", service, "account", "yishitang"],
          "",
        );
        if (found.ok && found.stdout) {
          const raw = Buffer.from(found.stdout.trim(), "base64");
          if (raw.length === 32) return { key: raw, scheme: "libsecret-aes-256-gcm" };
        }
        try {
          const existing = (await readFile(masterKeyPath, "utf8")).trim();
          if (existing.startsWith(LOCAL_KEY_PREFIX)) {
            const raw = Buffer.from(existing.slice(LOCAL_KEY_PREFIX.length), "base64");
            if (raw.length === 32) {
              const migrated = await runOsTool(
                "secret-tool",
                ["store", "--label=Yishitang Key Vault", "service", service, "account", "yishitang"],
                raw.toString("base64"),
              );
              if (migrated.ok) {
                await tryUnlinkLegacyMasterKey();
                return { key: raw, scheme: "libsecret-aes-256-gcm" };
              }
              throw new Error(
                "安全拒绝：Linux 系统钥匙串（secret-tool / libsecret）写入失败，已拒绝继续使用旧版明文主密钥。",
              );
            }
          }
        } catch (error) {
          if ((error as { code?: string }).code !== "ENOENT") {
            throw error;
          }
        }
        const fresh = crypto.randomBytes(32);
        const stored = await runOsTool(
          "secret-tool",
          ["store", "--label=Yishitang Key Vault", "service", service, "account", "yishitang"],
          fresh.toString("base64"),
        );
        if (stored.ok) {
          return { key: fresh, scheme: "libsecret-aes-256-gcm" };
        }
        throw new Error(
          "安全拒绝：Linux 系统钥匙串（secret-tool / libsecret）不可用，已拒绝保存密钥（不会退回明文落盘）。",
        );
      }

      // 4. Unsupported platforms: fail closed rather than writing plaintext master key.
      throw new Error(
        `安全拒绝：当前平台（${platform}）不支持受系统保护的主密钥存储，已拒绝保存密钥（不会退回明文落盘）。`,
      );
    },
  };
}

function encryptSecret(provider: string, secret: string, key: Buffer): { iv: string; tag: string; ciphertext: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`yishitang:key:v2:${provider}`, "utf8"));
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

function decryptSecret(provider: string, rec: EncryptedKeyRecord, key: Buffer): string | null {
  try {
    const iv = Buffer.from(rec.iv, "base64");
    const tag = Buffer.from(rec.tag, "base64");
    const ciphertext = Buffer.from(rec.ciphertext, "base64");
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(`yishitang:key:v2:${provider}`, "utf8"));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return classifyUserKey(plain) === "present" ? plain : null;
  } catch {
    return null;
  }
}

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
  await atomicWriteText(filePath, `${JSON.stringify(data, null, 2)}\n`, mode);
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

function isEncryptedKeyFileV2(raw: unknown): raw is EncryptedKeyFileV2 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const candidate = raw as Partial<EncryptedKeyFileV2>;
  return candidate.version === KEY_FILE_VERSION && Boolean(candidate.keys) && typeof candidate.keys === "object";
}

export class LocalKeyStore {
  readonly filePath: string;
  private readonly masterKeyProvider: MasterKeyProvider;
  private masterKeyPromise: Promise<MasterKeyMaterial> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, options?: { masterKeyProvider?: MasterKeyProvider }) {
    this.filePath = path.join(dataDir, "keys.json");
    this.masterKeyProvider = options?.masterKeyProvider ?? createDefaultMasterKeyProvider(dataDir);
  }

  private getMasterKey(): Promise<MasterKeyMaterial> {
    if (!this.masterKeyPromise) {
      this.masterKeyPromise = this.masterKeyProvider.loadOrCreate().catch((error) => {
        this.masterKeyPromise = null;
        throw error;
      });
    }
    return this.masterKeyPromise;
  }

  async getEncryptionScheme(): Promise<KeyEncryptionScheme> {
    const mat = await this.getMasterKey();
    return mat.scheme;
  }

  private async enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async writeEncryptedRecords(records: KeyFileShape): Promise<void> {
    const { key, scheme } = await this.getMasterKey();
    const encryptedKeys: Record<string, EncryptedKeyRecord> = {};
    for (const [provider, entry] of Object.entries(records)) {
      if (!isAllowedKeySlot(provider) || classifyUserKey(entry.secret) !== "present") continue;
      const box = encryptSecret(provider, entry.secret, key);
      encryptedKeys[provider] = {
        ...box,
        tail: entry.tail ?? keyTail(entry.secret),
        updatedAt: entry.updatedAt,
      };
    }
    const payload: EncryptedKeyFileV2 = {
      version: KEY_FILE_VERSION,
      scheme,
      keys: encryptedKeys,
    };
    await atomicWriteJson(this.filePath, payload, 0o600);
  }

  private async readAllInternal(): Promise<KeyFileShape> {
    const parsed = await readJsonSafe<unknown>(this.filePath);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    // Encrypted v2 format
    if (isEncryptedKeyFileV2(parsed)) {
      const { key } = await this.getMasterKey();
      const clean: KeyFileShape = {};
      for (const [provider, value] of Object.entries(parsed.keys)) {
        if (!isAllowedKeySlot(provider) || !value || typeof value !== "object") continue;
        const rec = value as Partial<EncryptedKeyRecord>;
        if (
          typeof rec.iv !== "string" ||
          typeof rec.tag !== "string" ||
          typeof rec.ciphertext !== "string"
        ) {
          continue;
        }
        const plain = decryptSecret(
          provider,
          {
            iv: rec.iv,
            tag: rec.tag,
            ciphertext: rec.ciphertext,
            tail: typeof rec.tail === "string" ? rec.tail : null,
            updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
          },
          key,
        );
        if (!plain) continue;
        clean[provider] = {
          secret: plain,
          tail: typeof rec.tail === "string" ? rec.tail : keyTail(plain),
          updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
        };
      }
      return clean;
    }

    // Legacy v1 plaintext format: read and transparently migrate on disk to encrypted v2!
    const migrated: KeyFileShape = {};
    for (const [provider, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isAllowedKeySlot(provider) || !value || typeof value !== "object") continue;
      const rec = value as Partial<StoredKeyRecord>;
      if (typeof rec.secret !== "string" || classifyUserKey(rec.secret) !== "present") continue;
      migrated[provider] = {
        secret: rec.secret,
        tail: typeof rec.tail === "string" ? rec.tail : keyTail(rec.secret),
        updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
      };
    }
    if (Object.keys(migrated).length > 0) {
      await this.writeEncryptedRecords(migrated);
    }
    return migrated;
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
      await this.writeEncryptedRecords(records);
    });
    return { provider, present: true, tail };
  }

  async deleteKey(provider: string): Promise<void> {
    if (!isAllowedKeySlot(provider)) return;
    await this.enqueue(async () => {
      const records = await this.readAllInternal();
      if (!(provider in records)) return;
      delete records[provider];
      await this.writeEncryptedRecords(records);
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
