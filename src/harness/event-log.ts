import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { HarnessEvent, HarnessEventInput } from "@/lib/harness/protocol";

export type EventListener = (event: HarnessEvent) => void;

const SAFE_SESSION_ID = /[^a-zA-Z0-9._-]/g;

export function sanitizeSessionFileId(sessionId: string): string {
  const cleaned = sessionId.replace(SAFE_SESSION_ID, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "session-default";
  }
  return cleaned;
}

export function scrubSecretsFromText(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[已脱敏]");
    }
  }
  return out;
}

export function scrubSecretsFromValue<T>(value: T, secrets: string[]): T {
  if (secrets.length === 0) return value;
  if (typeof value === "string") {
    return scrubSecretsFromText(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubSecretsFromValue(item, secrets)) as T;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      copy[k] = scrubSecretsFromValue(v, secrets);
    }
    return copy as T;
  }
  return value;
}

export class SessionEventLog {
  private readonly sessionsDir: string;
  private readonly seqBySession = new Map<string, number>();
  private readonly writeQueueBySession = new Map<string, Promise<void>>();
  private readonly listeners = new Set<{ sessionId?: string; fn: EventListener }>();

  constructor(dataDir: string) {
    this.sessionsDir = path.join(dataDir, "sessions");
  }

  sessionFilePath(sessionId: string): string {
    return path.join(this.sessionsDir, `${sanitizeSessionFileId(sessionId)}.ndjson`);
  }

  subscribe(fn: EventListener, sessionId?: string): () => void {
    const entry = { sessionId, fn };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  private async nextSeq(sessionId: string): Promise<number> {
    const existing = this.seqBySession.get(sessionId);
    if (existing !== undefined) {
      const next = existing + 1;
      this.seqBySession.set(sessionId, next);
      return next;
    }
    const prior = await this.readEvents(sessionId);
    const maxSeq = prior.reduce((max, item) => (item.seq > max ? item.seq : max), 0);
    const next = maxSeq + 1;
    this.seqBySession.set(sessionId, next);
    return next;
  }

  async append(
    input: HarnessEventInput,
    ephemeralSecrets: string[] = [],
  ): Promise<HarnessEvent> {
    const prevQueue = this.writeQueueBySession.get(input.sessionId) ?? Promise.resolve();
    let recorded!: HarnessEvent;
    const nextQueue = prevQueue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(this.sessionsDir, { recursive: true });
        const seq = await this.nextSeq(input.sessionId);
        const rawEvent = { ...input, seq } as HarnessEvent;
        recorded = scrubSecretsFromValue(rawEvent, ephemeralSecrets);
        const line = `${JSON.stringify(recorded)}\n`;
        await appendFile(this.sessionFilePath(input.sessionId), line, "utf8");
        for (const sub of this.listeners) {
          if (!sub.sessionId || sub.sessionId === recorded.sessionId) {
            try {
              sub.fn(recorded);
            } catch {
              // Ignore misbehaving subscriber so event persistence never fails.
            }
          }
        }
      });
    this.writeQueueBySession.set(input.sessionId, nextQueue);
    await nextQueue;
    return recorded;
  }

  async readEvents(sessionId: string, afterSeq = 0): Promise<HarnessEvent[]> {
    try {
      const content = await readFile(this.sessionFilePath(sessionId), "utf8");
      const events: HarnessEvent[] = [];
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as HarnessEvent;
          if (typeof parsed.seq === "number" && parsed.seq > afterSeq) {
            events.push(parsed);
          }
        } catch {
          // Skip partial/corrupted trailing line cleanly.
        }
      }
      return events;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT") return [];
      throw error;
    }
  }
}
