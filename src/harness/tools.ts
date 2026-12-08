import dns from "node:dns/promises";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import type { DockerProbeResult, SandboxConfig, ToolName } from "@/lib/harness/protocol";
import type { FetchLike, ToolSchema } from "./llm-client";
import { DEFAULT_SANDBOX_CONFIG, executeSandboxedCommand } from "./sandbox";
import { HARNESS_VERSION } from "./version";

const MAX_FILE_BYTES = 32 * 1024;
const MAX_EXEC_OUTPUT = 16 * 1024;
const MAX_WEB_BYTES = 32 * 1024;
const MAX_WEB_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface ToolExecContext {
  workspaceRoot: string;
  fetchImpl?: FetchLike;
  lookupImpl?: (hostname: string) => Promise<string[]>;
  githubApiBase?: string;
  githubToken?: string;
  allowLocalWebFetch?: boolean;
  signal?: AbortSignal;
  sandboxConfig?: SandboxConfig;
  dockerProbe?: () => Promise<DockerProbeResult>;
  baseEnv?: Record<string, string | undefined>;
}

export interface ToolExecResult {
  ok: boolean;
  output: string;
}

const BASE_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: "read_file",
    description: "读取工作区内文本文件的内容（支持可选起止行）。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对工作区根目录的文件路径" },
        startLine: { type: "number", description: "起始行号（从 1 开始，可选）" },
        endLine: { type: "number", description: "结束行号（含，可选）" },
      },
      required: ["path"],
    },
  },
  {
    name: "list_dir",
    description: "列出工作区内目录的直接子项。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对工作区根目录的目录路径，默认 ." },
      },
    },
  },
  {
    name: "write_file",
    description: "在工作区内创建或覆盖文件。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对工作区根目录的文件路径" },
        content: { type: "string", description: "完整文件内容" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "在工作区已有文件中执行精确字符串替换。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对工作区根目录的文件路径" },
        target: { type: "string", description: "待替换的原文本" },
        replacement: { type: "string", description: "替换后的新文本" },
        replaceAll: { type: "boolean", description: "是否替换全部匹配，默认 false" },
      },
      required: ["path", "target", "replacement"],
    },
  },
  {
    name: "run_command",
    description: "在工作区目录内执行单条 shell 命令并返回退出码与输出。",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的命令" },
        cwd: { type: "string", description: "相对工作区根目录的工作目录，默认 ." },
        timeoutMs: { type: "number", description: "超时毫秒数（默认 30000，最大 120000）" },
      },
      required: ["command"],
    },
  },
  {
    name: "web_fetch",
    description: "通过 HTTP GET 抓取公开网页文本。",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "http:// 或 https:// 网址" },
      },
      required: ["url"],
    },
  },
  {
    name: "github_api",
    description: "直接调用 GitHub REST API（无需本机 gh CLI），endpoint 必须以 / 开头。",
    parameters: {
      type: "object",
      properties: {
        endpoint: { type: "string", description: "以 / 开头的 API 路径，例如 /repos/owner/repo" },
        method: { type: "string", enum: ["GET", "POST", "PATCH", "PUT", "DELETE"], description: "HTTP 方法，默认 GET" },
        body: { type: "object", description: "可选 JSON 请求体" },
      },
      required: ["endpoint"],
    },
  },
  {
    name: "ask_user_question",
    description: "需要用户拍板时提出一个结构化问题（附带 2-4 个明确选项）。",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "需要用户确认的问题" },
        options: {
          type: "array",
          description: "选项列表，每项含 id、label 与可选 description",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
            },
            required: ["id", "label"],
          },
        },
        allowCustom: { type: "boolean", description: "是否允许补充自定义文本" },
      },
      required: ["question", "options"],
    },
  },
];

const DELEGATE_SCHEMA: ToolSchema = {
  name: "delegate_task",
  description: "宗主把子差事派给指定子弟，子弟执行完毕后向宗主禀报。",
  parameters: {
    type: "object",
    properties: {
      workerId: { type: "string", description: "目标子弟的 ID" },
      goal: { type: "string", description: "要子弟完成的具体目标" },
      outOfScope: { type: "string", description: "不做什么（边界约束）" },
      artifact: { type: "string", description: "期望呈交的输出物形式" },
      isolateBranch: {
        type: "boolean",
        description: "为 true 且当前处于 Git 仓库差事中时，为该子弟检出独立 git worktree 分支（避免并行修改冲突）",
      },
    },
    required: ["workerId", "goal"],
  },
};

