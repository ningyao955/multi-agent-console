import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  DEFAULT_HARNESS_PORT,
  type BudgetPolicy,
  type CiHealerConfig,
  type CreateMemoryInput,
  type GitHubPollerConfig,
  type HarnessEvent,
  type HarnessHealth,
  type HarnessStateResponse,
  type IntakeEventInput,
  type IntakePolicy,
  type MemoryEntry,
  type ResolveRequestBody,
  type SandboxConfig,
  type StartTurnRequest,
} from "@/lib/harness/protocol";
import type { PersistedConsole } from "@/lib/persist";
import { HarnessRuntime, type HarnessRuntimeOptions, type HarnessSecrets } from "./agent-loop";
import { CiHealer } from "./ci-healer";
import { readExternalWatchdogIncidents, readExternalWatchdogStatus } from "./external-watchdog";
import { GitHubPoller } from "./github-poller";
import { IntakeManager } from "./intake";
import { checkModelWithKey } from "./llm-client";
import { importLegacyPayload, LocalKeyStore, LocalStateStore } from "./storage";
import { HARNESS_VERSION } from "./version";
import { listTaskWorkspaces, removeTaskWorkspace } from "./workspaces";

export interface HarnessServerOptions extends Partial<HarnessRuntimeOptions> {
  port?: number;
  authToken?: string;
}

export interface HarnessServerHandle {
  server: http.Server;
  runtime: HarnessRuntime;
  stateStore: LocalStateStore;
  keyStore: LocalKeyStore;
  intake: IntakeManager;
  githubPoller: GitHubPoller;
  ciHealer: CiHealer;
  port: number;
  url: string;
  authToken: string;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_LOCAL_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return ALLOWED_LOCAL_ORIGIN.test(origin);
}

function corsHeaders(origin: string | undefined): Record<string, string> {
  if (!origin || !ALLOWED_LOCAL_ORIGIN.test(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Last-Event-ID, X-Console-Key, X-Console-Keys-Map, X-Console-GitHub-Token",
    Vary: "Origin",
  };
}

function hasValidBearerToken(req: IncomingMessage, expectedToken: string): boolean {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return false;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match?.[1]) return false;
  const providedBuf = Buffer.from(match[1].trim(), "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  origin: string | undefined,
) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(origin),
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("请求体过大");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

function extractSecrets(req: IncomingMessage, provider: string): HarnessSecrets {
  const keysByProvider: Record<string, string> = {};
  const singleKey = req.headers["x-console-key"];
  if (typeof singleKey === "string" && singleKey.trim()) {
    keysByProvider[provider] = singleKey.trim();
  }
  const mapHeader = req.headers["x-console-keys-map"];
  if (typeof mapHeader === "string" && mapHeader.trim()) {
    try {
      const decoded = Buffer.from(mapHeader.trim(), "base64").toString("utf8");
      const parsed = JSON.parse(decoded) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim()) {
            keysByProvider[k] = v.trim();
          }
        }
      }
    } catch {
      // Ignore malformed optional map header cleanly; primary single key still applies.
    }
  }
  const ghHeader = req.headers["x-console-github-token"];
  const githubToken = typeof ghHeader === "string" && ghHeader.trim() ? ghHeader.trim() : undefined;
  return { keysByProvider, githubToken };
}

