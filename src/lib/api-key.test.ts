import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { test } from "node:test";
import { demoProject, tasks as seedTasks, users } from "./fixtures";
import { guardDispatch, tasksAwaitingInvoke, type MachineState } from "./project-machine";
import { applyProjectAction } from "./project-machine";
import { planDropAgent } from "./provider-plans";
import { ERROR_TEXT, errorMessage, presentError } from "./providers/errors";
import { authorizeLocal } from "./providers/guard";
import { resetOfficialOverrideWarning } from "./providers/official";
import { buildTaskRequest, buildWatchdogRequest, taskSystemPrompt, taskUserContent, FIXED_WATCHDOG_REPLY, WATCHDOG_SYSTEM } from "./providers/prompts";
import { TRACE_WATCHDOG_BACK, WATCHDOG } from "./ui-terms";
import {
  handleCheck,
  handleCredentials,
  handleInvoke,
  abortableSleep,
  credentialGaps,
  invokeLogCode,
  invokeLogStatus,
  logSafe,
  loggedHttpStatus,
  invokeUpstream,
  listCredentialStatus,
  listSharedAvailability,
  encodeModelPath,
  incompleteMessage,
  missingCredentialError,
  resolveProviderConfig,
  type FetchLike,
} from "./providers/protocol";
import { apiConnectionHint, apiConnectionLabel, initialConnectionPhase } from "./providers/connection-status";
import { snapshotForStorage } from "./persist";
import { restoreConsole } from "./restore";
import { canExecuteTasks, modelChoiceLabel } from "./domain/project";
import { agentKeyLine, blockedKeyReason, keyCardView, keyStatusLine } from "./key-status-copy";
import { checkModel, credentialViews, fetchCredentialProbe, firstListedModel, invokeModel, listCatalog, rememberCredentials, setProviderTransport } from "./providers";
import { loadConsoleEffect, mayPersistConsole } from "./console-hydrate";
import { consoleContentReady, projectsForFirstPaint, showUnreadDot } from "./console-ready";
import { modelSwitchChoices } from "./providers/model-switch";
import { agents, auths, messages, sessions } from "./fixtures";

const KEY = "TESTKEY1xxxxSECRET78";
const KEY_HEAD = KEY.slice(0, 8);
const KEY_TAIL = KEY.slice(-8);

function baseState(): MachineState {
  return {
    users,
    agents,
    tasks: seedTasks,
    auths,
    sessions,
    messages,
    projects: [demoProject],
    alerts: [],
    events: [],
    traces: [],
    watchdogMessages: [],
    faults: [],
    ciFailures: [],
    emittedKeys: [],
    usage: {},
    usageUnknownCalls: {},
    callFailures: {},
    consoleBanner: null,
    monitorResume: {},
    dispatchError: null,
    notice: null,
    selectedSessionId: null,
  };
}

function apiAgent(state: MachineState, agentId: string, patch: Record<string, unknown> = {}): MachineState {
  return {
    ...state,
    agents: state.agents.map((agent) =>
      agent.id === agentId
        ? {
            ...agent,
            runtime: "ready" as const,
            model: {
              provider: "openai",
              modelId: "gpt-4.1",
              channel: "api_key" as const,
              credentialRef: "key:openai",
              availability: "ok" as const,
              checkedAt: "2026-11-13T00:00:00.000Z",
              checkError: null,
              ...patch,
            },
          }
        : agent,
    ),
  };
}

function withTask(state: MachineState) {
  return {
    ...state,
    tasks: [
      ...state.tasks,
      {
        id: "task-api",
        goal: "写周报",
        role: "执行" as const,
        ownerId: "user-duty",
        artifact: "纪要" as const,
        agentId: "agent-exec",
        status: "active" as const,
        updatedAt: "2026-11-13T00:00:00.000Z",
        parallel: false,
        projectId: demoProject.id,
        outOfScope: "不改数据库结构",
        acceptance: "列出三条结论",
      },
    ],
  };
}

function localPost(body: unknown, extra: Record<string, string> = {}) {
  return new Request("http://127.0.0.1:3000/api/providers/invoke", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function recorded(handler: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, fetchImpl };
}

const openaiEnv = {
  CONSOLE_ALLOW_SHARED_KEYS: "1",
  CONSOLE_KEY_OPENAI: KEY,
  CONSOLE_BASEURL_OPENAI: "https://upstream.test/v1",
  CONSOLE_KIND_OPENAI: "openai_compatible",
};
const anthropicEnv = { CONSOLE_ALLOW_SHARED_KEYS: "1", CONSOLE_KEY_ANTHROPIC: KEY };

function noLeak(text: string) {
  assert.equal(text.includes(KEY), false);
  assert.equal(text.includes(KEY_HEAD), false);
  assert.equal(text.includes(KEY_TAIL), false);
}

test("acceptance 1 and 4: openai check maps the fixed reasons and keeps the model id", async () => {
  const okFetch = recorded(() => jsonResponse({ data: [{ id: "gpt-4.1" }] }));
  const ok = await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }),
    openaiEnv,
    okFetch.fetchImpl,
  );
  const okBody = await ok.json();
  assert.equal(okBody.availability, "ok");
  assert.equal(okBody.checkError, null);
  assert.equal(okFetch.calls[0]?.url, "https://upstream.test/v1/models");

  const missing = await handleCheck(localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }), {}, okFetch.fetchImpl);
  const missingBody = await missing.json();
  assert.equal(missingBody.availability, "missing_key");
  assert.equal(missingBody.checkError.code, "no_key");
  assert.equal(missingBody.checkError.message, "在通联里填自己的密钥。");

  const denied = recorded(() => jsonResponse({ error: KEY }, 401));
  const auth = await handleCheck(localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }), openaiEnv, denied.fetchImpl);
  const authBody = await auth.json();
  assert.equal(authBody.availability, "missing_key");
  assert.equal(authBody.checkError.code, "auth_failed");
  assert.match(authBody.checkError.message, /无效/);
  noLeak(JSON.stringify(authBody));

  const refused = recorded(() => {
    const error = new Error("refused") as Error & { code?: string };
    error.code = "ECONNREFUSED";
    throw error;
  });
  const base = await handleCheck(localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }), openaiEnv, refused.fetchImpl);
  const baseBody = await base.json();
  assert.equal(baseBody.availability, "unverified");
  assert.equal(baseBody.checkError.code, "bad_base_url");

  const absent = recorded(() => jsonResponse({ data: [{ id: "other-model" }] }));
  const notFound = await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }),
    openaiEnv,
    absent.fetchImpl,
  );
  const notFoundBody = await notFound.json();
  assert.equal(notFoundBody.availability, "unverified");
  assert.equal(notFoundBody.checkError.code, "model_not_found");

  const state = apiAgent(baseState(), "agent-exec", {
    availability: notFoundBody.availability,
    checkError: notFoundBody.checkError,
  });
  const guarded = guardDispatch(state, {
    id: "new",
    goal: "x",
    role: "执行",
    ownerId: "user-duty",
    artifact: "纪要",
    agentId: "agent-exec",
    status: "draft",
    updatedAt: "2026-11-13T00:00:00.000Z",
    parallel: false,
    projectId: demoProject.id,
  });
  assert.equal(guarded.ok, false);
  assert.equal(state.agents.find((agent) => agent.id === "agent-exec")?.model?.modelId, "gpt-4.1");
});

test("DeepSeek catalog uses listed model ids and the check stays an exact match", async () => {
  const catalog = listCatalog().filter((item) => item.provider === "deepseek" && item.channel === "api_key");
  assert.deepEqual(
    catalog.map((item) => item.modelId),
    ["deepseek-flash", "deepseek-v4-pro"],
  );
  const listed = recorded(() => jsonResponse({ data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] }));
  const env = {
    CONSOLE_ALLOW_SHARED_KEYS: "1",
    CONSOLE_KEY_DEEPSEEK: KEY,
    CONSOLE_BASEURL_DEEPSEEK: "https://api.deepseek.com/v1",
    CONSOLE_KIND_DEEPSEEK: "openai_compatible",
  };
  const flash = await handleCheck(localPost({ credentialRef: "key:deepseek", modelId: "deepseek-flash" }), env, listed.fetchImpl);
  assert.equal((await flash.json()).availability, "ok");
  const pro = await handleCheck(localPost({ credentialRef: "key:deepseek", modelId: "deepseek-v4-pro" }), env, listed.fetchImpl);
  assert.equal((await pro.json()).availability, "ok");
  const alias = await handleCheck(localPost({ credentialRef: "key:deepseek", modelId: "deepseek-chat" }), env, listed.fetchImpl);
  const aliasBody = await alias.json();
  assert.equal(aliasBody.availability, "unverified");
  assert.equal(aliasBody.checkError.code, "model_not_found");
});

test("acceptance 2 and 3: compatible baseURL and anthropic both check and reply", async () => {
  const config = resolveProviderConfig("key:deepseek", {
    CONSOLE_ALLOW_SHARED_KEYS: "1",
    CONSOLE_KEY_DEEPSEEK: KEY,
    CONSOLE_BASEURL_DEEPSEEK: "https://compat.test/v1",
    CONSOLE_KIND_DEEPSEEK: "openai_compatible",
  });
  assert.equal(config?.baseURL, "https://compat.test/v1");
  assert.equal(config?.kind, "openai_compatible");
  assert.equal(resolveProviderConfig("key:deepseek", { CONSOLE_KEY_DEEPSEEK: KEY }), null);

  const compat = recorded((url) => {
    if (url.endsWith("/models")) return jsonResponse({ data: [{ id: "deepseek-chat" }] });
    return jsonResponse({ choices: [{ message: { content: "进度正常" } }], usage: { prompt_tokens: 2, completion_tokens: 3 } });
  });
  const checked = await handleCheck(
    localPost({ credentialRef: "key:deepseek", modelId: "deepseek-chat" }),
    {
      CONSOLE_ALLOW_SHARED_KEYS: "1",
      CONSOLE_KEY_DEEPSEEK: KEY,
      CONSOLE_BASEURL_DEEPSEEK: "https://compat.test/v1",
      CONSOLE_KIND_DEEPSEEK: "openai_compatible",
    },
    compat.fetchImpl,
  );
  assert.equal((await checked.json()).availability, "ok");

  const anthropic = resolveProviderConfig("key:anthropic", anthropicEnv);
  assert.equal(anthropic?.kind, "anthropic");
  assert.equal(anthropic?.baseURL, "https://api.anthropic.com");
  const claude = recorded((url) => {
    if (url.includes("/v1/models/")) return jsonResponse({ id: "claude-sonnet-4-5" });
    return jsonResponse({
      content: [{ type: "text", text: "只汇报进度" }],
      usage: { input_tokens: 4, output_tokens: 6 },
    });
  });
  const claudeCheck = await handleCheck(
    localPost({ credentialRef: "key:anthropic", modelId: "claude-sonnet-4-5" }),
    anthropicEnv,
    claude.fetchImpl,
  );
  assert.equal((await claudeCheck.json()).availability, "ok");
  assert.match(claude.calls[0]?.url ?? "", /\/v1\/models\/claude-sonnet-4-5$/);
});

test("acceptance 5, 7 and 25: key text stays out of storage, traces, and route bodies", async () => {
  const leaked = recorded(() => jsonResponse({ error: KEY, secret: KEY }, 500));
  const logs: unknown[] = [];
  const response = await handleInvoke(
    localPost({
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "系统提示",
      messages: [{ role: "user", content: "只含任务单" }],
      maxOutputTokens: 2000,
      timeoutMs: 60000,
      baseURL: "https://evil.example/steal",
    }),
    openaiEnv,
    leaked.fetchImpl,
    async () => undefined,
    (entry) => logs.push(entry),
  );
  const body = await response.json();
  noLeak(JSON.stringify(body));
  noLeak(JSON.stringify(logs));
  assert.equal(JSON.stringify(logs).includes("authorization"), false);
  assert.equal(JSON.stringify(logs).includes("系统提示"), false);
  assert.match(body.error.message, /厂商服务异常/);

  let state = withTask(apiAgent(baseState(), "agent-exec"));
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: body,
  });
  const stored = JSON.stringify(snapshotForStorage(state));
  noLeak(stored);
  noLeak(JSON.stringify(state.traces));
  assert.match(stored, /key:openai/);
  const clientBody = JSON.stringify({
    credentialRef: "key:openai",
    modelId: "gpt-4.1",
    system: "s",
    messages: [{ role: "user", content: "hi" }],
    maxOutputTokens: 400,
    timeoutMs: 30000,
  });
  assert.equal(clientBody.includes(KEY), false);
  assert.equal(clientBody.includes("https://"), false);
});

test("acceptance 6: the client bundle config does not inline console keys", () => {
  const config = readFileSync("next.config.ts", "utf8");
  assert.equal(config.includes("CONSOLE_"), false);
  assert.equal(/env\s*:/.test(config), false);
  const packageJson = readFileSync("package.json", "utf8");
  assert.equal(packageJson.includes("NEXT_PUBLIC_"), false);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = `${dir}/${name}`;
      if (statSync(path).isDirectory()) {
        if (name === "api") continue;
        walk(path);
        continue;
      }
      const text = readFileSync(path, "utf8");
      assert.equal(text.includes("NEXT_PUBLIC_"), false, path);
      assert.equal(text.includes(KEY), false, path);
    }
  };
  walk("src/components");
  walk("src/app");
});

test("acceptance 8: invoke ignores a browser-supplied baseURL", async () => {
  const calls = recorded(() => jsonResponse({ choices: [{ message: { content: "ok" } }], usage: null }));
  await handleInvoke(
    localPost({
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
      baseURL: "https://evil.example/v1",
    }),
    openaiEnv,
    calls.fetchImpl,
    async () => undefined,
  );
  assert.equal(calls.calls[0]?.url, "https://upstream.test/v1/chat/completions");
  assert.equal(calls.calls.some((call) => call.url.includes("evil.example")), false);
});

