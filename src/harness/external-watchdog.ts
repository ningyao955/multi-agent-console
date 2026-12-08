import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ExternalWatchdogIncident,
  ExternalWatchdogStatus,
  HarnessTurnSummary,
} from "@/lib/harness/protocol";

export interface SupervisedChild {
  pid?: number;
  exitCode: number | null;
  kill: () => void;
  onExit: (cb: (code: number | null) => void) => void;
}

export interface HarnessSupervisorOptions {
  dataDir: string;
  harnessUrl: string;
  authToken?: string;
  intervalMs?: number;
  stallTimeoutMs?: number;
  maxHealthFailures?: number;
  fetchImpl?: typeof fetch;
  spawnChild?: () => SupervisedChild;
  onIncident?: (incident: ExternalWatchdogIncident) => void;
}

export function supervisorStatusPath(dataDir: string): string {
  return path.join(dataDir, "supervisor-status.json");
}

export function externalWatchdogLogPath(dataDir: string): string {
  return path.join(dataDir, "external-watchdog.ndjson");
}

export async function readExternalWatchdogStatus(
  dataDir: string,
): Promise<ExternalWatchdogStatus> {
  try {
    const raw = await readFile(supervisorStatusPath(dataDir), "utf8");
    return JSON.parse(raw) as ExternalWatchdogStatus;
  } catch {
    return {
      active: false,
      state: "standalone",
      restartCount: 0,
      lastIncident: null,
    };
  }
}

export async function readExternalWatchdogIncidents(
  dataDir: string,
  limit = 30,
): Promise<ExternalWatchdogIncident[]> {
  try {
    const raw = await readFile(externalWatchdogLogPath(dataDir), "utf8");
    const items: ExternalWatchdogIncident[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed) as ExternalWatchdogIncident);
      } catch {
        // Ignore malformed line
      }
    }
    return items.slice(-limit);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
}

