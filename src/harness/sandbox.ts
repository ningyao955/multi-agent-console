import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DockerProbeResult,
  SandboxConfig,
  SandboxMode,
  SandboxStatus,
} from "@/lib/harness/protocol";

const execFileAsync = promisify(execFile);

/**
 * Strict allowlist of non-secret OS environment variables forwarded to child commands
 * in process_hardened mode. Prevents child commands from leaking host API keys/tokens.
 */
export const SANDBOX_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "windir",
  "COMSPEC",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NODE_ENV",
  "TERM",
  "NO_COLOR",
  "CI",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
] as const;

const SECRET_ENV_NAME_RE =
  /(?:key|token|secret|password|passwd|credential|auth|cookie|openai|anthropic|deepseek|gemini|google_api|xai|grok|github_token|gh_token|aws_|azure_|yishitang_)/i;

const DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  mode: "process_hardened",
  dockerImage: "node:22-alpine",
  allowNetwork: false,
  memoryLimitMb: 1024,
  cpuLimit: 2,
  pidsLimit: 128,
  timeoutMs: 30_000,
};

export function buildSanitizedEnv(
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const allowSet = new Set(SANDBOX_ENV_ALLOWLIST.map((k) => k.toLowerCase()));
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    if (SECRET_ENV_NAME_RE.test(key)) continue;
    if (!allowSet.has(key.toLowerCase())) continue;
    clean[key] = value;
  }
  clean.GIT_TERMINAL_PROMPT = "0";
  return clean;
}

export function normalizeSandboxConfig(
  raw: Partial<SandboxConfig> | null | undefined,
  base: SandboxConfig = DEFAULT_SANDBOX_CONFIG,
): SandboxConfig {
  if (!raw || typeof raw !== "object") return { ...base };
  const mode: SandboxMode =
    raw.mode === "docker_container" || raw.mode === "process_hardened" ? raw.mode : base.mode;
  const rawImage = typeof raw.dockerImage === "string" ? raw.dockerImage.trim() : "";
  const dockerImage = DOCKER_IMAGE_RE.test(rawImage) ? rawImage : base.dockerImage;
  const clamp = (val: unknown, fb: number, min: number, max: number) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fb;
  };
  return {
    mode,
    dockerImage,
    allowNetwork: raw.allowNetwork !== undefined ? Boolean(raw.allowNetwork) : base.allowNetwork,
    memoryLimitMb: clamp(raw.memoryLimitMb, base.memoryLimitMb, 128, 16_384),
    cpuLimit: clamp(raw.cpuLimit, base.cpuLimit, 1, 16),
    pidsLimit: clamp(raw.pidsLimit, base.pidsLimit, 16, 1024),
    timeoutMs: clamp(raw.timeoutMs, base.timeoutMs, 1_000, 120_000),
  };
}

export type DockerExecFn = (
  file: string,
  args: string[],
  options: { timeout?: number; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr: string }>;

export async function probeDockerSandbox(execImpl?: DockerExecFn): Promise<DockerProbeResult> {
  const checkedAt = new Date().toISOString();
  const runner: DockerExecFn =
    execImpl ??
    (async (file, args, options) => {
      const res = await execFileAsync(file, args, options);
      return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
    });
  try {
    const { stdout } = await runner("docker", ["info", "--format", "{{.ServerVersion}}"], {
      timeout: 3_500,
      windowsHide: true,
    });
    const version = stdout.trim();
    if (version) {
      return { available: true, version, checkedAt };
    }
    return { available: false, reason: "Docker 未返回守护进程版本", checkedAt };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      reason: msg.includes("ENOENT") ? "本机未安装 Docker CLI" : "Docker 守护进程未运行或不可访问",
      checkedAt,
    };
  }
}