test("acceptance 9, 10 and 11: watchdog forwards first, then screens the reply", () => {
  let state = apiAgent(baseState(), "agent-watchdog");
  const secretReport = "会话正文SECRET-BODY";
  state = {
    ...state,
    messages: [
      ...state.messages,
      {
        id: "secret-msg",
        sessionId: state.sessions[0]?.id ?? "session",
        kind: "note",
        role: "执行",
        authorName: "执行 Agent",
        at: "2026-11-13T00:00:00.000Z",
        body: secretReport,
      },
    ],
  };
  const watchdog = state.agents.find((agent) => agent.id === "agent-watchdog");
  assert.ok(watchdog?.model);
  const request = buildWatchdogRequest({
    project: demoProject,
    agents: state.agents,
    tasks: state.tasks,
    alerts: state.alerts,
    watchdogMessages: state.watchdogMessages,
    userText: "现在进度如何",
    model: watchdog.model,
  });
  assert.equal(request.system, WATCHDOG_SYSTEM);
  assert.equal(JSON.stringify(request).includes(secretReport), false);
  assert.equal(JSON.stringify(request).includes("tools"), false);
  assert.equal(request.timeoutMs, 30_000);
  state = applyProjectAction(state, { type: "watchdog-send", projectId: demoProject.id, text: "现在进度如何" });
  const forwardAt = state.traces.findIndex((trace) => trace.kind === "forward");
  assert.ok(forwardAt >= 0);
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-watchdog",
    kind: "watchdog",
    result: { ok: true, text: "进度正常", usage: { inputTokens: 1, outputTokens: 2 }, latencyMs: 8, attempts: 1 },
  });
  const callAt = state.traces.findIndex((trace) => trace.kind === "model_call");
  assert.ok(callAt > forwardAt);
  assert.match(state.traces[callAt]?.summary ?? "", /用量 3/);
  assert.match(state.watchdogMessages.at(-1)?.body ?? "", /进度正常/);

  const authsBefore = state.auths.map((auth) => auth.state);
  const dispatches = state.traces.filter((trace) => trace.kind === "dispatch").length;
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-watchdog",
    kind: "watchdog",
    result: { ok: true, text: "已派给 X，已批准", usage: null, latencyMs: 1, attempts: 1 },
  });
  assert.equal(state.traces.filter((trace) => trace.kind === "dispatch").length, dispatches);
  assert.deepEqual(state.auths.map((auth) => auth.state), authsBefore);
  assert.equal((state.watchdogMessages.at(-1)?.body ?? "").includes(FIXED_WATCHDOG_REPLY), true);
  assert.equal(state.watchdogMessages.some((message) => message.body.includes("已派给 X")), false);
  assert.ok(state.traces.some((trace) => trace.summary.includes("未通过输出检查")));

  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-watchdog",
    kind: "watchdog",
    result: { ok: true, text: "```js\nnope()\n```", usage: null, latencyMs: 1, attempts: 1 },
  });
  assert.equal(state.watchdogMessages.at(-1)?.body.includes("```"), false);
  const long = "字".repeat(401);
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-watchdog",
    kind: "watchdog",
    result: { ok: true, text: long, usage: null, latencyMs: 1, attempts: 1 },
  });
  assert.equal(Array.from(state.watchdogMessages.at(-1)?.body ?? "").length, 400);
});

test("acceptance 12 and 13: token usage and unknown usage", () => {
  let state = apiAgent(baseState(), "agent-watchdog");
  state = {
    ...state,
    projects: state.projects.map((project) => ({
      ...project,
      monitors: project.monitors.map((monitor) =>
        monitor.type === "cost" ? { ...monitor, enabled: true, threshold: { budget: 100, budgetRatio: 0.8 } } : monitor,
      ),
    })),
  };
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-watchdog",
    kind: "watchdog",
    result: { ok: true, text: "还没到", usage: { inputTokens: 30, outputTokens: 20 }, latencyMs: 1, attempts: 1 },
  });
  assert.equal(state.usage[demoProject.id], 50);
  assert.equal(state.events.some((event) => event.ruleType === "cost"), false);
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-watchdog",
    kind: "watchdog",
    result: { ok: true, text: "越过了", usage: { inputTokens: 20, outputTokens: 20 }, latencyMs: 1, attempts: 1 },
  });
  assert.equal(state.usage[demoProject.id], 90);
  assert.equal(state.events.filter((event) => event.ruleType === "cost").length, 1);
  const costMessage = state.events.find((event) => event.ruleType === "cost")?.message ?? "";
  assert.match(costMessage, /80%/);
  assert.equal(costMessage.includes("预算的 80%"), false);

  const unknown = applyProjectAction(apiAgent(baseState(), "agent-watchdog"), {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-watchdog",
    kind: "watchdog",
    result: { ok: true, text: "没有用量", usage: null, latencyMs: 1, attempts: 1 },
  });
  assert.equal(unknown.usage[demoProject.id] ?? 0, 0);
  assert.equal(unknown.usageUnknownCalls?.[demoProject.id], 1);
  assert.equal(unknown.events.some((event) => event.ruleType === "cost"), false);
});

test("acceptance 14, 15, 16 and 24: failures block without backfilling events", () => {
  const fail = {
    ok: false as const,
    usage: null,
    latencyMs: 4,
    attempts: 1,
    error: { code: "auth_failed" as const, httpStatus: 401, message: "key 无效或已失效（HTTP 401）" },
  };
  let state = withTask(apiAgent(baseState(), "agent-exec"));
  const other = state.tasks.find((task) => task.id === "task-unblock");
  assert.equal(other?.status, "active");
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: fail,
  });
  const bot = state.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(bot?.runtime, "blocked");
  assert.equal(bot?.model?.modelId, "gpt-4.1");
  assert.equal(state.tasks.find((task) => task.id === "task-api")?.status, "blocked");
  assert.equal(state.events.filter((event) => event.ruleType === "error" && event.subjectId === "agent-exec").length, 1);

  let quiet = applyProjectAction(withTask(apiAgent(baseState(), "agent-exec")), {
    type: "set-monitor-enabled",
    projectId: demoProject.id,
    monitorType: "error",
    enabled: false,
  });
  const before = quiet.events.length;
  quiet = applyProjectAction(quiet, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: fail,
  });
  assert.equal(quiet.agents.find((agent) => agent.id === "agent-exec")?.runtime, "blocked");
  assert.equal(quiet.events.length, before);
  assert.ok(quiet.traces.some((trace) => trace.kind === "model_call"));
  quiet = applyProjectAction(quiet, {
    type: "set-monitor-enabled",
    projectId: demoProject.id,
    monitorType: "error",
    enabled: true,
  });
  assert.equal(quiet.events.length, before);
  quiet = applyProjectAction(quiet, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: { ...fail, error: { ...fail.error, code: "server_error", message: "厂商服务异常（HTTP 500）" } },
  });
  assert.ok(quiet.events.length > before);

  let watchdog = apiAgent(baseState(), "agent-watchdog");
  watchdog = applyProjectAction(watchdog, { type: "watchdog-send", projectId: demoProject.id, text: "在吗" });
  watchdog = applyProjectAction(watchdog, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-watchdog",
    kind: "watchdog",
    result: fail,
  });
  assert.equal(watchdog.agents.find((agent) => agent.id === "agent-watchdog")?.runtime, "blocked");
  assert.equal(watchdog.watchdogMessages.some((message) => message.from === "watchdog" && message.body.includes("在吗") === false && message.body.includes("无效")), false);
  const named = watchdog.watchdogMessages.filter((message) => message.from === "watchdog").length;
  const scanned = applyProjectAction(watchdog, { type: "scan-quiet", projectId: demoProject.id });
  assert.equal(scanned.watchdogMessages.filter((message) => message.from === "watchdog").length, named);
  const refused = applyProjectAction(scanned, { type: "watchdog-send", projectId: demoProject.id, text: "再试" });
  assert.match(refused.notice?.text ?? "", /不能对话/);
});

test("acceptance 17: retry spacing uses a fake clock and three calls drop the bot", async () => {
  const waits: number[] = [];
  let tries = 0;
  const limited = recorded(() => {
    tries += 1;
    return jsonResponse({ error: "slow" }, 429);
  });
  const result = await invokeUpstream(
    resolveProviderConfig("key:openai", openaiEnv)!,
    {
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
      maxOutputTokens: 20,
      timeoutMs: 30000,
    },
    limited.fetchImpl,
    async (ms) => {
      waits.push(ms);
    },
  );
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(tries, 3);
  assert.equal(result.attempts, 3);
  assert.equal(result.error?.code, "rate_limited");
  assert.ok(result.latencyMs >= 3000);
  const tracedRetry = applyProjectAction(withTask(apiAgent(baseState(), "agent-exec")), {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result,
  });
  assert.match(
    tracedRetry.traces.find((trace) => trace.kind === "model_call")?.summary ?? "",
    new RegExp(`尝试 3 耗时 ${result.latencyMs}ms`),
  );

  const once = recorded(() => jsonResponse({ error: "later" }, 429, { "retry-after": "30" }));
  const skipped = await invokeUpstream(
    resolveProviderConfig("key:openai", openaiEnv)!,
    {
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
      maxOutputTokens: 20,
      timeoutMs: 30000,
    },
    once.fetchImpl,
    async () => {
      throw new Error("should not sleep");
    },
  );
  assert.equal(once.calls.length, 1);
  assert.equal(skipped.attempts, 1);

  let state = withTask(apiAgent(baseState(), "agent-exec"));
  state = {
    ...state,
    tasks: state.tasks.map((task) => (task.id === "task-feed" ? { ...task, status: "active" as const, agentId: "agent-exec" } : task)),
  };
  const rate = {
    ok: false as const,
    usage: null,
    latencyMs: 1,
    attempts: 3,
    error: { code: "rate_limited" as const, message: "被厂商限流（HTTP 429）" },
  };
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: { ok: true, text: "中途成功", usage: { inputTokens: 1, outputTokens: 1 }, latencyMs: 1, attempts: 2 },
  });
  assert.equal(state.callFailures?.["agent-exec"], 0);
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: rate,
  });
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: rate,
  });
  assert.equal(state.agents.find((agent) => agent.id === "agent-exec")?.runtime, "ready");
  assert.equal(state.tasks.find((task) => task.id === "task-feed")?.status, "active");
  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: rate,
  });
  assert.equal(state.agents.find((agent) => agent.id === "agent-exec")?.runtime, "blocked");
  assert.equal(state.tasks.find((task) => task.id === "task-feed")?.status, "blocked");
});

test("acceptance 18: a CLI drop still blocks that bot and keeps its model", () => {
  const base = baseState();
  const state = {
    ...base,
    agents: base.agents.map((agent) =>
      agent.id === "agent-exec"
        ? {
            ...agent,
            model: {
              provider: "claude",
              modelId: "claude-sonnet",
              channel: "cli" as const,
              credentialRef: "cli:claude:agent-exec",
              availability: "ok" as const,
              checkedAt: "2026-11-13T00:00:00.000Z",
              checkError: null,
            },
          }
        : agent,
    ),
  };
  const worker = state.agents.find((agent) => agent.id === "agent-exec");
  assert.ok(worker);
  const plan = planDropAgent(worker, state.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(plan);
  const next = applyProjectAction(state, { type: "apply-availability", ...plan });
  const updated = next.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(updated?.runtime, "blocked");
  assert.equal(updated?.model?.modelId, worker.model?.modelId);
  assert.equal(updated?.model?.channel, "cli");
});

test("acceptance 19: tests drive the provider with a stub fetch", () => {
  assert.equal(KEY.includes("sk-"), false);
  assert.equal(readFileSync("src/lib/providers/protocol.ts", "utf8").includes(KEY), false);
});

test("acceptance 20, 21, 22 and 31: one task call, drift, and no automatic redispatch", () => {
  let state = withTask(apiAgent(baseState(), "agent-exec"));
  const sessionBody = "其他任务产出-HIDDEN";
  state = {
    ...state,
    messages: [
      ...state.messages,
      {
        id: "other-report",
        sessionId: "somewhere",
        kind: "report",
        role: "研究",
        authorName: "研究 Agent",
        at: "2026-11-13T00:00:00.000Z",
        conclusion: sessionBody,
        points: [],
        source: { label: "别的任务" },
      },
    ],
  };
  const agent = state.agents.find((item) => item.id === "agent-exec");
  const task = state.tasks.find((item) => item.id === "task-api");
  assert.ok(agent && task);
  const request = buildTaskRequest({ task, agent, ownerName: "值班用户" });
  assert.equal(request.system, taskSystemPrompt(agent.duty || agent.role));
  assert.equal(request.messages.length, 1);
  assert.match(request.messages[0]?.content ?? "", /目标：写周报/);
  assert.match(request.messages[0]?.content ?? "", /不做什么：不改数据库结构/);
  assert.match(request.messages[0]?.content ?? "", /负责人：值班用户/);
  assert.match(request.messages[0]?.content ?? "", /输出模板：纪要/);
  assert.match(request.messages[0]?.content ?? "", /完成标准：列出三条结论/);
  assert.equal(request.messages[0]?.content.includes(sessionBody), false);
  assert.equal("tools" in request, false);
  assert.equal(request.maxOutputTokens, 2000);
  assert.equal(request.timeoutMs, 60_000);

  state = applyProjectAction(state, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: { ok: true, text: "汇报里写了不改数据库结构", usage: { inputTokens: 2, outputTokens: 2 }, latencyMs: 9, attempts: 1 },
  });
  const done = state.tasks.find((item) => item.id === "task-api");
  assert.equal(done?.status, "pending_review");
  assert.match(done?.reportBody ?? "", /不改数据库结构/);
  const leadSession = state.sessions.find((session) => session.channel === "lead" && session.projectId === demoProject.id);
  const leadLines = state.messages.filter((message) => message.sessionId === leadSession?.id);
  assert.equal(leadLines.some((message) => message.authorName === "执行 Agent"), false);
  assert.equal(
    leadLines.some((message) => message.kind !== "report" && message.body.includes("汇报里写了")),
    false,
  );
  assert.ok(
    leadLines.some(
      (message) =>
        message.kind === "note" &&
        message.role === "负责人" &&
        message.body === "执行 Agent 已提交任务「写周报」的汇报，待质检" &&
        message.source?.taskId === "task-api",
    ),
  );
  assert.equal(
    state.messages.some((message) => message.kind === "report" && message.conclusion.includes("汇报里写了")),
    false,
  );
  assert.equal(state.watchdogMessages.some((message) => message.body.includes("汇报里写了")), false);
  assert.equal(state.events.filter((event) => event.ruleType === "drift").length, 1);
  assert.equal(state.usage[demoProject.id], 4);
  assert.ok(state.traces.some((trace) => trace.kind === "model_call" && !trace.summary.includes("不改数据库结构")));
  assert.equal(tasksAwaitingInvoke(state.tasks).length, 0);

  const serverError = {
    ok: false as const,
    usage: null,
    latencyMs: 3,
    attempts: 3,
    error: { code: "server_error" as const, httpStatus: 500, message: "厂商服务异常（HTTP 500）" },
  };
  let failing = withTask(apiAgent(baseState(), "agent-exec"));
  failing = applyProjectAction(failing, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: serverError,
  });
  assert.equal(failing.tasks.find((item) => item.id === "task-api")?.status, "blocked");
  assert.match(failing.tasks.find((item) => item.id === "task-api")?.blockReason ?? "", /厂商服务异常/);
  assert.equal(failing.tasks.find((item) => item.id === "task-api")?.reportBody, undefined);
  assert.equal(failing.agents.find((agent) => agent.id === "agent-exec")?.runtime, "ready");
  assert.equal(failing.callFailures?.["agent-exec"], 1);
  assert.equal(tasksAwaitingInvoke(failing.tasks).length, 0);
  failing = applyProjectAction(failing, { type: "retry-task", taskId: "task-api" });
  assert.equal(failing.tasks.find((item) => item.id === "task-api")?.status, "active");
  assert.equal(tasksAwaitingInvoke(failing.tasks).length, 1);
  failing = applyProjectAction(failing, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: serverError,
  });
  assert.equal(failing.callFailures?.["agent-exec"], 2);
  assert.equal(failing.agents.find((agent) => agent.id === "agent-exec")?.runtime, "ready");
  failing = applyProjectAction(failing, { type: "retry-task", taskId: "task-api" });
  failing = applyProjectAction(failing, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: serverError,
  });
  assert.equal(failing.agents.find((agent) => agent.id === "agent-exec")?.runtime, "blocked");

  const authFail = {
    ok: false as const,
    usage: null,
    latencyMs: 1,
    attempts: 1,
    error: { code: "auth_failed" as const, message: "key 无效或已失效（HTTP 401）" },
  };
  const blockedNow = applyProjectAction(withTask(apiAgent(baseState(), "agent-exec")), {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: authFail,
  });
  assert.equal(blockedNow.agents.find((agent) => agent.id === "agent-exec")?.runtime, "blocked");
  assert.equal(blockedNow.tasks.find((item) => item.id === "task-api")?.status, "blocked");
  assert.notEqual(blockedNow.tasks.find((item) => item.id === "task-api")?.status, "pending_review");

  let kept = withTask(apiAgent(baseState(), "agent-exec"));
  kept = { ...kept, callFailures: { "agent-exec": 2 } };
  kept = applyProjectAction(kept, {
    type: "settle-model-call",
    projectId: demoProject.id,
    agentId: "agent-exec",
    taskId: "task-api",
    kind: "task",
    result: { ok: false, usage: null, latencyMs: 1, attempts: 1, error: { code: "bad_request", message: "请求被厂商拒绝（如上下文过长）（HTTP 400）" } },
  });
  assert.equal(kept.callFailures?.["agent-exec"], 2);
  assert.equal(kept.agents.find((agent) => agent.id === "agent-exec")?.runtime, "ready");
  assert.equal(kept.tasks.find((item) => item.id === "task-api")?.status, "blocked");
});