export function createNodeHarnessSpawner(input: {
  cliScriptPath: string;
  port: number;
  workspaceRoot: string;
  dataDir: string;
  authToken?: string;
}): () => SupervisedChild {
  return () => {
    const child = spawn(
      process.execPath,
      [
        ...(input.cliScriptPath.endsWith(".ts") ? ["--import", "tsx"] : []),
        input.cliScriptPath,
        "serve",
        "--port",
        String(input.port),
        "--workspace",
        input.workspaceRoot,
        "--data-dir",
        input.dataDir,
      ],
      {
        cwd: input.workspaceRoot,
        env: {
          ...process.env,
          ...(input.authToken ? { YISHITANG_HARNESS_TOKEN: input.authToken } : {}),
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return {
      pid: child.pid,
      get exitCode() {
        return child.exitCode;
      },
      kill: () => {
        try {
          child.kill();
        } catch {
          // Ignore exited child
        }
      },
      onExit: (cb) => {
        child.once("exit", (code) => cb(code));
      },
    };
  };
}

export class HarnessSupervisor {
  private readonly dataDir: string;
  private readonly harnessUrl: string;
  private readonly authToken?: string;
  private readonly intervalMs: number;
  private readonly stallTimeoutMs: number;
  private readonly maxHealthFailures: number;
  private readonly fetchImpl: typeof fetch;
  private readonly spawnChild: () => SupervisedChild;
  private readonly onIncident?: (incident: ExternalWatchdogIncident) => void;

  private child: SupervisedChild | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private restarting = false;
  private restartCount = 0;
  private healthFailures = 0;
  private lastIncident: ExternalWatchdogIncident | null = null;
  private state: ExternalWatchdogStatus["state"] = "healthy";
  private lastCheckAt: string | undefined;

  constructor(options: HarnessSupervisorOptions) {
    this.dataDir = options.dataDir;
    this.harnessUrl = options.harnessUrl.replace(/\/+$/, "");
    this.authToken = options.authToken?.trim() || undefined;
    this.intervalMs = options.intervalMs ?? 5_000;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 120_000;
    this.maxHealthFailures = options.maxHealthFailures ?? 3;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.spawnChild =
      options.spawnChild ??
      (() => {
        throw new Error("未提供 spawnChild 实现");
      });
    this.onIncident = options.onIncident;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.launchChild();
    await this.writeStatus();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.child && this.child.exitCode === null) {
      this.child.kill();
    }
    this.child = null;
    this.state = "standalone";
    await this.writeStatus(false);
  }

  private async launchChild(): Promise<void> {
    const child = this.spawnChild();
    this.child = child;
    this.healthFailures = 0;
    this.state = "healthy";
    child.onExit((code) => {
      if (this.stopped || this.child !== child) return;
      void this.handleChildExit(code);
    });
  }

  private async handleChildExit(code: number | null): Promise<void> {
    if (this.stopped || this.restarting) return;
    await this.recordIncident({
      kind: "process_exit",
      detail: `本机引擎异常退出（code=${code ?? "null"}），准备重启。`,
      restartCount: this.restartCount + 1,
    });
    await this.restartChild("进程退出");
  }

  private async restartChild(reason: string): Promise<void> {
    if (this.stopped || this.restarting) return;
    this.restarting = true;
    this.state = "restarting";
    await this.writeStatus();
    try {
      if (this.child && this.child.exitCode === null) {
        this.child.kill();
      }
      this.restartCount += 1;
      await this.launchChild();
      await this.recordIncident({
        kind: "restarted",
        detail: `外部监护已重启本机引擎（原因：${reason}）。`,
        restartCount: this.restartCount,
      });
    } finally {
      this.restarting = false;
      await this.writeStatus();
    }
  }

  async tick(): Promise<void> {
    if (this.stopped || this.restarting) return;
    const now = new Date().toISOString();
    this.lastCheckAt = now;

    const authHeaders = this.authToken
      ? { Authorization: `Bearer ${this.authToken}` }
      : undefined;

    try {
      const healthRes = await this.fetchImpl(`${this.harnessUrl}/health`, {
        headers: authHeaders,
        signal: AbortSignal.timeout(2_500),
      });
      if (!healthRes.ok) throw new Error(`HTTP ${healthRes.status}`);
      this.healthFailures = 0;
      this.state = "healthy";
    } catch (error) {
      this.healthFailures += 1;
      this.state = "degraded";
      if (this.healthFailures >= this.maxHealthFailures) {
        await this.recordIncident({
          kind: "health_failed",
          detail: `连续 ${this.healthFailures} 次健康探活失败（${error instanceof Error ? error.message : "不可达"}），触发重启。`,
        });
        await this.restartChild("健康探活失败");
        return;
      }
      await this.writeStatus();
      return;
    }

    try {
      const turnsRes = await this.fetchImpl(`${this.harnessUrl}/turns`, {
        headers: authHeaders,
        signal: AbortSignal.timeout(2_500),
      });
      if (turnsRes.ok) {
        const body = (await turnsRes.json()) as { turns?: HarnessTurnSummary[] };
        const turns = Array.isArray(body.turns) ? body.turns : [];
        const nowMs = Date.now();
        for (const turn of turns) {
          // Only running turns can stall; paused or awaiting_approval intentionally wait for the user.
          if (turn.status !== "running") continue;
          const updatedMs = new Date(turn.updatedAt || turn.startedAt).getTime();
          if (Number.isFinite(updatedMs) && nowMs - updatedMs > this.stallTimeoutMs) {
            await this.fetchImpl(
              `${this.harnessUrl}/turns/${encodeURIComponent(turn.turnId)}/cancel`,
              { method: "POST", headers: authHeaders },
            );
            await this.recordIncident({
              kind: "turn_stalled",
              detail: `轮次 ${turn.turnId} 卡死超过 ${Math.round(this.stallTimeoutMs / 1000)} 秒，已自动中止。`,
              turnId: turn.turnId,
            });
          }
        }
      }
    } catch {
      // Turn polling failure will be caught by next health cycle if persistent
    }

    await this.writeStatus();
  }

  private async recordIncident(
    input: Omit<ExternalWatchdogIncident, "id" | "at">,
  ): Promise<void> {
    const incident: ExternalWatchdogIncident = {
      id: `wd-${crypto.randomUUID()}`,
      at: new Date().toISOString(),
      ...input,
    };
    this.lastIncident = incident;
    await mkdir(this.dataDir, { recursive: true });
    await appendFile(
      externalWatchdogLogPath(this.dataDir),
      `${JSON.stringify(incident)}\n`,
      "utf8",
    );
    this.onIncident?.(incident);
  }

  private async writeStatus(active = !this.stopped): Promise<void> {
    const status: ExternalWatchdogStatus = {
      active,
      supervisorPid: process.pid,
      harnessPid: this.child?.pid,
      state: active ? this.state : "standalone",
      restartCount: this.restartCount,
      lastCheckAt: this.lastCheckAt,
      lastIncident: this.lastIncident,
    };
    const file = supervisorStatusPath(this.dataDir);
    await mkdir(this.dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(status, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }
}