export function buildDockerRunArgs(params: {
  workspaceRoot: string;
  cwd: string;
  command: string;
  config: SandboxConfig;
}): string[] {
  const root = path.resolve(params.workspaceRoot);
  const rel = path.relative(root, path.resolve(params.cwd));
  const posixRel = rel && rel !== "." ? rel.split(path.sep).join("/") : "";
  const containerWorkdir = posixRel ? `/workspace/${posixRel}` : "/workspace";

  const args = [
    "run",
    "--rm",
    "--init",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--cpus=${params.config.cpuLimit}`,
    `--memory=${params.config.memoryLimitMb}m`,
    `--pids-limit=${params.config.pidsLimit}`,
  ];
  if (!params.config.allowNetwork) {
    args.push("--network=none");
  }
  args.push(
    "-v",
    `${root}:/workspace`,
    "-w",
    containerWorkdir,
    params.config.dockerImage,
    "sh",
    "-c",
    params.command,
  );
  return args;
}

function terminateProcessTree(pid: number | undefined): void {
  if (typeof pid !== "number" || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3_000,
      });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore already exited child
    }
  }
}

export interface SandboxedCommandResult {
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  sandboxMode: SandboxMode;
  stdout: string;
  stderr: string;
  output: string;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（输出过长，已截断至 ${maxChars} 字符）`;
}

export async function executeSandboxedCommand(params: {
  command: string;
  cwd: string;
  workspaceRoot: string;
  config: SandboxConfig;
  timeoutMs?: number;
  maxOutputChars?: number;
  signal?: AbortSignal;
  baseEnv?: Record<string, string | undefined>;
  dockerProbe?: () => Promise<DockerProbeResult>;
  dockerRunner?: (
    args: string[],
    opts: { timeoutMs: number; signal?: AbortSignal },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean }>;
}): Promise<SandboxedCommandResult> {
  const timeoutMs = Math.min(
    Math.max(params.timeoutMs ?? params.config.timeoutMs ?? 30_000, 500),
    120_000,
  );
  const maxOutputChars = params.maxOutputChars ?? 16_384;

  if (params.config.mode === "docker_container") {
    const probe = params.dockerProbe ? await params.dockerProbe() : await probeDockerSandbox();
    if (!probe.available) {
      const msg = `Docker 容器沙箱不可用（${probe.reason ?? "守护进程未启动"}）。为保障安全，不会静默降级到宿主机执行；请启动 Docker 或在通联页切换为「进程硬隔离」。`;
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        sandboxMode: "docker_container",
        stdout: "",
        stderr: msg,
        output: `exitCode: 1\nsandbox: docker_container (unavailable)\nstderr:\n${msg}`,
      };
    }

    const dockerArgs = buildDockerRunArgs({
      workspaceRoot: params.workspaceRoot,
      cwd: params.cwd,
      command: params.command,
      config: params.config,
    });

    if (params.dockerRunner) {
      const res = await params.dockerRunner(dockerArgs, { timeoutMs, signal: params.signal });
      const out = truncateText(res.stdout, maxOutputChars);
      const err = truncateText(res.stderr, maxOutputChars);
      const timedOut = Boolean(res.timedOut);
      const body = [
        `exitCode: ${res.exitCode}${timedOut ? " (timedOut)" : ""}`,
        `sandbox: docker_container (${params.config.dockerImage}, network=${params.config.allowNetwork ? "bridge" : "none"})`,
        out ? `stdout:\n${out}` : "",
        err ? `stderr:\n${err}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return {
        ok: res.exitCode === 0 && !timedOut,
        exitCode: res.exitCode,
        timedOut,
        sandboxMode: "docker_container",
        stdout: out,
        stderr: err,
        output: body,
      };
    }

    return runSpawnedProcess({
      file: "docker",
      args: dockerArgs,
      cwd: params.workspaceRoot,
      env: buildSanitizedEnv(params.baseEnv),
      shell: false,
      timeoutMs,
      maxOutputChars,
      signal: params.signal,
      sandboxMode: "docker_container",
      sandboxBanner: `docker_container (${params.config.dockerImage}, network=${params.config.allowNetwork ? "bridge" : "none"})`,
    });
  }

  // Tier 1: Hardened Host Process Sandbox (sanitized env allowlist + process-tree timeout kill)
  const isWin = process.platform === "win32";
  const file = isWin ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
  const args = isWin ? ["/d", "/s", "/c", `"${params.command}"`] : ["-c", params.command];
  return runSpawnedProcess({
    file,
    args,
    cwd: params.cwd,
    env: buildSanitizedEnv(params.baseEnv),
    shell: false,
    windowsVerbatimArguments: isWin,
    timeoutMs,
    maxOutputChars,
    signal: params.signal,
    sandboxMode: "process_hardened",
    sandboxBanner: "process_hardened (env-sanitized, tree-timeout)",
  });
}

function runSpawnedProcess(params: {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  shell: boolean;
  windowsVerbatimArguments?: boolean;
  timeoutMs: number;
  maxOutputChars: number;
  signal?: AbortSignal;
  sandboxMode: SandboxMode;
  sandboxBanner: string;
}): Promise<SandboxedCommandResult> {
  return new Promise((resolve) => {
    const child = spawn(params.file, params.args, {
      cwd: params.cwd,
      env: params.env as NodeJS.ProcessEnv,
      shell: params.shell,
      windowsVerbatimArguments: params.windowsVerbatimArguments,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const capBytes = params.maxOutputChars * 2;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < capBytes) stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < capBytes) stderr += String(chunk);
    });

    const onAbort = () => {
      timedOut = true;
      terminateProcessTree(child.pid);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child.pid);
    }, params.timeoutMs);

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const finalize = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      const out = truncateText(stdout, params.maxOutputChars);
      const err = truncateText(stderr, params.maxOutputChars);
      const body = [
        `exitCode: ${code}${timedOut ? " (timedOut)" : ""}`,
        `sandbox: ${params.sandboxBanner}`,
        out ? `stdout:\n${out}` : "",
        err ? `stderr:\n${err}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      resolve({
        ok: code === 0 && !timedOut,
        exitCode: code,
        timedOut,
        sandboxMode: params.sandboxMode,
        stdout: out,
        stderr: err,
        output: body,
      });
    };

    child.on("error", (err) => {
      stderr += err instanceof Error ? err.message : String(err);
      finalize(1);
    });
    child.on("close", (code) => {
      finalize(typeof code === "number" ? code : timedOut ? 124 : 1);
    });
  });
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
  await rename(tmp, filePath);
}