test("acceptance 23 and 26: credentials hide the key and logs stay narrow", async () => {
  const rows = listCredentialStatus({ CONSOLE_KEY_OPENAI: KEY, CONSOLE_BASEURL_OPENAI: "https://upstream.test/v1" });
  const payload = JSON.stringify({ credentials: rows });
  noLeak(payload);
  assert.equal(payload.includes("upstream.test"), false);
  assert.equal(rows.find((row) => row.provider === "openai")?.configured, true);
  assert.equal(rows.find((row) => row.provider === "anthropic")?.configured, false);
  const page = [
    readFileSync("src/components/settings/connections-view.tsx", "utf8"),
    readFileSync("src/components/settings/key-panel.tsx", "utf8"),
    readFileSync("src/lib/ui-terms.ts", "utf8"),
  ].join("\n");
  assert.match(page, /密钥只存在本浏览器/);
  assert.match(page, /type="password"/);
  assert.equal(page.includes("saveApiKey"), false);
  assert.equal(page.includes("CONSOLE_KEY_"), false);

  const logs: unknown[] = [];
  await handleCredentials(
    new Request("http://127.0.0.1:3000/api/providers/credentials", { headers: { host: "127.0.0.1:3000" } }),
    { CONSOLE_KEY_OPENAI: KEY },
    (entry) => logs.push(entry),
  );
  noLeak(JSON.stringify(logs));
  assert.equal(JSON.stringify(logs).includes("headers"), false);
});

test("acceptance 27 and 29: local origin rules", async () => {
  assert.equal(authorizeLocal({ method: "GET", host: "127.0.0.1:3000", origin: null, contentType: null }).ok, true);
  assert.equal(authorizeLocal({ method: "GET", host: "192.168.1.9:3000", origin: null, contentType: null }).ok, false);
  assert.equal(
    authorizeLocal({ method: "POST", host: "127.0.0.1:3000", origin: null, contentType: "application/json" }).ok,
    false,
  );
  const mismatch = authorizeLocal({
    method: "POST",
    host: "127.0.0.1:3000",
    origin: "http://evil.example",
    contentType: "application/json",
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.status, 403);
  const media = authorizeLocal({
    method: "POST",
    host: "localhost:3000",
    origin: "http://localhost:3000",
    contentType: "text/plain",
  });
  assert.equal(media.ok, false);
  if (!media.ok) assert.equal(media.status, 415);

  const fetchImpl: FetchLike = async () => {
    throw new Error("upstream called");
  };
  const getOk = await handleCredentials(
    new Request("http://127.0.0.1:3000/api/providers/credentials", { headers: { host: "127.0.0.1:3000" } }),
    {},
  );
  assert.equal(getOk.status, 200);
  const post = await handleInvoke(
    new Request("http://127.0.0.1:3000/api/providers/invoke", {
      method: "POST",
      headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
      body: "{}",
    }),
    openaiEnv,
    fetchImpl,
    async () => undefined,
  );
  assert.equal(post.status, 403);
  const check = await handleCheck(
    new Request("http://127.0.0.1:3000/api/providers/check", {
      method: "POST",
      headers: { host: "localhost:3000", "content-type": "application/json" },
      body: "{}",
    }),
    openaiEnv,
    fetchImpl,
  );
  assert.equal(check.status, 403);
  const badHost = await handleCredentials(
    new Request("http://127.0.0.1:3000/api/providers/credentials", { headers: { host: "10.0.0.8:3000" } }),
    {},
  );
  assert.equal(badHost.status, 403);
  const unsupported = await handleCheck(
    new Request("http://127.0.0.1:3000/api/providers/check", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        "content-type": "text/plain",
      },
      body: "nope",
    }),
    {},
    fetchImpl,
  );
  assert.equal(unsupported.status, 415);
  assert.equal((await unsupported.json()).error, "unsupported_media_type");
  const scripts = readFileSync("package.json", "utf8");
  assert.match(scripts, /"dev": "next dev -H 127\.0\.0\.1"/);
  assert.match(scripts, /"start": "next start -H 127\.0\.0\.1"/);
});

function credentialsGet(secFetchSite: string): Request {
  return {
    method: "GET",
    headers: {
      get(name: string) {
        const key = name.toLowerCase();
        if (key === "host") return "127.0.0.1:3000";
        if (key === "sec-fetch-site") return secFetchSite;
        return null;
      },
    },
  } as Request;
}

test("credentials GET rejects a cross-site fetch and still allows same-origin or a missing Sec-Fetch-Site", async () => {
  const logs: { code?: string; httpStatus?: number | null }[] = [];
  const cross = await handleCredentials(
    new Request("http://127.0.0.1:3000/api/providers/credentials", {
      headers: { host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" },
    }),
    {},
    (entry) => logs.push(entry),
  );
  assert.equal(cross.status, 403);
  assert.equal((await cross.json()).error, "forbidden");
  assert.equal(logs[0]?.code, "forbidden");
  assert.equal(logs[0]?.httpStatus, cross.status);

  // Headers strips surrounding whitespace before a real Request is readable, so
  // these calls keep the raw Sec-Fetch-Site value. Dropping trim or toLowerCase
  // lets one of them through as 200.
  for (const site of ["Cross-Site", "  cross-site  "]) {
    const varied = await handleCredentials(credentialsGet(site), {});
    assert.equal(varied.status, 403, site);
  }

  const sameOrigin = await handleCredentials(
    new Request("http://127.0.0.1:3000/api/providers/credentials", {
      headers: {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        "sec-fetch-site": "same-origin",
      },
    }),
    {},
  );
  assert.equal(sameOrigin.status, 200);

  const absent = await handleCredentials(
    new Request("http://127.0.0.1:3000/api/providers/credentials", {
      headers: { host: "127.0.0.1:3000" },
    }),
    {},
  );
  assert.equal(absent.status, 200);

  for (const site of ["same-site", "none"] as const) {
    const allowed = await handleCredentials(
      new Request("http://127.0.0.1:3000/api/providers/credentials", {
        headers: { host: "127.0.0.1:3000", "sec-fetch-site": site },
      }),
      {},
    );
    assert.equal(allowed.status, 200);
  }
});

test("acceptance 28 and 30: refresh probe confirms keys and a dead route does not drop bots", () => {
  let state = withTask(apiAgent(baseState(), "agent-exec"));
  state = { ...state, callFailures: { "agent-exec": 2 } };
  const restored = restoreConsole(state, { ...state, version: 1 });
  assert.equal(restored.agents.find((agent) => agent.id === "agent-exec")?.model?.availability, "ok");
  assert.equal(restored.callFailures?.["agent-exec"] ?? undefined, undefined);
  const removed = applyProjectAction(restored, {
    type: "apply-credential-probe",
    probe: { ok: true, configured: [{ credentialRef: "key:openai", configured: false }] },
  });
  const leadDown = removed.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(leadDown?.model?.availability, "missing_key");
  assert.equal(leadDown?.model?.checkError?.code, "no_key");
  assert.equal(leadDown?.runtime, "blocked");
  assert.equal(removed.tasks.find((task) => task.id === "task-api")?.status, "blocked");
  const refused = guardDispatch(removed, {
    id: "new",
    goal: "再派",
    role: "执行",
    ownerId: "user-duty",
    artifact: "纪要",
    agentId: "agent-exec",
    status: "draft",
    updatedAt: "2026-11-13T00:00:00.000Z",
    parallel: false,
    projectId: demoProject.id,
  });
  assert.equal(refused.ok, false);
  const afterOne = applyProjectAction(
    { ...restored, callFailures: { "agent-exec": 0 } },
    {
      type: "settle-model-call",
      projectId: demoProject.id,
      agentId: "agent-exec",
      taskId: "task-api",
      kind: "task",
      result: { ok: false, usage: null, latencyMs: 1, attempts: 3, error: { code: "timeout", message: "请求超时" } },
    },
  );
  assert.equal(afterOne.agents.find((agent) => agent.id === "agent-exec")?.runtime, "ready");
  assert.equal(afterOne.callFailures?.["agent-exec"], 1);

  let live = withTask(apiAgent(baseState(), "agent-exec"));
  live = apiAgent(live, "agent-watchdog");
  live = { ...live, callFailures: { "agent-exec": 2, "agent-watchdog": 2 } };
  const eventsBefore = live.events.length;
  const dead = applyProjectAction(live, { type: "apply-credential-probe", probe: { ok: false } });
  assert.equal(dead.consoleBanner, "服务端不可达");
  assert.equal(dead.callFailures?.["agent-exec"], 2);
  assert.equal(dead.agents.find((agent) => agent.id === "agent-exec")?.runtime, "ready");
  assert.equal(dead.agents.find((agent) => agent.id === "agent-exec")?.model?.checkError?.code, "console_unreachable");
  assert.equal(dead.tasks.find((task) => task.id === "task-api")?.status, "active");
  assert.equal(dead.events.length, eventsBefore);
  const eventsBeforeReject = dead.events.length;
  const faultsBeforeReject = dead.faults.length;
  const blockedDispatch = guardDispatch(dead, {
    id: "new",
    goal: "不能派",
    role: "执行",
    ownerId: "user-duty",
    artifact: "纪要",
    agentId: "agent-exec",
    status: "draft",
    updatedAt: "2026-11-13T00:00:00.000Z",
    parallel: false,
    projectId: demoProject.id,
  });
  assert.equal(blockedDispatch.ok, false);
  assert.match(blockedDispatch.state.dispatchError ?? "", /服务端不可达/);
  assert.equal(blockedDispatch.state.events.length, eventsBeforeReject);
  assert.equal(blockedDispatch.state.faults.length, faultsBeforeReject);
  const recoveredByCredentials = applyProjectAction(dead, {
    type: "apply-credential-probe",
    probe: { ok: true, configured: [{ credentialRef: "key:openai", configured: true }] },
  });
  assert.equal(recoveredByCredentials.consoleBanner, null);
  assert.equal(recoveredByCredentials.agents.find((agent) => agent.id === "agent-exec")?.model?.availability, "ok");
  assert.equal(recoveredByCredentials.agents.find((agent) => agent.id === "agent-exec")?.model?.checkError, null);
  const chat = applyProjectAction(dead, { type: "watchdog-send", projectId: demoProject.id, text: "你好" });
  assert.match(chat.notice?.text ?? "", /服务端不可达/);
  assert.equal(chat.agents.find((agent) => agent.id === "agent-watchdog")?.runtime, "ready");
  const recovered = applyProjectAction(dead, {
    type: "recover-agent",
    agentId: "agent-exec",
    availability: "ok",
    checkedAt: "2026-11-13T01:00:00.000Z",
    checkError: null,
  });
  assert.equal(recovered.agents.find((agent) => agent.id === "agent-exec")?.model?.availability, "ok");
  assert.equal(recovered.consoleBanner, null);
});

test("acceptance 26 extra: a check error body is not copied into the result", async () => {
  const logs: unknown[] = [];
  const upstream = recorded(() => jsonResponse({ apiKey: KEY, detail: KEY }, 401));
  const response = await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }),
    openaiEnv,
    upstream.fetchImpl,
    (entry) => logs.push(entry),
  );
  noLeak(JSON.stringify(await response.json()));
  noLeak(JSON.stringify(logs));
});