const DISPATCH_PARALLEL_PLAN_SCHEMA: ToolSchema = {
  name: "dispatch_parallel_plan",
  description:
    "宗主将复杂任务拆解为带依赖关系（dependsOn）的有向无环图（DAG），并行调度多位子弟在独立 git worktree 分支中同步执行，并在完成后自动合并集成分支。",
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "本次并行协作计划的简短标题" },
      maxConcurrency: { type: "number", description: "最大同时运行子弟数（1-6，默认 3）" },
      autoMerge: {
        type: "boolean",
        description: "全部子任务办结后是否申请将各子弟 worktree 分支合并到集成分支，默认 false；即使设为 true，合并前也必须经过用户批阅放行",
      },
      nodes: {
        type: "array",
        description: "DAG 子任务节点数组",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "节点唯一标识，例如 research / frontend / backend / qa" },
            title: { type: "string", description: "节点展示名称" },
            workerId: { type: "string", description: "承办子弟 ID" },
            goal: { type: "string", description: "该子任务的具体目标" },
            outOfScope: { type: "string", description: "边界约束（不做什么）" },
            artifact: { type: "string", description: "期望输出物" },
            dependsOn: {
              type: "array",
              items: { type: "string" },
              description: "前置依赖节点 id 列表，留空表示可立即并发启动",
            },
            isolateBranch: {
              type: "boolean",
              description: "是否分配独立 git worktree 分支，默认 true",
            },
          },
          required: ["id", "title", "workerId", "goal"],
        },
      },
    },
    required: ["title", "nodes"],
  },
};

export function toolSchemasForRole(projectRole: "lead" | "worker" | "watchdog"): ToolSchema[] {
  if (projectRole === "watchdog") return [];
  if (projectRole === "lead") {
    return [...BASE_TOOL_SCHEMAS, DELEGATE_SCHEMA, DISPATCH_PARALLEL_PLAN_SCHEMA];
  }
  return [...BASE_TOOL_SCHEMAS];
}

export function resolveWithinWorkspace(workspaceRoot: string, inputPath: string): string {
  const root = path.resolve(workspaceRoot);
  const candidate = path.resolve(root, inputPath || ".");
  const rel = path.relative(root, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`路径越界：${inputPath} 超出工作区根目录`);
  }
  return candidate;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
  if (a >= 224) return true; // Multicast & reserved/broadcast
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const stripped = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const ipKind = net.isIP(stripped);
  if (ipKind === 4) {
    return isBlockedIpv4(stripped);
  }
  if (ipKind === 6) {
    if (stripped === "::" || stripped === "::1" || stripped === "0:0:0:0:0:0:0:1" || stripped === "0:0:0:0:0:0:0:0") {
      return true;
    }
    // IPv4-mapped IPv6 in dotted form (::ffff:127.0.0.1)
    const dottedMapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(stripped);
    if (dottedMapped?.[1]) {
      return isBlockedIpv4(dottedMapped[1]);
    }
    // IPv4-mapped IPv6 in URL-normalized hex form (::ffff:7f00:1)
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(stripped);
    if (hexMapped?.[1] && hexMapped[2]) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(ipv4);
    }
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    const firstHextet = stripped.split(":")[0] ?? "";
    const firstVal = parseInt(firstHextet, 16);
    if (Number.isFinite(firstVal)) {
      if ((firstVal & 0xfe00) === 0xfc00) return true;
      if ((firstVal & 0xffc0) === 0xfe80) return true;
      if ((firstVal & 0xff00) === 0xff00) return true;
    }
    return false;
  }
  return false;
}

export function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!lower) return true;
  if (
    lower === "localhost" ||
    lower === "localhost.localdomain" ||
    lower === "metadata" ||
    lower === "metadata.google.internal" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".home.arpa")
  ) {
    return true;
  }
  const stripped = lower.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (net.isIP(stripped) !== 0) {
    return isBlockedIpAddress(stripped);
  }
  return false;
}

async function defaultDnsLookup(hostname: string): Promise<string[]> {
  const entries = await dns.lookup(hostname, { all: true });
  return entries.map((e) => e.address);
}