function writeSseEvent(res: ServerResponse, event: HarnessEvent) {
  res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export function defaultDataDir(): string {
  return path.join(os.homedir(), ".yishitang");
}

export async function createHarnessServer(
  options: HarnessServerOptions = {},
): Promise<HarnessServerHandle> {
  const workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
  const dataDir = path.resolve(options.dataDir ?? defaultDataDir());
  const authToken =
    typeof options.authToken === "string" && options.authToken.trim().length > 0
      ? options.authToken.trim()
      : crypto.randomBytes(32).toString("hex");
  const runtime = new HarnessRuntime({
    workspaceRoot,
    dataDir,
    fetchImpl: options.fetchImpl,
    env: options.env,
    githubApiBase: options.githubApiBase,
    allowLocalWebFetch: options.allowLocalWebFetch,
    dockerExecImpl: options.dockerExecImpl,
  });
  const stateStore = new LocalStateStore(dataDir);
  const keyStore = new LocalKeyStore(dataDir);
  const intake = new IntakeManager(dataDir);
  const githubPoller = new GitHubPoller({
    dataDir,
    intake,
    keyStore,
    fetchImpl: options.fetchImpl,
    githubApiBase: options.githubApiBase,
    env: options.env,
    onProcessed: async (result, event) => {
      if ((result.decision === "accept" || result.decision === "followup_direct") && result.route) {
        await runtime.eventLog.append({
          id: `evt-${crypto.randomUUID()}`,
          type: "item.started",
          sessionId: result.route.sessionId,
          turnId: `intake-${result.entry.id}`,
          projectId: event.projectId,
          agentId: "intake-poller",
          taskId: result.route.taskId,
          at: result.entry.at,
          itemKind: "status",
          status: "completed",
          summary:
            result.decision === "accept"
              ? `GitHub 轮询已自动接单：${event.title}`
              : `GitHub 轮询已直通跟进：${event.title}`,
          payload: {
            intakeDecision: result.decision,
            route: result.route,
            authorizationEnvelope: result.authorizationEnvelope,
            event,
          },
        });
      }
    },
  });
  await githubPoller.start();

  const ciHealer = new CiHealer({
    dataDir,
    workspaceRoot,
    keyStore,
    fetchImpl: options.fetchImpl,
    githubApiBase: options.githubApiBase,
    env: options.env,
    onHealTriggered: async (attempt, diagnosticPrompt) => {
      const cfg = await ciHealer.loadConfig();
      const intakeEvent: IntakeEventInput = {
        projectId: cfg.projectId,
        source: "github_pr",
        threadKey: `ci-heal:${attempt.repo}:${attempt.branch}`,
        repo: attempt.repo,
        author: "ci-healer",
        title: `CI 自愈（${attempt.attemptNumber}/${attempt.maxAttempts}）：${attempt.workflowName} @ ${attempt.branch}`,
        body: diagnosticPrompt,
        labels: ["ci-failure", "auto-heal"],
      };
      const routed = await intake.processEvent(intakeEvent);
      await runtime.eventLog.append({
        id: `evt-${crypto.randomUUID()}`,
        type: "item.started",
        sessionId: routed.route?.sessionId ?? `ci-heal-${attempt.repo}`,
        turnId: `ci-heal-${attempt.id}`,
        projectId: cfg.projectId,
        agentId: "ci-healer",
        taskId: routed.route?.taskId,
        at: attempt.at,
        itemKind: "status",
        status: "running",
        summary: `CI 失败已触发第 ${attempt.attemptNumber}/${attempt.maxAttempts} 轮自动诊断：${attempt.repo}@${attempt.branch}`,
        payload: {
          ciHealAttempt: attempt,
          intakeDecision: routed.decision,
          ...(routed.route ? { route: routed.route } : {}),
          ...(routed.authorizationEnvelope ? { authorizationEnvelope: routed.authorizationEnvelope } : {}),
          event: intakeEvent,
        },
      });
    },
    onEscalated: async (attempt) => {
      const cfg = await ciHealer.loadConfig();
      await runtime.eventLog.append({
        id: `evt-${crypto.randomUUID()}`,
        type: "item.started",
        sessionId: `ci-heal-${attempt.repo}`,
        turnId: `ci-heal-${attempt.id}`,
        projectId: cfg.projectId,
        agentId: "ci-healer",
        at: attempt.at,
        itemKind: "status",
        status: "failed",
        summary: `CI 自愈达上限（${attempt.attemptNumber}/${attempt.maxAttempts}），已暂停自动重试并升级人工拍板：${attempt.repo}@${attempt.branch}`,
        payload: { ciHealAttempt: attempt, escalated: true },
      });
    },
  });
  await ciHealer.start();

  const server = http.createServer(async (req, res) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { error: "仅允许本机 127.0.0.1 / localhost 来源访问。" }, undefined);
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(origin));
      res.end();
      return;
    }

    const host = req.headers.host || `127.0.0.1:${options.port ?? DEFAULT_HARNESS_PORT}`;
    const url = new URL(req.url ?? "/", `http://${host}`);
    const pathname = url.pathname;

    try {
      const authorized = hasValidBearerToken(req, authToken);

      if (req.method === "GET" && pathname === "/health") {
        if (!authorized) {
          sendJson(
            res,
            200,
            {
              ok: true,
              service: "yishitang-harness",
              version: HARNESS_VERSION,
              authRequired: true,
              authenticated: false,
            },
            origin,
          );
          return;
        }
        const activeTurns = runtime
          .listTurns()
          .filter((t) => t.status === "running" || t.status === "paused" || t.status === "awaiting_approval")
          .length;
        const externalWatchdog = await readExternalWatchdogStatus(dataDir);
        const health: HarnessHealth = {
          ok: true,
          service: "yishitang-harness",
          version: HARNESS_VERSION,
          authRequired: true,
          authenticated: true,
          workspaceRoot,
          dataDir,
          activeTurns,
          pendingRequests: runtime.listPendingRequests().length,
          externalWatchdog,
        };
        sendJson(res, 200, health, origin);
        return;
      }

      // Hard boundary: every operational/approval/key/turn/SSE route requires the per-instance Bearer token
      // so other local processes on 127.0.0.1 cannot approve pending requests or control the harness.
      if (!authorized) {
        sendJson(res, 401, { error: "未授权：缺少或无效的本机引擎访问令牌。" }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/intake/policy") {
        const policy = await intake.getPolicy();
        sendJson(res, 200, { policy }, origin);
        return;
      }

      if (req.method === "PUT" && pathname === "/intake/policy") {
        const patch = await readJsonBody<Partial<IntakePolicy>>(req);
        const policy = await intake.updatePolicy(patch);
        sendJson(res, 200, { policy }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/intake/log") {
        const entries = await intake.readLog(100);
        sendJson(res, 200, { entries }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/intake/routes") {
        const routes = await intake.listRoutes();
        sendJson(res, 200, { routes }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/intake/events") {
        const event = await readJsonBody<IntakeEventInput>(req);
        if (!event?.projectId || !event?.threadKey || !event?.title?.trim()) {
          sendJson(res, 400, { error: "缺少必要参数（projectId / threadKey / title）。" }, origin);
          return;
        }
        const result = await intake.processEvent(event);
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/intake/poller") {
        const status = await githubPoller.getStatus();
        sendJson(res, 200, { status }, origin);
        return;
      }

      if (req.method === "PUT" && pathname === "/intake/poller") {
        const patch = await readJsonBody<Partial<GitHubPollerConfig>>(req);
        const status = await githubPoller.updateConfig(patch);
        sendJson(res, 200, { status }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/intake/poller/poll-now") {
        const result = await githubPoller.pollNow();
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/workspaces") {
        const workspaces = await listTaskWorkspaces(dataDir);
        sendJson(res, 200, { workspaces }, origin);
        return;
      }

      const workspaceDeleteMatch = /^\/workspaces\/([^/]+)$/.exec(pathname);
      if (req.method === "DELETE" && workspaceDeleteMatch) {
        const taskId = decodeURIComponent(workspaceDeleteMatch[1]);
        const result = await removeTaskWorkspace(dataDir, taskId);
        sendJson(res, 200, { ok: true, ...result }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/watchdog/status") {
        const [status, incidents] = await Promise.all([
          readExternalWatchdogStatus(dataDir),
          readExternalWatchdogIncidents(dataDir, 30),
        ]);
        sendJson(res, 200, { status, incidents }, origin);
        return;
      }

      /* --- Budget Circuit-Breaker & Compaction --- */
      const budgetResetMatch = /^\/budget\/([^/]+)\/reset-daily$/.exec(pathname);
      if (req.method === "POST" && budgetResetMatch) {
        const projectId = decodeURIComponent(budgetResetMatch[1]);
        const snapshot = await runtime.budget.resetDailyUsage(projectId);
        sendJson(res, 200, { snapshot }, origin);
        return;
      }

      const budgetMatch = /^\/budget\/([^/]+)$/.exec(pathname);
      if (budgetMatch) {
        const projectId = decodeURIComponent(budgetMatch[1]);
        if (req.method === "GET") {
          const snapshot = await runtime.budget.getSnapshot(projectId);
          sendJson(res, 200, { snapshot }, origin);
          return;
        }
        if (req.method === "PUT") {
          const patch = await readJsonBody<Partial<BudgetPolicy>>(req);
          const snapshot = await runtime.budget.updatePolicy(projectId, patch);
          sendJson(res, 200, { snapshot }, origin);
          return;
        }
      }

      /* --- Cross-Session Long-Term Memory --- */
      const memoryItemMatch = /^\/memory\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (memoryItemMatch) {
        const projectId = decodeURIComponent(memoryItemMatch[1]);
        const entryId = decodeURIComponent(memoryItemMatch[2]);
        if (req.method === "PUT") {
          const patch = await readJsonBody<Partial<Pick<MemoryEntry, "kind" | "title" | "content" | "tags">>>(req);
          const knownSecrets = Object.values(await keyStore.getAllSecrets());
          const updated = await runtime.memory.update(projectId, entryId, patch, knownSecrets);
          if (!updated) {
            sendJson(res, 404, { error: "未找到该条长期记忆。" }, origin);
            return;
          }
          sendJson(res, 200, { entry: updated }, origin);
          return;
        }
        if (req.method === "DELETE") {
          const removed = await runtime.memory.remove(projectId, entryId);
          sendJson(res, 200, { ok: true, removed }, origin);
          return;
        }
      }

      const memoryProjMatch = /^\/memory\/([^/]+)$/.exec(pathname);
      if (memoryProjMatch) {
        const projectId = decodeURIComponent(memoryProjMatch[1]);
        if (req.method === "GET") {
          const entries = await runtime.memory.list(projectId);
          sendJson(res, 200, { entries }, origin);
          return;
        }
        if (req.method === "POST") {
          const input = await readJsonBody<CreateMemoryInput>(req);
          const knownSecrets = Object.values(await keyStore.getAllSecrets());
          const entry = await runtime.memory.add(projectId, input, knownSecrets);
          sendJson(res, 201, { entry }, origin);
          return;
        }
      }

      /* --- Parallel DAG Runs --- */
      const dagMergeMatch = /^\/dag\/([^/]+)\/merge$/.exec(pathname);
      if (req.method === "POST" && dagMergeMatch) {
        const dagId = decodeURIComponent(dagMergeMatch[1]);
        const run = await runtime.dag.mergeRun(dagId);
        if (!run) {
          sendJson(res, 404, { error: "未找到该并行计划。" }, origin);
          return;
        }
        sendJson(res, 200, { run }, origin);
        return;
      }

      const dagCancelMatch = /^\/dag\/([^/]+)\/cancel$/.exec(pathname);
      if (req.method === "POST" && dagCancelMatch) {
        const dagId = decodeURIComponent(dagCancelMatch[1]);
        const run = runtime.dag.cancelRun(dagId);
        if (!run) {
          sendJson(res, 404, { error: "未找到该并行计划。" }, origin);
          return;
        }
        sendJson(res, 200, { run }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/dag") {
        sendJson(res, 200, { runs: runtime.dag.listRuns() }, origin);
        return;
      }

      const dagProjMatch = /^\/dag\/([^/]+)$/.exec(pathname);
      if (req.method === "GET" && dagProjMatch) {
        const projectId = decodeURIComponent(dagProjMatch[1]);
        sendJson(res, 200, { runs: runtime.dag.listRuns(projectId) }, origin);
        return;
      }

      /* --- CI Auto-Diagnosis & Self-Healing --- */
      if (req.method === "GET" && pathname === "/ci-healer/status") {
        const status = await ciHealer.getStatus();
        sendJson(res, 200, { status }, origin);
        return;
      }

      if (req.method === "PUT" && pathname === "/ci-healer/config") {
        const patch = await readJsonBody<Partial<CiHealerConfig>>(req);
        const status = await ciHealer.updateConfig(patch);
        sendJson(res, 200, { status }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/ci-healer/poll-now") {
        const result = await ciHealer.pollNow();
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/ci-healer/reset-attempts") {
        const body = await readJsonBody<{ branchKey?: string }>(req);
        const status = await ciHealer.resetAttempts(body.branchKey);
        sendJson(res, 200, { status }, origin);
        return;
      }

      /* --- Two-Tier Execution Sandbox --- */
      if (req.method === "GET" && pathname === "/sandbox/status") {
        const refresh = url.searchParams.get("refresh") === "1";
        const status = await runtime.sandbox.getStatus(refresh);
        sendJson(res, 200, { status }, origin);
        return;
      }

      if (req.method === "PUT" && pathname === "/sandbox/config") {
        const patch = await readJsonBody<Partial<SandboxConfig>>(req);
        const status = await runtime.sandbox.updateConfig(patch);
        sendJson(res, 200, { status }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/events") {
        const sessionId = url.searchParams.get("sessionId") || undefined;
        const rawAfter = url.searchParams.get("afterSeq") ?? req.headers["last-event-id"];
        const afterSeq = typeof rawAfter === "string" && rawAfter ? Number(rawAfter) || 0 : 0;

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          ...corsHeaders(origin),
        });
        res.write(": connected\n\n");

        let lastSentSeq = afterSeq;
        if (sessionId) {
          const backlog = await runtime.eventLog.readEvents(sessionId, afterSeq);
          for (const event of backlog) {
            writeSseEvent(res, event);
            if (event.seq > lastSentSeq) lastSentSeq = event.seq;
          }
        }

        const unsubscribe = runtime.eventLog.subscribe((event) => {
          if (sessionId && event.seq <= lastSentSeq) return;
          if (sessionId && event.seq > lastSentSeq) lastSentSeq = event.seq;
          writeSseEvent(res, event);
        }, sessionId);

        const keepalive = setInterval(() => {
          if (!res.writableEnded) res.write(": ping\n\n");
        }, 15_000);

        req.on("close", () => {
          clearInterval(keepalive);
          unsubscribe();
        });
        return;
      }

      const sessionMatch = /^\/sessions\/([^/]+)\/events$/.exec(pathname);
      if (req.method === "GET" && sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0) || 0;
        const events = await runtime.eventLog.readEvents(sessionId, afterSeq);
        sendJson(res, 200, { events }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/storage/state") {
        const [persisted, meta] = await Promise.all([
          stateStore.readState(),
          stateStore.readMeta(),
        ]);
        const payload: HarnessStateResponse = {
          exists: persisted != null,
          state: persisted,
          meta,
          dataDir,
        };
        sendJson(res, 200, payload, origin);
        return;
      }

      if (req.method === "PUT" && pathname === "/storage/state") {
        const body = await readJsonBody<PersistedConsole>(req);
        const knownSecrets = Object.values(await keyStore.getAllSecrets());
        const saved = await stateStore.writeState(body, knownSecrets);
        sendJson(res, 200, { ok: true, ...saved }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/storage/keys") {
        const keys = await keyStore.listTails();
        sendJson(res, 200, { keys }, origin);
        return;
      }

      const keyPutMatch = /^\/storage\/keys\/([^/]+)$/.exec(pathname);
      if (req.method === "PUT" && keyPutMatch) {
        const provider = decodeURIComponent(keyPutMatch[1]);
        const headerSecret =
          typeof req.headers["x-console-key"] === "string" ? req.headers["x-console-key"] : "";
        let secret = headerSecret;
        if (!secret) {
          const body = await readJsonBody<{ secret?: string }>(req);
          secret = typeof body.secret === "string" ? body.secret : "";
        }
        const saved = await keyStore.saveKey(provider, secret);
        sendJson(res, 200, saved, origin);
        return;
      }

      if (req.method === "DELETE" && keyPutMatch) {
        const provider = decodeURIComponent(keyPutMatch[1]);
        await keyStore.deleteKey(provider);
        sendJson(res, 200, { ok: true }, origin);
        return;
      }

      if (req.method === "DELETE" && pathname === "/storage/keys") {
        await keyStore.clearAll();
        sendJson(res, 200, { ok: true }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/storage/import-legacy") {
        const body = await readJsonBody<{ snapshot?: unknown; keys?: Record<string, string> }>(req);
        const headerSecrets = extractSecrets(req, "").keysByProvider;
        const mergedKeys: Record<string, string> = {
          ...(body.keys && typeof body.keys === "object" ? body.keys : {}),
          ...headerSecrets,
        };
        const summary = await importLegacyPayload(stateStore, keyStore, {
          snapshot: body.snapshot,
          keys: mergedKeys,
        });
        sendJson(res, 200, summary, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/providers/check") {
        const body = await readJsonBody<{ provider?: string; modelId?: string }>(req);
        const provider = String(body.provider ?? "").trim();
        const modelId = String(body.modelId ?? "").trim();
        if (!provider || !modelId) {
          sendJson(res, 400, { error: "缺少 provider 或 modelId。" }, origin);
          return;
        }
        const headerKey =
          typeof req.headers["x-console-key"] === "string" ? req.headers["x-console-key"].trim() : "";
        const apiKey = headerKey || (await keyStore.getSecret(provider));
        const checked = await checkModelWithKey(provider, modelId, apiKey, {
          fetchImpl: options.fetchImpl,
          env: options.env,
        });
        sendJson(res, 200, checked, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/requests/pending") {
        sendJson(res, 200, { requests: runtime.listPendingRequests() }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/turns") {
        sendJson(res, 200, { turns: runtime.listTurns() }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/turns") {
        const body = await readJsonBody<StartTurnRequest>(req);
        if (!body?.projectId || !body?.sessionId || !body?.agent?.model || !body?.userText?.trim()) {
          sendJson(res, 400, { error: "缺少必要参数（projectId / sessionId / agent / userText）。" }, origin);
          return;
        }
        const headerSecrets = extractSecrets(req, body.agent.model.provider);
        const storedSecrets = await keyStore.getAllSecrets();
        const mergedSecrets: HarnessSecrets = {
          keysByProvider: { ...storedSecrets, ...headerSecrets.keysByProvider },
          githubToken: headerSecrets.githubToken ?? storedSecrets.github ?? undefined,
        };
        const started = await runtime.startTurn(body, mergedSecrets);
        sendJson(res, 202, started, origin);
        return;
      }

      const pauseMatch = /^\/turns\/([^/]+)\/pause$/.exec(pathname);
      if (req.method === "POST" && pauseMatch) {
        const turnId = decodeURIComponent(pauseMatch[1]);
        const updated = await runtime.pauseTurn(turnId);
        if (!updated) {
          sendJson(res, 404, { error: "未找到该执行轮次。" }, origin);
          return;
        }
        sendJson(res, 200, { turn: updated }, origin);
        return;
      }

      const resumeMatch = /^\/turns\/([^/]+)\/resume$/.exec(pathname);
      if (req.method === "POST" && resumeMatch) {
        const turnId = decodeURIComponent(resumeMatch[1]);
        const updated = await runtime.resumeTurn(turnId);
        if (!updated) {
          sendJson(res, 404, { error: "未找到该执行轮次。" }, origin);
          return;
        }
        sendJson(res, 200, { turn: updated }, origin);
        return;
      }

      const cancelMatch = /^\/turns\/([^/]+)\/cancel$/.exec(pathname);
      if (req.method === "POST" && cancelMatch) {
        const turnId = decodeURIComponent(cancelMatch[1]);
        const updated = await runtime.cancelTurn(turnId);
        if (!updated) {
          sendJson(res, 404, { error: "未找到该执行轮次。" }, origin);
          return;
        }
        sendJson(res, 200, { turn: updated }, origin);
        return;
      }

      const resolveMatch = /^\/requests\/([^/]+)\/resolve$/.exec(pathname);
      if (req.method === "POST" && resolveMatch) {
        const requestId = decodeURIComponent(resolveMatch[1]);
        const body = await readJsonBody<ResolveRequestBody>(req);
        if (
          body.decision !== "approved" &&
          body.decision !== "rejected" &&
          body.decision !== "scope_changed"
        ) {
          sendJson(res, 400, { error: "无效的批阅决定。" }, origin);
          return;
        }
        const resolved = runtime.resolveRequest(requestId, body);
        if (!resolved) {
          sendJson(res, 404, { error: "未找到待批阅请求（可能已处理或已取消）。" }, origin);
          return;
        }
        sendJson(res, 200, { ok: true, requestId }, origin);
        return;
      }

      sendJson(res, 404, { error: "未知路径" }, origin);
    } catch (error) {
      const message = error instanceof Error ? error.message : "服务内部错误";
      sendJson(res, 400, { error: message }, origin);
    }
  });

  const listenPort = options.port ?? DEFAULT_HARNESS_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const boundUrl = `http://127.0.0.1:${boundPort}`;

  return {
    server,
    runtime,
    stateStore,
    keyStore,
    intake,
    githubPoller,
    ciHealer,
    port: boundPort,
    url: boundUrl,
    authToken,
    close: () => {
      githubPoller.stop();
      ciHealer.stop();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