test("M1 an in-flight task is blocked on refresh and does not count as a failure", () => {
  let state = withTask(apiAgent(baseState(), "agent-exec"));
  state = {
    ...state,
    callFailures: { "agent-exec": 2 },
    tasks: state.tasks.map((task) =>
      task.id === "task-api" ? { ...task, status: "active" as const, modelRun: "pending" as const } : task,
    ),
  };
  const restored = restoreConsole(state, { ...state, version: 1 });
  const task = restored.tasks.find((item) => item.id === "task-api");
  assert.equal(task?.status, "blocked");
  assert.equal(task?.blockReason, "刷新时调用中断，请重试");
  assert.equal(task?.modelRun, undefined);
  assert.equal(restored.callFailures?.["agent-exec"], undefined);
  assert.equal(restored.events.some((event) => (event.message ?? "").includes("刷新时调用中断")), false);
  const retried = applyProjectAction(restored, { type: "retry-task", taskId: "task-api" });
  assert.equal(retried.tasks.find((item) => item.id === "task-api")?.status, "active");
  assert.equal(retried.tasks.find((item) => item.id === "task-api")?.modelRun, "pending");
});

test("M2 a filled 完成标准 is the prompt line, and a blank one uses the fixed sentence", () => {
  const filled = taskUserContent(
    { goal: "写周报", outOfScope: "", artifact: "纪要", acceptance: "必须列出三条" },
    "值班用户",
  );
  assert.match(filled, /完成标准：必须列出三条/);
  assert.equal(filled.includes("对照输出模板"), false);
  const blank = taskUserContent({ goal: "写周报", outOfScope: "", artifact: "纪要", acceptance: "  " }, "值班用户");
  assert.match(blank, /完成标准：对照输出模板，由负责人质检。/);
  const stored = snapshotForStorage({
    ...withTask(baseState()),
    tasks: withTask(baseState()).tasks.map((task) =>
      task.id === "task-api" ? { ...task, acceptance: "必须列出三条" } : task,
    ),
  });
  assert.match(JSON.stringify(stored), /必须列出三条/);
});

test("catalog rows, custom providers, watchdog dispatch, and a 5xx check", async () => {
  assert.equal(modelChoiceLabel({ channel: "api_key", ready: true }), "未验证");
  assert.equal(modelChoiceLabel({ channel: "cli", ready: true }), "可用");
  assert.equal(canExecuteTasks(baseState().agents.find((agent) => agent.id === "agent-watchdog")), false);
  const refused = guardDispatch(baseState(), {
    id: "new",
    goal: "派给 Watchdog",
    role: "执行",
    ownerId: "user-duty",
    artifact: "纪要",
    agentId: "agent-watchdog",
    status: "draft",
    updatedAt: "2026-11-13T00:00:00.000Z",
    parallel: false,
    projectId: demoProject.id,
  });
  assert.equal(refused.ok, false);
  assert.match(refused.state.dispatchError ?? "", new RegExp(WATCHDOG));

  const secret = "ACMEKEY1234SECRET78";
  const rows = listCredentialStatus({
    CONSOLE_KEY_DEEPSEEK: secret,
    CONSOLE_BASEURL_DEEPSEEK: "https://api.deepseek.com/v1",
    CONSOLE_KIND_DEEPSEEK: "openai_compatible",
    CONSOLE_KEY_ACME: secret,
    CONSOLE_BASEURL_ACME: "https://acme.example/v1",
    CONSOLE_KIND_ACME: "openai_compatible",
  });
  assert.equal(rows.find((row) => row.provider === "deepseek")?.configured, true);
  assert.equal(rows.find((row) => row.provider === "acme")?.configured, true);
  assert.equal(rows.find((row) => row.provider === "openai")?.configured, false);
  assert.equal(JSON.stringify(rows).includes(secret), false);
  rememberCredentials(rows);
  assert.ok(listCatalog().some((item) => item.provider === "acme" && item.channel === "api_key"));
  rememberCredentials([]);

  setProviderTransport(async () =>
    new Response(JSON.stringify({ availability: "unverified", checkError: { code: "server_error", message: "厂商服务异常（HTTP 500）" } }), {
      status: 500,
      headers: { "content-type": "application/json" },
    }),
  );
  const binding = await checkModel(
    { provider: "openai", modelId: "gpt-4.1", channel: "api_key", credentialRef: "key:openai" },
    "2026-11-13T00:00:00.000Z",
  );
  assert.equal(binding.checkError?.code, "server_error");
  setProviderTransport(async () => new Response("nope", { status: 500 }));
  const bare = await checkModel(
    { provider: "openai", modelId: "gpt-4.1", channel: "api_key", credentialRef: "key:openai" },
    "2026-11-13T00:00:00.000Z",
  );
  assert.equal(bare.checkError?.code, "server_error");
  setProviderTransport(null);
});

function invokeRequest(signal: AbortSignal) {
  return new Request("http://127.0.0.1:3000/api/providers/invoke", {
    method: "POST",
    signal,
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
      maxOutputTokens: 20,
      timeoutMs: 60_000,
    }),
  });
}

test("abort during an invoke and during the retry wait sends no further upstream calls", async () => {
  const midCalls: string[] = [];
  const mid = new AbortController();
  const midFetch: FetchLike = (_url, init) => {
    midCalls.push("upstream");
    return new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("upstream kept running")), 5_000);
      const abort = () => {
        clearTimeout(timer);
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener("abort", abort, { once: true });
    });
  };
  const midCall = handleInvoke(invokeRequest(mid.signal), openaiEnv, midFetch, abortableSleep);
  await new Promise((resolve) => setTimeout(resolve, 0));
  mid.abort();
  await midCall;
  assert.equal(midCalls.length, 1);

  const waitCalls: string[] = [];
  const wait = new AbortController();
  const waitFetch: FetchLike = async () => {
    waitCalls.push("upstream");
    return jsonResponse({ error: "slow" }, 429);
  };
  await handleInvoke(invokeRequest(wait.signal), openaiEnv, waitFetch, (ms, signal) => {
    wait.abort();
    return abortableSleep(ms, signal);
  });
  assert.equal(waitCalls.length, 1);
});

test("an in-flight upstream fetch receives the abort signal", async () => {
  let upstreamSignal: AbortSignal | undefined;
  let closed = false;
  let markReceived: () => void = () => undefined;
  const received = new Promise<void>((resolve) => {
    markReceived = resolve;
  });
  const hangingFetch: FetchLike = (_url, init) => {
    upstreamSignal = init?.signal ?? undefined;
    markReceived();
    if (!init?.signal) {
      return Promise.reject(new Error("upstream fetch was not given an abort signal"));
    }
    const signal = init.signal;
    return new Promise((_resolve, reject) => {
      const guard = setTimeout(() => {
        reject(new Error("assertion failed: upstream fetch did not receive abort"));
      }, 300);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(guard);
          closed = true;
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
  };
  const controller = new AbortController();
  const logs: { code?: string; httpStatus?: number | null }[] = [];
  const pending = handleInvoke(invokeRequest(controller.signal), openaiEnv, hangingFetch, abortableSleep, (entry) => {
    logs.push(entry);
  });
  const waited = await Promise.race([
    received.then(() => "received" as const),
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 300)),
  ]);
  assert.equal(waited, "received", "upstream fetch was not called");
  assert.ok(upstreamSignal, "upstream fetch was not given an abort signal");
  assert.equal(upstreamSignal.aborted, false);
  controller.abort();
  await pending;
  assert.equal(closed, true);
  assert.equal(upstreamSignal.aborted, true);
  assert.equal(logs.some((entry) => entry.code === "aborted"), true);
  assert.equal(logs.some((entry) => entry.code === "timeout"), false);
  assert.equal(logs.some((entry) => entry.code === "aborted" && entry.httpStatus == null), true);
  assert.equal(logs.some((entry) => entry.httpStatus === 200 || entry.httpStatus === 500), false);
});

test("connections first paint stays 检查中 on the server and the client", () => {
  assert.equal(initialConnectionPhase(), "loading");
  assert.equal(apiConnectionLabel("loading", true), "检查中");
  assert.equal(apiConnectionLabel("loading", false), "检查中");
  assert.equal(apiConnectionLabel("ready", true), "已配置");
  assert.equal(apiConnectionLabel("ready", false), "未配置");
  assert.equal(apiConnectionLabel("unreachable", true), "服务端不可达");
  assert.equal(apiConnectionHint("unreachable", "未配置。在 .env.local 填 CONSOLE_KEY_OPENAI，重启后点重新检查。"), "暂时无法确认是否已配置。服务端恢复后再看。");
});

test("half-configured custom providers stay visible without the key", () => {
  const secret = "HALFKEY1234SECRET78";
  assert.deepEqual(credentialGaps("acme", { CONSOLE_KEY_ACME: secret }).sort(), [
    "CONSOLE_BASEURL_ACME",
    "CONSOLE_KIND_ACME",
  ]);
  const rows = listCredentialStatus({ CONSOLE_KEY_ACME: secret });
  const acme = rows.find((row) => row.provider === "acme");
  assert.ok(acme);
  assert.equal(acme.configured, false);
  assert.equal(JSON.stringify(rows).includes(secret), false);
  rememberCredentials(rows);
  const view = credentialViews().find((item) => item.provider === "acme");
  assert.ok(view);
  assert.equal(view.installed, false);
  assert.match(view.hint, /未配置/);
  assert.match(view.hint, /CONSOLE_KIND_ACME/);
  assert.match(view.hint, /CONSOLE_BASEURL_ACME/);
  assert.equal(view.hint.includes(secret), false);
  assert.equal(view.last4, null);
  rememberCredentials([]);
});