async function validateWebFetchTarget(parsed: URL, ctx: ToolExecContext): Promise<string | null> {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "只允许 http:// 或 https:// 协议。";
  }
  if (ctx.allowLocalWebFetch) return null;
  if (isBlockedHostname(parsed.hostname)) {
    return `已阻止访问内网或本机地址：${parsed.hostname}`;
  }
  const stripped = parsed.hostname.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const shouldLookup = net.isIP(stripped) === 0 && (Boolean(ctx.lookupImpl) || !ctx.fetchImpl);
  if (shouldLookup) {
    try {
      const lookup = ctx.lookupImpl ?? defaultDnsLookup;
      const addresses = await lookup(parsed.hostname);
      if (!addresses.length) {
        return `无法解析主机地址：${parsed.hostname}`;
      }
      for (const addr of addresses) {
        if (isBlockedIpAddress(addr)) {
          return `已阻止访问解析到内网或本机地址（${addr}）的主机：${parsed.hostname}`;
        }
      }
    } catch {
      return `无法解析主机地址：${parsed.hostname}`;
    }
  }
  return null;
}

function stripHtml(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateOutput(text: string, maxBytes: number): string {
  if (text.length <= maxBytes) return text;
  return `${text.slice(0, maxBytes)}\n…（输出过长，已截断至 ${maxBytes} 字符）`;
}

export async function executeBuiltinTool(
  toolName: Exclude<
    ToolName,
    "delegate_task" | "dispatch_parallel_plan" | "merge_dag_branches" | "ask_user_question" | "budget_override"
  >,
  args: Record<string, unknown>,
  ctx: ToolExecContext,
): Promise<ToolExecResult> {
  try {
    switch (toolName) {
      case "read_file": {
        const target = resolveWithinWorkspace(ctx.workspaceRoot, String(args.path ?? ""));
        const content = await readFile(target, "utf8");
        const lines = content.split(/\r?\n/);
        const start = typeof args.startLine === "number" && args.startLine >= 1 ? Math.floor(args.startLine) : 1;
        const end = typeof args.endLine === "number" && args.endLine >= start ? Math.floor(args.endLine) : lines.length;
        const slice = lines.slice(start - 1, end).join("\n");
        return { ok: true, output: truncateOutput(slice, MAX_FILE_BYTES) };
      }
      case "list_dir": {
        const target = resolveWithinWorkspace(ctx.workspaceRoot, String(args.path ?? "."));
        const entries = await readdir(target, { withFileTypes: true });
        const lines = entries.slice(0, 200).map((entry) =>
          `${entry.isDirectory() ? "[dir]" : "[file]"} ${entry.name}`,
        );
        return { ok: true, output: lines.join("\n") || "（空目录）" };
      }
      case "write_file": {
        const relPath = String(args.path ?? "");
        const target = resolveWithinWorkspace(ctx.workspaceRoot, relPath);
        await mkdir(path.dirname(target), { recursive: true });
        const content = String(args.content ?? "");
        await writeFile(target, content, "utf8");
        return { ok: true, output: `已写入 ${relPath}（${content.length} 字符）` };
      }
      case "edit_file": {
        const relPath = String(args.path ?? "");
        const target = resolveWithinWorkspace(ctx.workspaceRoot, relPath);
        const original = await readFile(target, "utf8");
        const needle = String(args.target ?? "");
        const replacement = String(args.replacement ?? "");
        if (!needle || !original.includes(needle)) {
          return { ok: false, output: `未在 ${relPath} 中找到匹配的目标片段。` };
        }
        const replaceAll = Boolean(args.replaceAll);
        const updated = replaceAll
          ? original.split(needle).join(replacement)
          : original.replace(needle, replacement);
        await writeFile(target, updated, "utf8");
        return { ok: true, output: `已更新 ${relPath}` };
      }
      case "run_command": {
        const command = String(args.command ?? "").trim();
        if (!command) return { ok: false, output: "命令不能为空。" };
        const cwd = resolveWithinWorkspace(ctx.workspaceRoot, String(args.cwd ?? "."));
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 30_000, 500), 120_000);
        const sandboxed = await executeSandboxedCommand({
          command,
          cwd,
          workspaceRoot: ctx.workspaceRoot,
          config: ctx.sandboxConfig ?? DEFAULT_SANDBOX_CONFIG,
          timeoutMs,
          maxOutputChars: MAX_EXEC_OUTPUT,
          signal: ctx.signal,
          baseEnv: ctx.baseEnv,
          dockerProbe: ctx.dockerProbe,
        });
        return { ok: sandboxed.ok, output: sandboxed.output };
      }
      case "web_fetch": {
        const rawUrl = String(args.url ?? "").trim();
        let currentUrl: URL;
        try {
          currentUrl = new URL(rawUrl);
        } catch {
          return { ok: false, output: `无效网址：${rawUrl}` };
        }
        const initialErr = await validateWebFetchTarget(currentUrl, ctx);
        if (initialErr) {
          return { ok: false, output: initialErr };
        }
        const fetchImpl = ctx.fetchImpl ?? fetch;
        const timeout = AbortSignal.timeout(15_000);
        const controller = new AbortController();
        const abort = () => controller.abort();
        timeout.addEventListener("abort", abort, { once: true });
        ctx.signal?.addEventListener("abort", abort, { once: true });
        try {
          let response: Response | null = null;
          for (let hop = 0; hop <= MAX_WEB_REDIRECTS; hop += 1) {
            response = await fetchImpl(currentUrl.toString(), {
              method: "GET",
              redirect: "manual",
              signal: controller.signal,
              headers: { "user-agent": `yishitang-harness/${HARNESS_VERSION}` },
            });
            if (!REDIRECT_STATUSES.has(response.status)) {
              break;
            }
            if (hop === MAX_WEB_REDIRECTS) {
              return { ok: false, output: `重定向次数过多（超过 ${MAX_WEB_REDIRECTS} 次），已中止抓取。` };
            }
            const location = response.headers.get("location");
            if (!location) {
              return { ok: false, output: `重定向响应（HTTP ${response.status}）缺少 Location 头。` };
            }
            let nextUrl: URL;
            try {
              nextUrl = new URL(location, currentUrl);
            } catch {
              return { ok: false, output: `重定向目标无效：${location}` };
            }
            const redirectErr = await validateWebFetchTarget(nextUrl, ctx);
            if (redirectErr) {
              return { ok: false, output: `重定向目标被拦截：${redirectErr}` };
            }
            currentUrl = nextUrl;
          }
          if (!response) {
            return { ok: false, output: "未能获取网页响应。" };
          }
          const contentType = response.headers.get("content-type") ?? "";
          const raw = await response.text();
          const cleaned = contentType.includes("html") ? stripHtml(raw) : raw;
          return {
            ok: response.ok,
            output: `HTTP ${response.status}\n${truncateOutput(cleaned, MAX_WEB_BYTES)}`,
          };
        } finally {
          timeout.removeEventListener("abort", abort);
          ctx.signal?.removeEventListener("abort", abort);
        }
      }
      case "github_api": {
        const endpoint = String(args.endpoint ?? "").trim();
        if (!endpoint.startsWith("/")) {
          return { ok: false, output: "GitHub API endpoint 必须以 / 开头。" };
        }
        const method = typeof args.method === "string" ? args.method.trim().toUpperCase() : "GET";
        if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method)) {
          return { ok: false, output: `不支持的 HTTP 方法：${method}` };
        }
        const base = (ctx.githubApiBase ?? "https://api.github.com").replace(/\/+$/, "");
        const url = `${base}${endpoint}`;
        const headers: Record<string, string> = {
          accept: "application/vnd.github+json",
          "user-agent": `yishitang-harness/${HARNESS_VERSION}`,
        };
        if (ctx.githubToken) {
          headers.authorization = `Bearer ${ctx.githubToken}`;
        }
        const hasBody = method !== "GET" && args.body !== undefined;
        if (hasBody) headers["content-type"] = "application/json";

        const fetchImpl = ctx.fetchImpl ?? fetch;
        const timeout = AbortSignal.timeout(15_000);
        const controller = new AbortController();
        const abort = () => controller.abort();
        timeout.addEventListener("abort", abort, { once: true });
        ctx.signal?.addEventListener("abort", abort, { once: true });
        try {
          const response = await fetchImpl(url, {
            method,
            redirect: "error",
            headers,
            body: hasBody ? JSON.stringify(args.body) : undefined,
            signal: controller.signal,
          });
          const text = await response.text();
          return {
            ok: response.ok,
            output: `HTTP ${response.status}\n${truncateOutput(text, MAX_WEB_BYTES)}`,
          };
        } finally {
          timeout.removeEventListener("abort", onAbortFallback(abort));
          ctx.signal?.removeEventListener("abort", abort);
        }
      }
    }
  } catch (error) {
    return {
      ok: false,
      output: error instanceof Error ? error.message : "工具执行失败",
    };
  }
}

function onAbortFallback(fn: () => void) {
  return fn;
}
