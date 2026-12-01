import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import { agents, auths, demoProject, demoProjectId, messages, sessions, tasks, users } from "../fixtures";
import { applyProjectAction, type MachineState } from "../project-machine";
import { setProviderTransport } from "../providers";
import { STORAGE_KEY, snapshotForStorage } from "../persist";
import { USER_KEYS_STORAGE } from "../user-keys";
import { setHarnessClientOverride } from "./client";
import { DESKTOP_REQUIRED, IMPORT_LEGACY_BTN, IMPORT_LEGACY_DONE } from "../ui-terms";

const require = createRequire(import.meta.url);
const { AppRouterContext } = require("next/dist/shared/lib/app-router-context.shared-runtime");
const { SearchParamsContext } = require("next/dist/shared/lib/hooks-client-context.shared-runtime");

function installDom(url = "http://127.0.0.1:3000/") {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url });
  dom.window.matchMedia = (query: string) =>
    ({
      matches: true,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false;
      },
    }) as MediaQueryList;
  Object.assign(globalThis, {
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return dom;
}

const router = {
  back() {},
  forward() {},
  refresh() {},
  hmrRefresh() {},
  push() {},
  replace() {},
  prefetch() {},
  experimental_gesturePush() {},
  bfcacheId: "_b_0_",
};

function baseState(): MachineState {
  return {
    users,
    agents,
    tasks,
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
    selectedSessionId: "session-lead-demo",
    harnessStatus: "connected",
    harnessEvents: [],
    activeTurns: {},
  };
}

test("applyProjectAction maps unified harness events to messages, approvals, tasks, and lead inbox", () => {
  let state = baseState();
  state = applyProjectAction(state, {
    type: "harness-event",
    event: {
      seq: 1,
      id: "e-1",
      type: "item.started",
      sessionId: "session-lead-demo",
      turnId: "turn-1",
      projectId: demoProjectId,
      agentId: "agent-coord",
      taskId: "task-unblock",
      at: "2026-11-30T10:00:00.000Z",
      itemKind: "user_message",
      status: "completed",
      summary: "帮我检查阻塞",
      payload: { text: "帮我检查阻塞" },
    },
  });
  assert.ok(state.messages.some((m) => m.id === "hmsg-e-1" && m.kind === "directive"));

  state = applyProjectAction(state, {
    type: "harness-event",
    event: {
      seq: 2,
      id: "e-2",
      type: "request.opened",
      sessionId: "session-lead-demo",
      turnId: "turn-1",
      projectId: demoProjectId,
      agentId: "agent-exec",
      taskId: "task-unblock",
      at: "2026-11-30T10:00:02.000Z",
      requestId: "req-h-1",
      toolName: "write_file",
      toolCallId: "tc-1",
      risk: "high",
      actionType: "other",
      title: "写入工作区文件",
      summary: "写入 report.md",
      scope: "仅写入 report.md",
      impact: "会覆盖 report.md",
      argsPreview: { path: "report.md" },
    },
  });
  assert.equal(state.activeTurns?.["turn-1"]?.status, "awaiting_approval");
  assert.equal(state.tasks.find((t) => t.id === "task-unblock")?.status, "pending_auth");
  const authCard = state.auths.find((a) => a.harnessRequestId === "req-h-1");
  assert.ok(authCard);
  assert.equal(authCard.state, "pending");

  state = applyProjectAction(state, {
    type: "harness-event",
    event: {
      seq: 3,
      id: "e-3",
      type: "item.started",
      sessionId: "session-lead-demo",
      turnId: "turn-1",
      projectId: demoProjectId,
      agentId: "agent-exec",
      taskId: "task-unblock",
      at: "2026-11-30T10:00:04.000Z",
      itemKind: "worker_report",
      status: "completed",
      summary: "执行 Agent 向 协调 Agent 禀报：已完成",
      payload: { report: "阻塞清单已整理" },
    },
  });
  assert.ok(
    state.messages.some(
      (m) => m.sessionId === "session-lead-demo" && m.kind === "note" && m.body.includes("阻塞清单已整理"),
    ),
  );

  state = applyProjectAction(state, {
    type: "harness-event",
    event: {
      seq: 4,
      id: "e-4",
      type: "turn.completed",
      sessionId: "session-lead-demo",
      turnId: "turn-1",
      projectId: demoProjectId,
      agentId: "agent-coord",
      taskId: "task-unblock",
      at: "2026-11-30T10:00:05.000Z",
      outcome: "completed",
      finalText: "全部完成",
      usage: { inputTokens: 20, outputTokens: 10 },
    },
  });
  assert.equal(state.activeTurns?.["turn-1"]?.status, "completed");
  assert.equal(state.tasks.find((t) => t.id === "task-unblock")?.status, "pending_review");
  assert.equal(state.usage[demoProjectId], 30);
});

test("web_only mode shows 需桌面版 in SessionsView and ConnectionsView without CLI section", async () => {
  const dom = installDom("https://multi-agent-console.vercel.app/");
  setProviderTransport(
    async () =>
      new Response(
        JSON.stringify({
          providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({
            provider,
            sharedAvailable: false,
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  setHarnessClientOverride({
    isLocalHost: () => false,
  });

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("../console-store");
  const { ConnectionsView } = await import("../../components/settings/connections-view");
  const { SessionsView } = await import("../../components/sessions/sessions-view");
  const root = createRoot(dom.window.document.getElementById("root")!);

  try {
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <ConnectionsView />
            <SessionsView projectId={demoProjectId} />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });
    const text = dom.window.document.body.textContent ?? "";
    assert.equal(text.includes("本机 CLI"), false);
    assert.equal(
      dom.window.document.querySelector("[data-testid='harness-status-label']")?.textContent,
      DESKTOP_REQUIRED,
    );
    assert.match(
      dom.window.document.querySelector("[data-testid='harness-desktop-note']")?.textContent ?? "",
      new RegExp(DESKTOP_REQUIRED),
    );
    const sendBtn = dom.window.document.querySelector("[data-testid='lead-chat-send']");
    assert.ok(sendBtn instanceof dom.window.HTMLButtonElement);
    assert.equal(sendBtn.disabled, true);
  } finally {
    await React.act(async () => root.unmount());
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});

test("ApprovalsView resolves harness-backed request and permission selectors update state", async () => {
  const dom = installDom("http://127.0.0.1:3000/");
  const resolvedCalls: { requestId: string; decision: string }[] = [];
  setProviderTransport(
    async () =>
      new Response(
        JSON.stringify({
          providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({
            provider,
            sharedAvailable: true,
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  setHarnessClientOverride({
    isLocalHost: () => true,
    probe: async () => ({
      ok: true,
      service: "yishitang-harness",
      version: "0.1.0",
      workspaceRoot: "/tmp/ws",
      dataDir: "/tmp/data",
      activeTurns: 0,
      pendingRequests: 1,
    }),
    fetchPending: async () => [
      {
        requestId: "req-live-9",
        sessionId: "session-lead-demo",
        turnId: "turn-live-9",
        projectId: demoProjectId,
        agentId: "agent-coord",
        taskId: "task-unblock",
        toolName: "web_fetch",
        toolCallId: "tc-live-9",
        risk: "medium",
        actionType: "other",
        title: "抓取外部网页",
        summary: "请求网页 https://example.com",
        scope: "只读抓取",
        impact: "发起 HTTP GET",
        argsPreview: { url: "https://example.com" },
        createdAt: "2026-11-30T10:00:00.000Z",
      },
    ],
    subscribeEvents: (_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    },
    resolveRequest: async (requestId, body) => {
      resolvedCalls.push({ requestId, decision: body.decision });
      return true;
    },
  });

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider, useConsole } = await import("../console-store");
  const { ApprovalsView } = await import("../../components/approvals/approvals-view");
  const { ProjectHome } = await import("../../components/projects/project-home");

  function Probe() {
    const { state } = useConsole();
    const lead = state.agents.find((a) => a.id === "agent-coord");
    return <span data-testid="lead-perm" data-perm={lead?.permissionMode ?? "ask"} />;
  }

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <SearchParamsContext.Provider value={new URLSearchParams()}>
          <AppRouterContext.Provider value={router}>
            <ConsoleProvider>
              <ApprovalsView projectId={demoProjectId} />
              <ProjectHome projectId={demoProjectId} />
              <Probe />
            </ConsoleProvider>
          </AppRouterContext.Provider>
        </SearchParamsContext.Provider>,
      );
    });

    const card = dom.window.document.getElementById("auth-auth-req-live-9");
    assert.ok(card);
    assert.match(card.textContent ?? "", /web_fetch/);
    const approveBtn = [...card.querySelectorAll("button")].find((b) => b.textContent === "准");
    assert.ok(approveBtn);
    await React.act(async () => {
      approveBtn.click();
    });
    assert.deepEqual(resolvedCalls, [{ requestId: "req-live-9", decision: "approved" }]);

    const permSelect = dom.window.document.querySelector("[data-testid='agent-permission-agent-coord']");
    assert.ok(permSelect instanceof dom.window.HTMLSelectElement);
    await React.act(async () => {
      permSelect.value = "delegate";
      permSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(
      dom.window.document.querySelector("[data-testid='lead-perm']")?.getAttribute("data-perm"),
      "delegate",
    );
  } finally {
    await React.act(async () => root.unmount());
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});

test("ConnectionsView offers one-click legacy localStorage import when connected to local harness", async () => {
  const dom = installDom("http://127.0.0.1:3000/settings/connections");
  const legacySnap = snapshotForStorage({
    users,
    agents,
    tasks,
    auths,
    sessions,
    messages,
    projects: [{ ...demoProject, name: "浏览器旧宗门" }],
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
  });
  dom.window.localStorage.setItem(STORAGE_KEY, JSON.stringify(legacySnap));
  dom.window.localStorage.setItem(
    USER_KEYS_STORAGE,
    JSON.stringify({ openai: { secret: "sk-legacy-1234567890abcd", tail: "abcd" } }),
  );

  let importedPayloadKeys: string[] = [];
  setProviderTransport(
    async () =>
      new Response(
        JSON.stringify({
          providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({
            provider,
            sharedAvailable: false,
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  setHarnessClientOverride({
    isLocalHost: () => true,
    probe: async () => ({
      ok: true,
      service: "yishitang-harness",
      version: "0.1.0",
      workspaceRoot: "/tmp/ws",
      dataDir: "/home/user/.yishitang",
      activeTurns: 0,
      pendingRequests: 0,
    }),
    loadState: async () => ({
      exists: false,
      state: null,
      meta: null,
      dataDir: "/home/user/.yishitang",
    }),
    fetchKeyTails: async () => ({}),
    fetchPending: async () => [],
    subscribeEvents: (_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    },
    importLegacy: async (payload) => {
      importedPayloadKeys = Object.keys(payload.keys ?? {});
      return {
        ok: true,
        importedState: true,
        importedProjects: 1,
        importedTasks: tasks.length,
        importedSessions: sessions.length,
        importedKeyCount: importedPayloadKeys.length,
        importedAt: "2026-12-01T00:00:00.000Z",
      };
    },
  });

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("../console-store");
  const { ConnectionsView } = await import("../../components/settings/connections-view");

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <ConnectionsView />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });

    const importBtn = dom.window.document.querySelector("[data-testid='import-legacy-btn']");
    assert.ok(importBtn instanceof dom.window.HTMLButtonElement);
    assert.equal(importBtn.textContent, IMPORT_LEGACY_BTN);

    await React.act(async () => {
      importBtn.click();
    });

    assert.deepEqual(importedPayloadKeys, ["openai"]);
    assert.match(
      dom.window.document.querySelector("[data-testid='legacy-imported-note']")?.textContent ?? "",
      new RegExp(IMPORT_LEGACY_DONE),
    );
  } finally {
    dom.window.localStorage.clear();
    await React.act(async () => root.unmount());
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});