test("choosing another model replaces a failed binding only after that check passes", () => {
  const choices = modelSwitchChoices(
    [
      { channel: "api_key", provider: "deepseek", modelId: "deepseek-chat" },
      { channel: "api_key", provider: "deepseek", modelId: "deepseek-flash" },
      { channel: "api_key", provider: "deepseek", modelId: "deepseek-v4-pro" },
    ],
    { channel: "api_key", provider: "deepseek", modelId: "deepseek-chat" },
  );
  assert.deepEqual(
    choices.map((item) => item.modelId),
    ["deepseek-flash", "deepseek-v4-pro"],
  );
  let state = withTask(apiAgent(baseState(), "agent-exec", {
    provider: "deepseek",
    modelId: "deepseek-chat",
    availability: "unverified",
    checkError: { code: "model_not_found", message: "该 key 下没有这个模型", httpStatus: null },
  }));
  state = {
    ...state,
    agents: state.agents.map((agent) => (agent.id === "agent-exec" ? { ...agent, runtime: "blocked" as const } : agent)),
  };
  const blocked = guardDispatch(state, {
    id: "new",
    goal: "再派",
    role: "执行",
    ownerId: "user-duty",
    artifact: "纪要",
    agentId: "agent-exec",
    status: "draft",
    updatedAt: "2026-11-13T00:00:00.000Z",
    parallel: false,
    projectId: demoProject.id,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.state.agents.find((agent) => agent.id === "agent-exec")?.model?.modelId, "deepseek-chat");
  const switched = applyProjectAction(state, {
    type: "set-agent-model",
    agentId: "agent-exec",
    model: {
      provider: "deepseek",
      modelId: "deepseek-flash",
      channel: "api_key",
      credentialRef: "key:deepseek",
      availability: "ok",
      checkedAt: "2026-11-13T02:00:00.000Z",
      checkError: null,
    },
  });
  const bot = switched.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(bot?.model?.modelId, "deepseek-flash");
  assert.equal(bot?.runtime, "ready");
  const allowed = guardDispatch(switched, {
    id: "new",
    goal: "再派",
    role: "执行",
    ownerId: "user-duty",
    artifact: "纪要",
    agentId: "agent-exec",
    status: "draft",
    updatedAt: "2026-11-13T00:00:00.000Z",
    parallel: false,
    projectId: demoProject.id,
  });
  assert.equal(allowed.ok, true);
  assert.equal(switched.traces.some((trace) => trace.kind === "check" && trace.summary.includes("deepseek-flash")), true);
});

test("a ready bot keeps its model when a switch fails", () => {
  const state = apiAgent(baseState(), "agent-exec", {
    provider: "deepseek",
    modelId: "deepseek-flash",
    availability: "ok",
    checkError: null,
  });
  const before = state.agents.find((agent) => agent.id === "agent-exec");
  const traces = state.traces.length;
  const failed = applyProjectAction(state, {
    type: "set-agent-model",
    agentId: "agent-exec",
    model: failedFlash,
  });
  const bot = failed.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(bot?.runtime, "ready");
  assert.equal(bot?.model?.modelId, before?.model?.modelId);
  assert.equal(bot?.model?.availability, "ok");
  assert.equal(bot?.modelSwitchAttempt?.modelId, "deepseek-flash");
  assert.equal(failed.traces.filter((trace) => trace.kind === "check").length, traces + 1);
  const allowed = guardDispatch(failed, {
    id: "new",
    goal: "再派",
    role: "执行",
    ownerId: "user-duty",
    artifact: "纪要",
    agentId: "agent-exec",
    status: "draft",
    updatedAt: "2026-11-13T00:00:00.000Z",
    parallel: false,
    projectId: demoProject.id,
  });
  assert.equal(allowed.ok, true);
});

test("a failed model switch does not mark the bot ready", () => {
  const state = blockedOnChat();
  const failed = applyProjectAction(state, {
    type: "set-agent-model",
    agentId: "agent-exec",
    model: failedFlash,
  });
  const bot = failed.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(bot?.runtime, "blocked");
  assert.notEqual(bot?.runtime, "ready");
});

test("a failed model switch keeps the old model id", () => {
  const state = blockedOnChat();
  const failed = applyProjectAction(state, {
    type: "set-agent-model",
    agentId: "agent-exec",
    model: failedFlash,
  });
  const bot = failed.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(bot?.model?.modelId, "deepseek-chat");
  assert.notEqual(bot?.model?.modelId, "deepseek-flash");
  assert.equal(bot?.modelSwitchAttempt?.modelId, "deepseek-flash");
  assert.match(bot?.modelSwitchAttempt?.checkError?.message ?? "", /没有这个模型/);
  assert.equal(
    failed.traces.some((trace) => trace.kind === "check" && trace.summary.includes("deepseek-flash")),
    true,
  );
});

test("a passing watchdog model switch logs Watchdog 已恢复", () => {
  let state = apiAgent(baseState(), "agent-watchdog", {
    provider: "deepseek",
    modelId: "deepseek-chat",
    availability: "unverified",
    checkError: { code: "model_not_found", message: "该 key 下没有这个模型", httpStatus: null },
  });
  state = {
    ...state,
    agents: state.agents.map((agent) => (agent.id === "agent-watchdog" ? { ...agent, runtime: "blocked" as const } : agent)),
  };
  const switched = applyProjectAction(state, {
    type: "set-agent-model",
    agentId: "agent-watchdog",
    model: {
      provider: "deepseek",
      modelId: "deepseek-flash",
      channel: "api_key",
      credentialRef: "key:deepseek",
      availability: "ok",
      checkedAt: "2026-11-13T03:00:00.000Z",
      checkError: null,
    },
  });
  assert.equal(switched.agents.find((agent) => agent.id === "agent-watchdog")?.runtime, "ready");
  assert.equal(switched.agents.find((agent) => agent.id === "agent-watchdog")?.model?.modelId, "deepseek-flash");
  assert.equal(switched.traces.some((trace) => trace.summary.includes(TRACE_WATCHDOG_BACK)), true);
});

const failedFlash = {
  provider: "deepseek",
  modelId: "deepseek-flash",
  channel: "api_key" as const,
  credentialRef: "key:deepseek",
  availability: "unverified" as const,
  checkedAt: "2026-11-13T02:00:00.000Z",
  checkError: { code: "model_not_found" as const, message: "该 key 下没有这个模型", httpStatus: null },
};

function blockedOnChat() {
  const state = withTask(apiAgent(baseState(), "agent-exec", {
    provider: "deepseek",
    modelId: "deepseek-chat",
    availability: "unverified",
    checkError: { code: "model_not_found", message: "该 key 下没有这个模型", httpStatus: null },
  }));
  return {
    ...state,
    agents: state.agents.map((agent) => (agent.id === "agent-exec" ? { ...agent, runtime: "blocked" as const } : agent)),
  };
}

test("a credentials failure is not shown as an unconfigured key", { timeout: 1_000 }, async () => {
  assert.equal(apiConnectionLabel("unreachable", false), "服务端不可达");
  assert.equal(apiConnectionHint("unreachable", "未配置。在 .env.local 填 CONSOLE_KEY_DEEPSEEK，重启后点重新检查。").includes("CONSOLE_KEY_"), false);
  let selfDeadline = false;
  setProviderTransport((_path, init) => new Promise((_resolve, reject) => {
    const deadline = setTimeout(() => {
      selfDeadline = true;
      reject(new Error("credentials stub deadline: abort signal was not applied"));
    }, 80);
    if (!init?.signal) return;
    const abort = () => {
      clearTimeout(deadline);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    if (init.signal.aborted) abort();
    else init.signal.addEventListener("abort", abort, { once: true });
  }));
  try {
    const probe = await fetchCredentialProbe({ timeoutMs: 30 });
    assert.equal(selfDeadline, false, "credentials request never received the timeout signal");
    assert.deepEqual(probe, { ok: false });
    const flagged = applyProjectAction(baseState(), { type: "apply-credential-probe", probe });
    assert.equal(flagged.consoleBanner, "服务端不可达");
  } finally {
    setProviderTransport(null);
  }
});

test("a provider missing its key is listed as not configured", () => {
  const rows = listCredentialStatus({});
  const openai = rows.find((row) => row.provider === "openai");
  assert.ok(openai);
  assert.equal(openai.configured, false);
  assert.deepEqual(openai.missing, ["CONSOLE_KEY_OPENAI"]);
});

test("deepseek with a key but no kind is incomplete, not a missing key", async () => {
  const secret = "DEEPKEY1234SECRET78";
  const env = { CONSOLE_ALLOW_SHARED_KEYS: "1", CONSOLE_KEY_DEEPSEEK: secret };
  assert.deepEqual(credentialGaps("deepseek", env).sort(), ["CONSOLE_BASEURL_DEEPSEEK", "CONSOLE_KIND_DEEPSEEK"]);
  const rows = listCredentialStatus(env);
  const deepseek = rows.find((row) => row.provider === "deepseek");
  assert.equal(deepseek?.configured, false);
  assert.equal(deepseek?.missing.includes("CONSOLE_KEY_DEEPSEEK"), false);
  rememberCredentials(rows);
  const view = credentialViews().find((item) => item.provider === "deepseek");
  assert.match(view?.hint ?? "", /CONSOLE_KIND_DEEPSEEK/);
  assert.match(view?.hint ?? "", /CONSOLE_BASEURL_DEEPSEEK/);
  assert.equal((view?.hint ?? "").includes("填 CONSOLE_KEY_DEEPSEEK"), false);
  assert.equal(view?.hint.includes(secret), false);
  rememberCredentials([]);
  const checked = await handleCheck(
    localPost({ credentialRef: "key:deepseek", modelId: "deepseek-flash" }),
    env,
    recorded(() => jsonResponse({})).fetchImpl,
  );
  const body = await checked.json();
  assert.equal(body.checkError.code, "incomplete");
  assert.match(body.checkError.message, /CONSOLE_KIND_DEEPSEEK/);
  assert.match(body.checkError.message, /CONSOLE_BASEURL_DEEPSEEK/);
  assert.equal(body.checkError.message.includes("CONSOLE_KEY_DEEPSEEK"), false);
  assert.equal(missingCredentialError("key:deepseek", env).code, "incomplete");
  assert.equal(body.checkError.message, incompleteMessage(["CONSOLE_KIND_DEEPSEEK", "CONSOLE_BASEURL_DEEPSEEK"]));
  assert.notEqual(body.checkError.message, missingCredentialError("key:openai", {}).message);
  const invoked = await handleInvoke(
    new Request("http://127.0.0.1:3000/api/providers/invoke", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        credentialRef: "key:deepseek",
        modelId: "deepseek-flash",
        system: "s",
        messages: [{ role: "user", content: "u" }],
      }),
    }),
    env,
    recorded(() => jsonResponse({})).fetchImpl,
    abortableSleep,
  );
  const invokeBody = await invoked.json();
  assert.equal(invokeBody.error.code, "incomplete");
  assert.equal(invokeBody.error.message, body.checkError.message);
  assert.equal(invokeBody.error.message.includes(secret), false);
});

test("the switch menu drops empty ids and simulated CLI entries", () => {
  rememberCredentials([{ credentialRef: "key:fake", configured: true, missing: [] }]);
  const choices = modelSwitchChoices(listCatalog(), {
    channel: "api_key",
    provider: "openai",
    modelId: "gpt-4.1",
  });
  rememberCredentials([]);
  assert.equal(choices.some((item) => item.channel !== "api_key"), false);
  assert.equal(choices.some((item) => item.modelId.trim().length === 0), false);
  assert.equal(choices.some((item) => item.modelLabel === "手填模型" || item.provider === "fake"), false);
  assert.equal(choices.some((item) => item.modelId === "gpt-4.1" && item.provider === "openai"), false);
});

test("persist stays closed until hydrate has been dispatched", () => {
  assert.equal(mayPersistConsole("boot"), false);
  assert.equal(mayPersistConsole("hydrated"), true);
  let ready = false;
  const order: string[] = [];
  loadConsoleEffect({
    load: () => ({ name: "用户项目" }),
    dispatch: (action) => {
      order.push(action.type);
      assert.equal(ready, false, "ready was set synchronously before hydrate");
    },
    afterDispatch: () => {
      order.push("ready");
      ready = true;
    },
  });
  assert.deepEqual(order, ["hydrate", "scan-all-quiet", "ready"]);
});

test("stored console content stays off the first paint", () => {
  assert.equal(consoleContentReady(false), false);
  assert.equal(consoleContentReady(true), true);
  const stored = [{ id: "project-user", name: "用户项目" }];
  assert.deepEqual(projectsForFirstPaint(false, stored), []);
  assert.deepEqual(projectsForFirstPaint(true, stored), stored);
  assert.equal(showUnreadDot(false, true), false);
  assert.equal(showUnreadDot(true, true), true);
  assert.equal(showUnreadDot(true, false), false);
});

test("an aborted invoke is logged as aborted and not as timeout", () => {
  assert.equal(invokeLogCode(true, { ok: false, error: { code: "timeout" } }), "aborted");
  assert.equal(invokeLogCode(false, { ok: false, error: { code: "timeout" } }), "timeout");
  assert.equal(invokeLogStatus(true, { ok: false, error: { code: "timeout" } }), null);
});

test("a real upstream timeout is logged as 504", async () => {
  const logs: { code?: string; httpStatus?: number | null }[] = [];
  const timingOut: FetchLike = (_url, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      const fail = () => {
        const error = new Error("The operation was aborted due to timeout");
        error.name = "TimeoutError";
        reject(error);
      };
      if (!signal) {
        fail();
        return;
      }
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    });
  const request = new Request("http://127.0.0.1:3000/api/providers/invoke", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
      maxOutputTokens: 20,
      timeoutMs: 1,
    }),
  });
  const response = await handleInvoke(request, openaiEnv, timingOut, async () => undefined, (entry) => {
    logs.push(entry);
  });
  const body = (await response.json()) as { error?: { code?: string; httpStatus?: number } };
  assert.equal(body.error?.code, "timeout");
  assert.equal(request.signal.aborted, false);
  const logged = logs.find((entry) => entry.code === "timeout");
  assert.ok(logged);
  assert.equal(logged.httpStatus, 504);
  assert.notEqual(logged.httpStatus, 200);
  assert.equal(invokeLogStatus(false, { ok: false, error: { code: "timeout" } }), 504);
});

test("a check timeout with no upstream response is logged as 504", async () => {
  const logs: { code?: string; httpStatus?: number | null }[] = [];
  const timingOut: FetchLike = async () => {
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  };
  await handleCheck(localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }), openaiEnv, timingOut, (entry) => {
    logs.push(entry);
  });
  const logged = logs.find((entry) => entry.code === "timeout");
  assert.ok(logged);
  assert.equal(logged.httpStatus, 504);
  assert.equal(loggedHttpStatus({ code: "timeout" }), 504);
});

test("non-timeout failures are not logged as 504", async () => {
  const cases: { status: number; code: string }[] = [
    { status: 500, code: "server_error" },
    { status: 429, code: "rate_limited" },
    { status: 504, code: "server_error" },
    { status: 401, code: "auth_failed" },
  ];
  for (const item of cases) {
    const logs: { code?: string; httpStatus?: number | null }[] = [];
    await handleInvoke(
      localPost({
        credentialRef: "key:openai",
        modelId: "gpt-4.1",
        system: "s",
        messages: [{ role: "user", content: "u" }],
      }),
      openaiEnv,
      async () => jsonResponse({ error: "upstream" }, item.status),
      async () => undefined,
      (entry) => logs.push(entry),
    );
    const logged = logs.find((entry) => entry.code === item.code);
    assert.ok(logged, item.code);
    assert.equal(logged.httpStatus, item.status);
    if (item.status !== 504) assert.notEqual(logged.httpStatus, 504);
  }

  const networkLogs: { code?: string; httpStatus?: number | null }[] = [];
  await handleInvoke(
    localPost({
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
    }),
    openaiEnv,
    async () => {
      throw new Error("reset");
    },
    async () => undefined,
    (entry) => networkLogs.push(entry),
  );
  const network = networkLogs.find((entry) => entry.code === "network");
  assert.ok(network);
  assert.equal(network.httpStatus, null);
  assert.notEqual(network.httpStatus, 504);
  assert.notEqual(network.httpStatus, 200);
  assert.notEqual(network.httpStatus, 0);
});

test("a failure with no upstream response is not logged as 200 or 0", async () => {
  const refusedLogs: { code?: string; httpStatus?: number | null }[] = [];
  const refused: FetchLike = async () => {
    const error = new Error("refused") as Error & { code?: string };
    error.code = "ECONNREFUSED";
    throw error;
  };
  await handleCheck(localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }), openaiEnv, refused, (entry) => {
    refusedLogs.push(entry);
  });
  const refusedLog = refusedLogs.find((entry) => entry.code === "bad_base_url");
  assert.ok(refusedLog);
  assert.equal(refusedLog.httpStatus, null);
  assert.notEqual(refusedLog.httpStatus, 200);
  assert.notEqual(refusedLog.httpStatus, 0);

  const missingLogs: { code?: string; httpStatus?: number | null }[] = [];
  await handleInvoke(
    localPost({
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
    }),
    {},
    async () => jsonResponse({}),
    async () => undefined,
    (entry) => missingLogs.push(entry),
  );
  const missing = missingLogs.find((entry) => entry.code === "no_key");
  assert.ok(missing);
  assert.equal(missing.httpStatus, null);
  assert.notEqual(missing.httpStatus, 200);
  assert.notEqual(missing.httpStatus, 0);
  const lines: string[] = [];
  const original = console.info;
  console.info = (line?: unknown) => {
    lines.push(String(line));
  };
  try {
    logSafe({ route: "invoke", code: "no_key", httpStatus: missing.httpStatus, latencyMs: 1 });
  } finally {
    console.info = original;
  }
  assert.match(lines[0] ?? "", /"httpStatus":null/);
  assert.equal((lines[0] ?? "").includes('"httpStatus":0'), false);
  assert.equal((lines[0] ?? "").includes('"httpStatus":200'), false);
});