export class SandboxManager {
  private readonly configPath: string;
  private config: SandboxConfig = { ...DEFAULT_SANDBOX_CONFIG };
  private loaded = false;
  private cachedDocker: DockerProbeResult | null = null;
  private readonly dockerExecImpl?: DockerExecFn;

  constructor(dataDir: string, options?: { dockerExecImpl?: DockerExecFn }) {
    this.configPath = path.join(path.resolve(dataDir), "sandbox.json");
    this.dockerExecImpl = options?.dockerExecImpl;
  }

  async getConfig(): Promise<SandboxConfig> {
    if (!this.loaded) {
      try {
        const raw = await readFile(this.configPath, "utf8");
        this.config = normalizeSandboxConfig(JSON.parse(raw) as Partial<SandboxConfig>);
      } catch {
        this.config = { ...DEFAULT_SANDBOX_CONFIG };
      }
      this.loaded = true;
    }
    return { ...this.config };
  }

  async updateConfig(patch: Partial<SandboxConfig>): Promise<SandboxStatus> {
    const current = await this.getConfig();
    this.config = normalizeSandboxConfig(patch, current);
    await atomicWriteJson(this.configPath, this.config);
    return this.getStatus(true);
  }

  async probeDocker(forceRefresh = false): Promise<DockerProbeResult> {
    if (!forceRefresh && this.cachedDocker) return { ...this.cachedDocker };
    this.cachedDocker = await probeDockerSandbox(this.dockerExecImpl);
    return { ...this.cachedDocker };
  }

  async getStatus(refreshDocker = false): Promise<SandboxStatus> {
    const config = await this.getConfig();
    const docker = await this.probeDocker(refreshDocker);
    return {
      config,
      docker,
      envAllowlistCount: SANDBOX_ENV_ALLOWLIST.length,
    };
  }
}