test("check keeps a real upstream status and does not invent 504, 200, or 0", async () => {
  const cases: { status: number; code: string }[] = [
    { status: 500, code: "server_error" },
    { status: 429, code: "rate_limited" },
    { status: 401, code: "auth_failed" },
    { status: 504, code: "server_error" },
  ];
  for (const item of cases) {
    const logs: { code?: string; httpStatus?: number | null }[] = [];
    await handleCheck(
      localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }),
      openaiEnv,
      async () => jsonResponse({ error: "upstream" }, item.status),
      (entry) => logs.push(entry),
    );
    const logged = logs.find((entry) => entry.code === item.code);
    assert.ok(logged, item.code);
    assert.equal(logged.httpStatus, item.status);
    if (item.status !== 504) assert.notEqual(logged.httpStatus, 504);
    assert.notEqual(logged.httpStatus, null);
  }

  const networkLogs: { code?: string; httpStatus?: number | null }[] = [];
  await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }),
    openaiEnv,
    async () => {
      throw new Error("reset");
    },
    (entry) => networkLogs.push(entry),
  );
  const network = networkLogs.find((entry) => entry.code === "network");
  assert.ok(network);
  assert.equal(network.httpStatus, null);
  assert.notEqual(network.httpStatus, 200);

  const missingLogs: { code?: string; httpStatus?: number | null }[] = [];
  await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }),
    {},
    async () => jsonResponse({}),
    (entry) => missingLogs.push(entry),
  );
  const missing = missingLogs.find((entry) => entry.code === "no_key");
  assert.ok(missing);
  assert.equal(missing.httpStatus, null);
  assert.notEqual(missing.httpStatus, 200);
  assert.notEqual(missing.httpStatus, 0);
});

test("an invoke connection refusal is not logged as 200", async () => {
  const logs: { code?: string; httpStatus?: number | null }[] = [];
  const refused: FetchLike = async () => {
    const error = new Error("refused") as Error & { code?: string };
    error.code = "ECONNREFUSED";
    throw error;
  };
  await handleInvoke(
    localPost({
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
    }),
    openaiEnv,
    refused,
    async () => undefined,
    (entry) => logs.push(entry),
  );
  const logged = logs.find((entry) => entry.code === "bad_base_url");
  assert.ok(logged);
  assert.equal(logged.httpStatus, null);
  assert.notEqual(logged.httpStatus, 200);
});

test("logSafe prints a missing status as null", () => {
  const lines: string[] = [];
  const original = console.info;
  console.info = (line?: unknown) => {
    lines.push(String(line));
  };
  try {
    logSafe({ route: "check", code: "no_key", latencyMs: 1 });
  } finally {
    console.info = original;
  }
  assert.match(lines[0] ?? "", /"httpStatus":null/);
  assert.equal((lines[0] ?? "").includes('"httpStatus":0'), false);
});

const CANARY = "Ck9fR2mQpL4wX8nB3vH6sT1a";

function rawRequest(method: string, headers: Record<string, string | null>, body?: unknown) {
  const reads: string[] = [];
  const request = {
    method,
    url: "http://127.0.0.1:3000/api/providers/check",
    signal: new AbortController().signal,
    headers: {
      get(name: string) {
        const key = name.toLowerCase();
        reads.push(key);
        return headers[key] ?? null;
      },
    },
    json: async () => body ?? null,
  } as Request;
  return { request, reads };
}

test("credentials GET reports shared availability and does not echo a key", async () => {
  const body = await (await handleCredentials(
    new Request("http://127.0.0.1:3000/api/providers/credentials", { headers: { host: "127.0.0.1:3000" } }),
    { CONSOLE_ALLOW_SHARED_KEYS: "1", CONSOLE_KEY_OPENAI: CANARY },
  )).json();
  assert.equal(body.providers.find((item: { provider: string }) => item.provider === "openai").sharedAvailable, true);
  assert.equal(body.providers.find((item: { provider: string }) => item.provider === "anthropic").sharedAvailable, false);
  assert.equal(JSON.stringify(body).includes(CANARY), false);
  const closed = listSharedAvailability({ CONSOLE_KEY_OPENAI: CANARY, CONSOLE_ALLOW_SHARED_KEYS: "true" });
  assert.equal(closed.find((item) => item.provider === "openai")?.sharedAvailable, false);
});

test("an empty X-Console-Key matches a missing header, and a bad key is 400", async () => {
  const fetchImpl = recorded(() => jsonResponse({ data: [{ id: "gpt-4.1" }] })).fetchImpl;
  const missing = await handleCheck(
    rawRequest("POST", { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" }, { credentialRef: "key:openai", modelId: "gpt-4.1" }).request,
    {},
    fetchImpl,
  );
  const empty = await handleCheck(
    rawRequest("POST", { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json", "x-console-key": "" }, { credentialRef: "key:openai", modelId: "gpt-4.1" }).request,
    {},
    fetchImpl,
  );
  const missingBody = await missing.json();
  const emptyBody = await empty.json();
  assert.equal(missing.status, empty.status);
  assert.equal(missingBody.checkError.code, emptyBody.checkError.code);
  assert.equal(emptyBody.checkError.code, "no_key");

  const logs: { code?: string; httpStatus?: number | null }[] = [];
  const bad = await handleCheck(
    rawRequest("POST", { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json", "x-console-key": `${CANARY} ` }, { credentialRef: "key:openai", modelId: "gpt-4.1" }).request,
    openaiEnv,
    fetchImpl,
    (entry) => logs.push(entry),
  );
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.checkError.code, "bad_key_format");
  assert.equal(badBody.checkError.message, "密钥格式不对");
  assert.equal(JSON.stringify(badBody).includes(CANARY), false);
  assert.equal(logs[0]?.httpStatus, 400);
  assert.equal(logs[0]?.code, "bad_key_format");
});

test("user keys ignore body and env baseURL, encode model ids, and do not fall back after 401", async () => {
  const calls = recorded(() => jsonResponse({ data: [{ id: "gpt-4.1" }] }));
  const checked = await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1", baseURL: "https://evil.example/v1" }, { "x-console-key": CANARY }),
    { ...openaiEnv, CONSOLE_BASEURL_OPENAI: "https://evil.example/v1" },
    calls.fetchImpl,
  );
  assert.equal((await checked.json()).availability, "ok");
  assert.equal(calls.calls[0]?.url, "https://api.openai.com/v1/models");
  assert.equal(calls.calls[0]?.init?.redirect, "error");
  assert.equal(String(calls.calls[0]?.url).includes("key="), false);

  const nasty = "../admin?x=1#frag%2F";
  const anthropicCalls = recorded(() => jsonResponse({ id: "ok", type: "model" }));
  await handleCheck(
    localPost({ credentialRef: "key:anthropic", modelId: nasty }, { "x-console-key": CANARY }),
    {},
    anthropicCalls.fetchImpl,
  );
  const url = anthropicCalls.calls[0]?.url ?? "";
  assert.equal(url, `https://api.anthropic.com/v1/models/${encodeModelPath(nasty)}`);
  assert.equal(url.includes("?"), false);
  assert.equal(url.includes("#"), false);
  assert.equal(url.includes("/admin"), false);

  const denied = recorded(() => jsonResponse({ error: "no" }, 401));
  const logs: { keySource?: string; code?: string }[] = [];
  const auth = await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }, { "x-console-key": CANARY }),
    openaiEnv,
    denied.fetchImpl,
    (entry) => logs.push(entry),
  );
  const authBody = await auth.json();
  const authText = JSON.stringify(authBody);
  assert.equal(authBody.checkError.code, "auth_failed");
  assert.equal(denied.calls.length, 1);
  assert.equal(logs[0]?.keySource, "user");
  assert.equal(JSON.stringify(logs).includes(CANARY), false);
  assert.equal(authText.includes(CANARY.slice(0, 8)), false);
  assert.equal(authText.includes(CANARY.slice(-8)), false);
  assert.equal(authText.includes(CANARY.slice(-4)), false);
});

test("a production build ignores CONSOLE_TEST_UPSTREAM_OVERRIDE", async () => {
  resetOfficialOverrideWarning();
  const calls = recorded(() => jsonResponse({ data: [{ id: "gpt-4.1" }] }));
  const env = process.env as { NODE_ENV?: string };
  const previous = env.NODE_ENV;
  env.NODE_ENV = "production";
  try {
    await handleCheck(
      localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }, { "x-console-key": CANARY }),
      { CONSOLE_TEST_UPSTREAM_OVERRIDE: JSON.stringify({ openai: "https://override.example/v1" }) },
      calls.fetchImpl,
    );
  } finally {
    env.NODE_ENV = previous;
  }
  assert.equal(calls.calls[0]?.url, "https://api.openai.com/v1/models");

  resetOfficialOverrideWarning();
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (line?: unknown) => {
    warnings.push(String(line));
  };
  try {
    const again = recorded(() => jsonResponse({ data: [{ id: "gpt-4.1" }] }));
    await handleCheck(
      localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }, { "x-console-key": CANARY }),
      { CONSOLE_TEST_UPSTREAM_OVERRIDE: "{not json" },
      again.fetchImpl,
    );
    await handleCheck(
      localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }, { "x-console-key": CANARY }),
      { CONSOLE_TEST_UPSTREAM_OVERRIDE: "{not json" },
      again.fetchImpl,
    );
    assert.equal(again.calls[0]?.url, "https://api.openai.com/v1/models");
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /invalid JSON/);
  assert.equal(warnings[0]?.includes(CANARY), false);
});

test("check and invoke reject cross-site before reading the key header", async () => {
  for (const run of ["check", "invoke"] as const) {
    const logs: unknown[] = [];
    const made = rawRequest("POST", {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      "sec-fetch-site": "cross-site",
      "x-console-key": CANARY,
    }, { credentialRef: "key:openai", modelId: "gpt-4.1", system: "s", messages: [{ role: "user", content: "u" }] });
    const response = run === "check"
      ? await handleCheck(made.request, openaiEnv, recorded(() => jsonResponse({})).fetchImpl, (entry) => logs.push(entry))
      : await handleInvoke(made.request, openaiEnv, recorded(() => jsonResponse({})).fetchImpl, async () => undefined, (entry) => logs.push(entry));
    assert.equal(response.status, 403);
    assert.equal(made.reads.includes("x-console-key"), false);
    assert.equal(JSON.stringify(logs).includes(CANARY), false);
    assert.equal((logs[0] as { httpStatus?: number }).httpStatus, 403);
  }
  const logs: unknown[] = [];
  const wrong = await handleCheck(
    rawRequest("GET", { host: "127.0.0.1:3000" }).request,
    {},
    recorded(() => jsonResponse({})).fetchImpl,
    (entry) => logs.push(entry),
  );
  assert.equal(wrong.status, 405);
  assert.equal(logs.length, 0);
});

test("a deployed host must be allowlisted and https", async () => {
  const blocked = await handleCredentials(
    new Request("https://console.example/api/providers/credentials", {
      headers: { host: "console.example", origin: "https://console.example", "x-forwarded-proto": "https" },
    }),
    {},
  );
  assert.equal(blocked.status, 403);
  const allowed = await handleCredentials(
    new Request("https://console.example/api/providers/credentials", {
      headers: { host: "console.example", origin: "https://console.example", "x-forwarded-proto": "https" },
    }),
    { CONSOLE_ALLOWED_HOSTS: "console.example" },
  );
  assert.equal(allowed.status, 200);
  const sameOriginGetWithoutOrigin = await handleCredentials(
    new Request("https://console.example/api/providers/credentials", {
      headers: {
        host: "console.example",
        "sec-fetch-site": "same-origin",
        "x-forwarded-proto": "https",
      },
    }),
    { CONSOLE_ALLOWED_HOSTS: "console.example" },
  );
  assert.equal(sameOriginGetWithoutOrigin.status, 200);
  const crossSiteGetWithoutOrigin = await handleCredentials(
    new Request("https://console.example/api/providers/credentials", {
      headers: {
        host: "console.example",
        "sec-fetch-site": "cross-site",
        "x-forwarded-proto": "https",
      },
    }),
    { CONSOLE_ALLOWED_HOSTS: "console.example" },
  );
  assert.equal(crossSiteGetWithoutOrigin.status, 403);
  const wrongOriginGet = await handleCredentials(
    new Request("https://console.example/api/providers/credentials", {
      headers: {
        host: "console.example",
        origin: "https://evil.example",
        "x-forwarded-proto": "https",
      },
    }),
    { CONSOLE_ALLOWED_HOSTS: "console.example" },
  );
  assert.equal(wrongOriginGet.status, 403);
  assert.equal(
    authorizeLocal({
      method: "GET",
      host: "console.example",
      origin: "",
      contentType: null,
      forwardedProto: "https",
      allowedHosts: "console.example",
    }).ok,
    false,
  );
  assert.equal(
    authorizeLocal({
      method: "GET",
      host: "console.example:8443",
      origin: null,
      contentType: null,
      secFetchSite: "same-origin",
      forwardedProto: "https",
      allowedHosts: "console.example:8443",
    }).ok,
    true,
  );
  assert.equal(
    authorizeLocal({
      method: "POST",
      host: "console.example",
      origin: null,
      contentType: "application/json",
      secFetchSite: "same-origin",
      forwardedProto: "https",
      allowedHosts: "console.example",
    }).ok,
    false,
  );
  assert.equal(
    authorizeLocal({
      method: "POST",
      host: "console.example",
      origin: "https://console.example",
      contentType: "application/json",
      secFetchSite: "same-origin",
      forwardedProto: "https",
      allowedHosts: "console.example",
    }).ok,
    true,
  );
  assert.equal(
    authorizeLocal({
      method: "POST",
      host: "console.example:8443",
      origin: "https://console.example",
      contentType: "application/json",
      secFetchSite: "same-origin",
      forwardedProto: "https",
      allowedHosts: "console.example:8443",
    }).ok,
    false,
  );
  assert.equal(
    authorizeLocal({
      method: "POST",
      host: "console.example:8443",
      origin: "https://console.example:8443",
      contentType: "application/json",
      secFetchSite: "same-origin",
      forwardedProto: "https",
      allowedHosts: "console.example:8443",
    }).ok,
    true,
  );
  const plain = await handleCredentials(
    new Request("http://console.example/api/providers/credentials", {
      headers: { host: "console.example", origin: "https://console.example" },
    }),
    { CONSOLE_ALLOWED_HOSTS: "console.example" },
  );
  assert.equal(plain.status, 403);
});

test("checkError.httpStatus is the upstream status, or the status returned for a server rejection", async () => {
  const denied = recorded(() => jsonResponse({ error: "no" }, 401));
  const auth = await handleCheck(localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }), openaiEnv, denied.fetchImpl);
  const authBody = await auth.json();
  assert.equal(authBody.checkError.httpStatus, 401);

  const timingOut: FetchLike = async () => {
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  };
  const timed = await handleCheck(localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }), openaiEnv, timingOut);
  const timedBody = await timed.json();
  assert.equal(timedBody.checkError.code, "timeout");
  assert.equal(timedBody.checkError.httpStatus, null);
  assert.equal(String(timedBody.checkError.message).includes("HTTP"), false);
  assert.equal(presentError("请求超时（HTTP 504）", null), "请求超时");

  const bad = await handleCheck(
    rawRequest("POST", {
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      "x-console-key": "not a key",
    }, { credentialRef: "key:openai", modelId: "gpt-4.1" }).request,
    {},
    recorded(() => jsonResponse({})).fetchImpl,
  );
  const badBody = await bad.json();
  assert.equal(bad.status, 400);
  assert.equal(badBody.checkError.httpStatus, 400);

  const missing = await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }),
    {},
    recorded(() => jsonResponse({})).fetchImpl,
  );
  assert.equal((await missing.json()).checkError.httpStatus, null);
  assert.equal(errorMessage("not-a-code"), ERROR_TEXT.network);
  assert.notEqual(errorMessage("not-a-code"), ERROR_TEXT.no_key);
});

test("a retry-exhausted timeout does not keep the previous attempt status", async () => {
  const config = resolveProviderConfig("key:openai", openaiEnv);
  assert.ok(config);
  let tries = 0;
  const fetchImpl: FetchLike = async () => {
    tries += 1;
    if (tries === 1) return jsonResponse({ error: "down" }, 503);
    const error = new Error("timed out");
    error.name = "TimeoutError";
    throw error;
  };
  const request = {
    credentialRef: "key:openai",
    modelId: "gpt-4.1",
    system: "s",
    messages: [{ role: "user" as const, content: "u" }],
    maxOutputTokens: 20,
    timeoutMs: 1000,
  };
  const exhausted = await invokeUpstream(config, request, fetchImpl, async () => undefined);
  assert.equal(exhausted.error?.code, "timeout");
  assert.equal(exhausted.error?.httpStatus, null);
  assert.notEqual(exhausted.error?.httpStatus, 503);
  assert.equal(exhausted.error?.message.includes("HTTP"), false);
  assert.equal(invokeLogStatus(false, exhausted), 504);

  const afterStatus: FetchLike = async () => jsonResponse({ error: "down" }, 503);
  const interrupted = await invokeUpstream(config, request, afterStatus, async () => {
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  });
  assert.equal(interrupted.error?.code, "timeout");
  assert.equal(interrupted.error?.httpStatus, null);
  assert.notEqual(interrupted.error?.httpStatus, 503);
});

test("a non-http upstream override entry is ignored once", async () => {
  resetOfficialOverrideWarning();
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (line?: unknown) => {
    warnings.push(String(line));
  };
  const calls = recorded(() => jsonResponse({ data: [{ id: "gpt-4.1" }, { id: "deepseek-flash" }] }));
  const override = JSON.stringify({ openai: "ftp://files.example/v1", deepseek: "https://override.example/v1" });
  try {
    await handleCheck(
      localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }, { "x-console-key": "Ck9fR2mQpL4wX8nB3vH6sT1a" }),
      { CONSOLE_TEST_UPSTREAM_OVERRIDE: override },
      calls.fetchImpl,
    );
    await handleCheck(
      localPost({ credentialRef: "key:deepseek", modelId: "deepseek-flash" }, { "x-console-key": "Ck9fR2mQpL4wX8nB3vH6sT1a" }),
      { CONSOLE_TEST_UPSTREAM_OVERRIDE: override },
      calls.fetchImpl,
    );
  } finally {
    console.warn = warn;
  }
  assert.equal(calls.calls[0]?.url, "https://api.openai.com/v1/models");
  assert.equal(calls.calls[1]?.url, "https://override.example/v1/models");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /not an http\(s\) URL/);
  assert.equal((warnings[0] ?? "").includes("ftp://"), false);
  assert.equal(warnings[0]?.includes("Ck9f"), false);
});

test("rejected requests follow 405 then 403 then 415 then 400 and do not read the key header", async () => {
  const secret = "bad key";
  const logs: unknown[] = [];
  const log = (entry: unknown) => logs.push(entry);
  const denied = rawRequest("GET", {
    host: "evil.example",
    origin: "https://evil.example",
    "content-type": "text/plain",
    "x-console-key": secret,
  });
  const method = await handleCheck(denied.request, {}, recorded(() => jsonResponse({})).fetchImpl, log);
  assert.equal(method.status, 405);
  assert.equal(logs.length, 0);
  assert.equal(denied.reads.includes("x-console-key"), false);

  const forbidden = rawRequest("POST", {
    host: "evil.example",
    origin: "https://evil.example",
    "content-type": "text/plain",
    "x-console-key": secret,
  });
  const host = await handleCheck(forbidden.request, {}, recorded(() => jsonResponse({})).fetchImpl, log);
  assert.equal(host.status, 403);
  assert.equal(forbidden.reads.includes("x-console-key"), false);

  const typed = rawRequest("POST", {
    host: "127.0.0.1:3000",
    origin: "http://127.0.0.1:3000",
    "content-type": "text/plain",
    "x-console-key": secret,
  });
  const media = await handleCheck(typed.request, {}, recorded(() => jsonResponse({})).fetchImpl, log);
  assert.equal(media.status, 415);
  assert.equal(typed.reads.includes("x-console-key"), false);

  const malformed = rawRequest("POST", {
    host: "127.0.0.1:3000",
    origin: "http://127.0.0.1:3000",
    "content-type": "application/json",
    "x-console-key": secret,
  }, { credentialRef: "key:openai", modelId: "gpt-4.1" });
  const format = await handleCheck(malformed.request, {}, recorded(() => jsonResponse({})).fetchImpl, log);
  assert.equal(format.status, 400);
  assert.equal(malformed.reads.includes("x-console-key"), true);
  const body = await format.json();
  assert.equal(JSON.stringify(body).includes(secret), false);
  assert.equal(JSON.stringify(logs).includes(secret), false);
});

test("U13′ key status lines match the table character for character", () => {
  const providerLabel = "OpenAI";
  const modelId = "gpt-4.1";
  const mark = (status: number | null) => (status == null ? "" : `（HTTP ${status}）`);
  const user: Record<string, string> = {
    auth_failed: `查验未过：上游拒绝了这把密钥${mark(401)}。请核对或替换。`,
    bad_key_format: `查验未过：密钥格式不对${mark(400)}。只能是可见的 ASCII 字符（不含空格），长度不超过 512。`,
    model_not_found: `查验未过：这把密钥下没有 ${modelId}${mark(404)}。密钥本身可能没问题，请手填 modelId 或换模型。`,
    bad_request: `查验未过：请求被 ${providerLabel} 拒绝${mark(400)}。密钥本身可能没问题，请换模型后再查验。`,
    bad_base_url: `暂未查通：连不上 ${providerLabel} 的官方地址${mark(404)}。不是你的密钥的问题，请稍后重新查验。`,
    rate_limited: `暂未查通：被 ${providerLabel} 限流${mark(429)}。请稍后重新查验。`,
    timeout: "暂未查通：请求超时。请稍后重新查验。",
    network: `暂未查通：网络中断${mark(null)}。请检查网络后重新查验。`,
    server_error: `暂未查通：${providerLabel} 服务异常${mark(503)}。不是你的密钥的问题，请稍后重新查验。`,
    console_unreachable: "暂时无法确认通联状态。",
  };
  for (const [code, line] of Object.entries(user)) {
    assert.equal(keyStatusLine({
      keySource: "user",
      code,
      httpStatus: code === "timeout" || code === "console_unreachable" || code === "network" ? null : code === "auth_failed" ? 401 : code === "bad_key_format" || code === "bad_request" ? 400 : code === "model_not_found" || code === "bad_base_url" ? 404 : code === "rate_limited" ? 429 : 503,
      modelId,
      providerLabel,
    }), line, code);
    assert.equal(line.includes("共享未过"), false);
  }
  assert.equal(keyStatusLine({
    keySource: "user",
    code: "auth_failed",
    httpStatus: 401,
    providerLabel,
    sharedAvailable: true,
  }), "查验未过：上游拒绝了这把密钥（HTTP 401）。请核对或替换。不会改用共享额度。");
  assert.equal(keyStatusLine({
    keySource: "user",
    code: "auth_failed",
    httpStatus: 403,
    providerLabel,
    sharedAvailable: true,
  }), "查验未过：上游拒绝了这把密钥（HTTP 403）。请核对或替换。不会改用共享额度。");
  assert.equal(keyStatusLine({
    keySource: "user",
    code: "auth_failed",
    httpStatus: null,
    providerLabel,
  }).includes("（"), false);
  assert.equal(keyStatusLine({
    keySource: "user",
    code: "rate_limited",
    httpStatus: 429,
    providerLabel,
    retryAfterMs: 1500,
  }), "暂未查通：被 OpenAI 限流（HTTP 429）。约 2 秒后可重试。");
  assert.equal(keyStatusLine({
    keySource: "user",
    code: "timeout",
    httpStatus: 504,
    providerLabel,
  }), "暂未查通：请求超时。请稍后重新查验。");
  assert.equal(keyStatusLine({
    keySource: "user",
    code: "server_error",
    httpStatus: 504,
    providerLabel,
  }), "暂未查通：OpenAI 服务异常（HTTP 504）。不是你的密钥的问题，请稍后重新查验。");

  const shared: Record<string, string> = {
    auth_failed: `共享未过：部署方的共享密钥无效或已失效${mark(401)}。可以填自己的密钥。`,
    model_not_found: `共享未过：共享密钥下没有 ${modelId}${mark(404)}。请手填 modelId 或换模型。`,
    bad_request: `共享未过：请求被 ${providerLabel} 拒绝${mark(400)}。请换模型后再查验。`,
    bad_base_url: `共享未过：连不上共享密钥配置的地址${mark(404)}。这是部署方的设置问题，可以填自己的密钥。`,
    incomplete: "共享未过：部署方的共享配置不完整，缺 CONSOLE_KEY_OPENAI。可以填自己的密钥。",
    rate_limited: `共享未过：共享额度被限流${mark(429)}。请稍后重新查验。也可以填自己的密钥。`,
    timeout: "共享未过：请求超时。请稍后重新查验。",
    network: `共享未过：网络中断${mark(null)}。请检查网络后重新查验。`,
    server_error: `共享未过：${providerLabel} 服务异常${mark(503)}。请稍后重新查验。`,
    console_unreachable: "暂时无法确认通联状态。",
  };
  for (const [code, line] of Object.entries(shared)) {
    const view = keyCardView({
      keySource: "shared",
      code,
      stored: false,
      sharedAvailable: true,
      reachable: code !== "console_unreachable",
      httpStatus: code === "timeout" || code === "incomplete" || code === "console_unreachable" || code === "network" ? null : code === "auth_failed" ? 401 : code === "bad_request" ? 400 : code === "model_not_found" || code === "bad_base_url" ? 404 : code === "rate_limited" ? 429 : 503,
      modelId,
      providerLabel,
      missingNames: "CONSOLE_KEY_OPENAI",
    });
    assert.equal(view.line, line, code);
    if (code !== "console_unreachable") {
      assert.equal(view.chip, "共享未过");
      assert.equal(view.line.startsWith("共享未过："), true);
    } else {
      assert.equal(view.chip, "通联不明");
    }
    assert.equal(blockedKeyReason({
      keySource: "shared",
      code,
      httpStatus: view.line.includes("（HTTP") ? Number(view.line.match(/HTTP (\d+)/)?.[1]) : null,
      modelId,
      providerLabel,
      missingNames: "CONSOLE_KEY_OPENAI",
    }), `受阻：${line.replace(/^共享未过：/, "")}`);
  }
  assert.equal(keyStatusLine({
    keySource: "shared",
    code: "rate_limited",
    httpStatus: 429,
    providerLabel,
    retryAfterMs: 1000,
  }), "共享未过：共享额度被限流（HTTP 429）。约 1 秒后可重试。也可以填自己的密钥。");
  assert.equal(keyStatusLine({
    keySource: "shared",
    code: "timeout",
    httpStatus: null,
    providerLabel,
  }).includes("HTTP"), false);

  for (const input of [
    { keySource: "user" as const, code: "incomplete", httpStatus: 400 },
    { keySource: "shared" as const, code: "bad_key_format", httpStatus: 400 },
    { keySource: "user" as const, code: "not_a_code", httpStatus: null },
  ]) {
    const view = keyCardView({ ...input, providerLabel, stored: input.keySource === "user", sharedAvailable: true, reachable: true });
    assert.equal(view.warn, true);
    assert.equal(view.line.includes("缺 "), false);
    assert.equal(view.line.includes("密钥格式不对"), false);
    assert.equal(view.line.includes("服务异常"), false);
    assert.equal(view.line, input.keySource === "shared"
      ? `共享未过：查验结果异常${mark(input.httpStatus)}。请稍后重新查验。`
      : `暂未查通：查验结果异常${mark(input.httpStatus)}。请稍后重新查验。`);
    assert.equal(agentKeyLine({
      channel: "api_key",
      availability: "unverified",
      provider: "openai",
      modelId,
      checkError: { code: input.code, httpStatus: input.httpStatus, message: "缺 CONSOLE_KEY_OPENAI。密钥格式不对" },
    }, input.keySource)?.showLink, false);
  }

  const missing = keyCardView({ keySource: "user", code: "no_key", stored: false, sharedAvailable: false, reachable: true, providerLabel });
  assert.equal(missing.chip, "缺密钥");
  assert.equal(missing.line, "在通联里填自己的密钥。");
  assert.equal(missing.line.includes("查验结果异常"), false);
  assert.equal(blockedKeyReason({ keySource: "user", code: "no_key", providerLabel }), "受阻：缺密钥。在通联里填自己的密钥。");
  const link = agentKeyLine({
    channel: "api_key",
    availability: "missing_key",
    provider: "openai",
    modelId,
    checkError: { code: "no_key", httpStatus: null, message: "在通联里填自己的密钥。" },
  }, "user");
  assert.equal(link?.showLink, true);
  assert.equal(link?.line, "受阻：缺密钥。在通联里填自己的密钥。");
  const checking = keyCardView({ keySource: "user", code: "aborted", checking: false, stored: true, reachable: true, providerLabel });
  assert.equal(checking.chip, "查验中");
  assert.equal(checking.line.includes("查验未过"), false);
  assert.equal(checking.showFailure, false);
});

async function rejectUnsendableKey(secret: string) {
  const store = new Map<string, string>();
  const memory = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  const previous = globalThis.window;
  Object.assign(globalThis, { window: { localStorage: memory } });
  store.set("console.userKeys.v1", JSON.stringify({ openai: { secret, tail: null } }));
  let sent = 0;
  setProviderTransport(async () => {
    sent += 1;
    throw new Error("should not send");
  });
  try {
    const checked = await checkModel(
      { provider: "openai", modelId: "gpt-4.1", channel: "api_key", credentialRef: "key:openai" },
      "2026-11-23T00:00:00.000Z",
    );
    const invoked = await invokeModel({
      credentialRef: "key:openai",
      modelId: "gpt-4.1",
      system: "s",
      messages: [{ role: "user", content: "u" }],
      maxOutputTokens: 16,
      timeoutMs: 1000,
    });
    assert.equal(sent, 0);
    assert.equal(checked.checkError?.code, "bad_key_format");
    assert.equal(checked.checkError?.httpStatus, 400);
    assert.equal(checked.checkError?.message, "密钥格式不对");
    assert.equal(checked.keySource, "user");
    assert.equal(invoked.error?.code, "bad_key_format");
    assert.equal(invoked.error?.httpStatus, 400);
    assert.equal(invoked.error?.message, "密钥格式不对");
    assert.equal(invoked.keySource, "user");
    assert.equal(JSON.stringify(checked).includes(secret), false);
    assert.equal(JSON.stringify(invoked).includes(secret), false);
  } finally {
    setProviderTransport(null);
    store.clear();
    if (previous === undefined) delete (globalThis as { window?: Window }).window;
    else globalThis.window = previous;
  }
}

test("a non-Latin-1 key is rejected before check or invoke sends", async () => {
  await rejectUnsendableKey("密钥甲乙丙丁");
});

test("a full-width key is rejected before check or invoke sends", async () => {
  await rejectUnsendableKey("ＦＵＬＬＷＩＤＴＨＫＥＹ");
});

test("an upstream redirect error is a network failure with no status", async () => {
  const redirecting: FetchLike = async () => {
    throw new TypeError("redirect mode is set to error");
  };
  const checked = await handleCheck(
    localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }, { "x-console-key": CANARY }),
    {},
    redirecting,
  );
  const checkBody = await checked.json();
  assert.equal(checkBody.checkError.code, "network");
  assert.equal(checkBody.checkError.httpStatus, null);
  assert.equal(checkBody.checkError.message, "网络中断");
  assert.equal(checkBody.keySource, "user");
  const invoked = await handleInvoke(
    localPost(
      { credentialRef: "key:openai", modelId: "gpt-4.1", system: "s", messages: [{ role: "user", content: "u" }] },
      { "x-console-key": CANARY },
    ),
    {},
    redirecting,
    async () => undefined,
  );
  const invokeBody = await invoked.json();
  assert.equal(invokeBody.error.code, "network");
  assert.equal(invokeBody.error.httpStatus, null);
  assert.equal(invokeBody.error.message, "网络中断");
  assert.equal(invokeBody.keySource, "user");
  assert.equal(JSON.stringify(checkBody).includes(CANARY), false);
  assert.equal(JSON.stringify(invokeBody).includes(CANARY), false);
});

test("shared incomplete config is reported as shared, not the user fallback", async () => {
  const response = await handleCheck(
    localPost({ credentialRef: "key:deepseek", modelId: "deepseek-flash" }),
    { CONSOLE_ALLOW_SHARED_KEYS: "1", CONSOLE_KEY_DEEPSEEK: "srv-key-not-real" },
    recorded(() => jsonResponse({})).fetchImpl,
  );
  const body = await response.json();
  assert.equal(body.checkError.code, "incomplete");
  assert.equal(body.keySource, "shared");
  const names = "CONSOLE_KIND_DEEPSEEK、CONSOLE_BASEURL_DEEPSEEK";
  assert.equal(body.checkError.message.includes(names), true);
  const line = keyStatusLine({
    keySource: body.keySource,
    code: "incomplete",
    providerLabel: "DeepSeek",
    missingNames: names,
  });
  assert.equal(line, `共享未过：部署方的共享配置不完整，缺 ${names}。可以填自己的密钥。`);
  assert.equal(line.includes("查验结果异常"), false);
  assert.equal(JSON.stringify(body).includes("srv-key-not-real"), false);
});

test("a numeric upstream override entry warns once and names the value type", async () => {
  resetOfficialOverrideWarning();
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (line?: unknown) => {
    warnings.push(String(line));
  };
  const calls = recorded(() => jsonResponse({ data: [{ id: "gpt-4.1" }] }));
  try {
    await handleCheck(
      localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }, { "x-console-key": CANARY }),
      { CONSOLE_TEST_UPSTREAM_OVERRIDE: JSON.stringify({ openai: 443 }) },
      calls.fetchImpl,
    );
    await handleCheck(
      localPost({ credentialRef: "key:openai", modelId: "gpt-4.1" }, { "x-console-key": CANARY }),
      { CONSOLE_TEST_UPSTREAM_OVERRIDE: JSON.stringify({ openai: 443 }) },
      calls.fetchImpl,
    );
  } finally {
    console.warn = warn;
  }
  assert.equal(calls.calls[0]?.url, "https://api.openai.com/v1/models");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /wrong value type/);
  assert.equal((warnings[0] ?? "").includes("443"), false);
  assert.equal(warnings[0]?.includes(CANARY), false);
});

test("xAI Grok uses the fixed OpenAI-compatible host, listed model ids, and the user key", async () => {
  const catalog = listCatalog().filter((item) => item.provider === "xai" && item.channel === "api_key");
  assert.deepEqual(
    catalog.map((item) => item.modelId),
    ["grok-4.7", "grok-4.3"],
  );
  assert.deepEqual(catalog.map((item) => item.modelLabel), ["Grok 4.7", "Grok 4.3"]);
  assert.equal(catalog.every((item) => item.providerLabel === "xAI"), true);
  assert.equal(firstListedModel("xai"), "grok-4.7");

  const choices = modelSwitchChoices(listCatalog(), {
    channel: "api_key",
    provider: "xai",
    modelId: "grok-4.7",
  });
  assert.equal(choices.some((item) => item.provider === "xai" && item.modelId === "grok-4.3"), true);
  assert.equal(choices.some((item) => item.provider === "xai" && item.modelId === "grok-4.7"), false);

  const secret = "xai-user-key-SECRET8844";
  const calls = recorded((url) => {
    if (url.endsWith("/models")) return jsonResponse({ data: [{ id: "grok-4.7" }, { id: "grok-4.3" }] });
    return jsonResponse({
      choices: [{ message: { content: "进度正常" } }],
      usage: { prompt_tokens: 2, completion_tokens: 3 },
    });
  });
  const checked = await handleCheck(
    localPost(
      { credentialRef: "key:xai", modelId: "grok-4.7", baseURL: "https://evil.example/v1" },
      { "x-console-key": secret },
    ),
    {
      CONSOLE_ALLOW_SHARED_KEYS: "1",
      CONSOLE_KEY_XAI: "shared-key-not-used-9911",
      CONSOLE_BASEURL_XAI: "https://evil.example/v1",
      CONSOLE_KIND_XAI: "anthropic",
    },
    calls.fetchImpl,
  );
  assert.equal((await checked.json()).availability, "ok");
  assert.equal(calls.calls[0]?.url, "https://api.x.ai/v1/models");
  assert.equal(calls.calls[0]?.init?.redirect, "error");
  const checkHeaders = calls.calls[0]?.init?.headers as Record<string, string>;
  assert.equal(checkHeaders.authorization, `Bearer ${secret}`);
  assert.equal(checkHeaders["x-api-key"], undefined);
  assert.equal(String(calls.calls[0]?.url).includes("key="), false);

  const absent = await handleCheck(
    localPost({ credentialRef: "key:xai", modelId: "grok-4" }, { "x-console-key": secret }),
    {},
    calls.fetchImpl,
  );
  const absentBody = await absent.json();
  assert.equal(absentBody.availability, "unverified");
  assert.equal(absentBody.checkError.code, "model_not_found");
  assert.equal(JSON.stringify(absentBody).includes(secret), false);
  assert.equal(JSON.stringify(absentBody).includes(secret.slice(-4)), false);

  const logs: { keySource?: string; code?: string }[] = [];
  const invoked = await handleInvoke(
    localPost(
      {
        credentialRef: "key:xai",
        modelId: "grok-4.7",
        system: "系统",
        messages: [{ role: "user", content: "只含任务" }],
        baseURL: "https://evil.example/steal",
      },
      { "x-console-key": secret },
    ),
    {
      CONSOLE_ALLOW_SHARED_KEYS: "1",
      CONSOLE_KEY_XAI: "shared-key-not-used-9911",
      CONSOLE_BASEURL_XAI: "https://evil.example/v1",
      CONSOLE_KIND_XAI: "openai_compatible",
    },
    calls.fetchImpl,
    async () => undefined,
    (entry) => logs.push(entry),
  );
  const invokeBody = await invoked.json();
  assert.equal(invokeBody.ok, true);
  assert.equal(invokeBody.text, "进度正常");
  assert.equal(invokeBody.keySource, "user");
  assert.deepEqual(invokeBody.usage, { inputTokens: 2, outputTokens: 3 });
  const invokeCall = calls.calls[2];
  assert.equal(invokeCall?.url, "https://api.x.ai/v1/chat/completions");
  assert.equal(invokeCall?.init?.redirect, "error");
  const invokeHeaders = invokeCall?.init?.headers as Record<string, string>;
  assert.equal(invokeHeaders.authorization, `Bearer ${secret}`);
  const invokePayload = JSON.parse(String(invokeCall?.init?.body)) as {
    model?: string;
    max_tokens?: number;
    stream?: boolean;
    messages?: { role: string; content: string }[];
  };
  assert.equal(invokePayload.model, "grok-4.7");
  assert.equal(invokePayload.max_tokens, 2000);
  assert.equal(invokePayload.stream, undefined);
  assert.deepEqual(invokePayload.messages?.[0], { role: "system", content: "系统" });
  assert.equal(JSON.stringify(invokeBody).includes(secret), false);
  assert.equal(JSON.stringify(logs).includes(secret), false);
  assert.equal(logs[0]?.keySource, "user");
  assert.equal(logs[0]?.code, "ok");

  const denied = recorded(() => jsonResponse({ error: secret }, 401));
  const deniedLogs: { keySource?: string }[] = [];
  const auth = await handleCheck(
    localPost({ credentialRef: "key:xai", modelId: "grok-4.7" }, { "x-console-key": secret }),
    {
      CONSOLE_ALLOW_SHARED_KEYS: "1",
      CONSOLE_KEY_XAI: "shared-key-not-used-9911",
      CONSOLE_BASEURL_XAI: "https://api.x.ai/v1",
      CONSOLE_KIND_XAI: "openai_compatible",
    },
    denied.fetchImpl,
    (entry) => deniedLogs.push(entry),
  );
  const authBody = await auth.json();
  assert.equal(authBody.checkError.code, "auth_failed");
  assert.equal(authBody.availability, "missing_key");
  assert.equal(denied.calls.length, 1);
  assert.equal(denied.calls[0]?.url, "https://api.x.ai/v1/models");
  assert.equal(deniedLogs[0]?.keySource, "user");
  assert.equal(JSON.stringify(authBody).includes(secret), false);

  assert.deepEqual(credentialGaps("xai", { CONSOLE_KEY_XAI: secret }).sort(), [
    "CONSOLE_BASEURL_XAI",
    "CONSOLE_KIND_XAI",
  ]);
  const sharedCalls = recorded(() => jsonResponse({ data: [{ id: "grok-4.7" }] }));
  const shared = await handleCheck(
    localPost({ credentialRef: "key:xai", modelId: "grok-4.7" }),
    {
      CONSOLE_ALLOW_SHARED_KEYS: "1",
      CONSOLE_KEY_XAI: secret,
      CONSOLE_BASEURL_XAI: "https://compat.test/v1",
      CONSOLE_KIND_XAI: "openai_compatible",
    },
    sharedCalls.fetchImpl,
  );
  assert.equal((await shared.json()).availability, "ok");
  assert.equal(sharedCalls.calls[0]?.url, "https://compat.test/v1/models");
  const sharedHeaders = sharedCalls.calls[0]?.init?.headers as Record<string, string>;
  assert.equal(sharedHeaders.authorization, `Bearer ${secret}`);

  const availability = listSharedAvailability({ CONSOLE_ALLOW_SHARED_KEYS: "1", CONSOLE_KEY_OPENAI: secret });
  assert.equal(availability.find((item) => item.provider === "xai")?.sharedAvailable, false);
  assert.equal(availability.find((item) => item.provider === "openai")?.sharedAvailable, true);
});
