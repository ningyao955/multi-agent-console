import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import { agents, auths, demoProject, demoProjectId, messages, sessions, tasks, users } from "../fixtures";
import { applyProjectAction, type MachineState } from "../project-machine";
import { credentialViews, listCatalog, setProviderTransport } from "../providers";
import { STORAGE_KEY, coercePersisted, snapshotForStorage } from "../persist";
import { USER_KEYS_STORAGE } from "../user-keys";
import { setHarnessClientOverride } from "./client";
import { setDesktopUpdaterOverride, type DesktopUpdateState } from "./updater";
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
    assert.match(
      dom.window.document.querySelector("[data-testid='key-storage-note']")?.textContent ?? "",
      /密钥只存在本浏览器/,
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

    const clearCheckbox = dom.window.document.querySelector("[data-testid='clear-legacy-checkbox']");
    assert.ok(clearCheckbox instanceof dom.window.HTMLInputElement);
    assert.equal(clearCheckbox.checked, true, "clear-legacy-after-import checkbox must default to checked");

    const importBtn = dom.window.document.querySelector("[data-testid='import-legacy-btn']");
    assert.ok(importBtn instanceof dom.window.HTMLButtonElement);
    assert.equal(importBtn.textContent, IMPORT_LEGACY_BTN);

    await React.act(async () => {
      importBtn.click();
    });

    assert.deepEqual(importedPayloadKeys, ["openai"]);
    assert.equal(
      dom.window.localStorage.getItem(USER_KEYS_STORAGE),
      null,
      "legacy localStorage keys must be cleared after migration",
    );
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

test("Stage 4 UI renders structured question options, TaskDrawer authorization envelope, and Intake/Watchdog cards", async () => {
  const dom = installDom("http://127.0.0.1:3000/approvals");
  const resolved: { requestId: string; selectedOptionId?: string; answerText?: string }[] = [];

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
      dataDir: "/home/user/.yishitang",
      activeTurns: 0,
      pendingRequests: 1,
    }),
    loadState: async () => ({
      exists: false,
      state: null,
      meta: null,
      dataDir: "/home/user/.yishitang",
    }),
    fetchKeyTails: async () => ({}),
    fetchPending: async () => [
      {
        requestId: "req-question-1",
        sessionId: "session-lead-demo",
        turnId: "turn-q-1",
        projectId: demoProjectId,
        agentId: "agent-coord",
        taskId: "task-unblock",
        toolName: "ask_user_question",
        toolCallId: "tc-q-1",
        risk: "low",
        actionType: "other",
        title: "需要你拍板",
        summary: "选择打包方式",
        scope: "仅回答问题",
        impact: "回传给宗主",
        argsPreview: {},
        structuredQuestion: {
          question: "选择打包方式？",
          options: [
            { id: "opt-dir", label: "绿色目录版" },
            { id: "opt-cli", label: "仅命令行" },
          ],
        },
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    subscribeEvents: (_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    },
    resolveRequest: async (requestId, body) => {
      resolved.push({
        requestId,
        selectedOptionId: body.selectedOptionId,
        answerText: body.answerText,
      });
      return true;
    },
    fetchIntakePolicy: async () => ({
      mode: "observe",
      policyVersion: "policy-v1",
      allowedAuthors: [],
      allowedRepos: [],
      ignoreAuthors: [],
      ignoreLabels: [],
      triggerKeywords: [],
      defaultMaxStep: "仅限独立工作区",
    }),
    fetchIntakeLog: async () => [],
    fetchIntakeRoutes: async () => [
      {
        threadKey: "github:repo#1",
        projectId: demoProjectId,
        taskId: "task-env-1",
        sessionId: "sess-env-1",
        policyVersion: "policy-v2",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    fetchExternalWatchdogStatus: async () => ({
      status: {
        active: true,
        state: "healthy",
        restartCount: 0,
        lastIncident: null,
      },
      incidents: [],
    }),
    fetchGitHubPollerStatus: async () => ({
      config: {
        enabled: true,
        projectId: demoProjectId,
        repos: ["ningyao955/multi-agent-console"],
        intervalSeconds: 90,
        includeIssues: true,
        includePullRequests: true,
        includeComments: true,
      },
      running: true,
      tokenPresent: true,
      tokenTail: "7788",
      totalPolls: 3,
      processedCount: 2,
      lastBatchCount: 1,
      lastError: null,
    }),
    triggerGitHubPollNow: async () => ({
      polledAt: "2026-12-02T09:00:00.000Z",
      reposChecked: 1,
      fetchedItems: 1,
      processedItems: 1,
      acceptedCount: 0,
      observedCount: 1,
      followupCount: 0,
      ignoredCount: 0,
      errors: [],
      status: {
        config: {
          enabled: true,
          projectId: demoProjectId,
          repos: ["ningyao955/multi-agent-console"],
          intervalSeconds: 90,
          includeIssues: true,
          includePullRequests: true,
          includeComments: true,
        },
        running: true,
        tokenPresent: true,
        tokenTail: "7788",
        totalPolls: 4,
        processedCount: 3,
        lastBatchCount: 1,
        lastError: null,
      },
    }),
    fetchTaskWorkspaces: async () => [
      {
        taskId: "task-wt-1",
        workspaceDir: "/home/user/.yishitang/workspaces/task-wt-1",
        mode: "git_worktree",
        repoRoot: "/home/user/repo",
        branchName: "yishitang/task-task-wt-1",
        createdAt: "2026-12-02T09:00:00.000Z",
      },
    ],
    deleteTaskWorkspace: async () => true,
  });

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider, useConsole } = await import("../console-store");
  const { ApprovalsView } = await import("../../components/approvals/approvals-view");
  const { TaskDrawer } = await import("../../components/tasks/task-drawer");
  const { ConnectionsView } = await import("../../components/settings/connections-view");

  function TaskProbe() {
    const { state, dispatch } = useConsole();
    return (
      <button
        type="button"
        data-testid="open-envelope-task"
        onClick={() => {
          dispatch({
            type: "accept-intake-task",
            projectId: demoProjectId,
            taskId: "task-env-1",
            sessionId: "sess-env-1",
            title: "来自 Issue 的差事",
            body: "正文",
            author: "ningyao955",
            sourceThreadKey: "github:repo#1",
            authorizationEnvelope: {
              reason: "命中关键词「修复」",
              maxStep: "改稿并待复核",
              policyVersion: "policy-v2",
              grantedAt: "2026-12-01T00:00:00.000Z",
            },
            at: "2026-12-01T00:00:00.000Z",
          });
          dispatch({ type: "select-task", id: "task-env-1" });
        }}
      >
        {state.tasks.length}
      </button>
    );
  }

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <SearchParamsContext.Provider value={new URLSearchParams()}>
          <AppRouterContext.Provider value={router}>
            <ConsoleProvider>
              <ApprovalsView projectId={demoProjectId} />
              <ConnectionsView />
              <TaskDrawer />
              <TaskProbe />
            </ConsoleProvider>
          </AppRouterContext.Provider>
        </SearchParamsContext.Provider>,
      );
    });

    const optBtn = dom.window.document.querySelector("[data-testid='question-option-opt-dir']");
    assert.ok(optBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      optBtn.click();
    });
    assert.deepEqual(resolved, [
      { requestId: "req-question-1", selectedOptionId: "opt-dir", answerText: "绿色目录版" },
    ]);

    const openEnv = dom.window.document.querySelector("[data-testid='open-envelope-task']");
    assert.ok(openEnv instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      openEnv.click();
    });
    const envelopeBox = dom.window.document.querySelector("[data-testid='task-auth-envelope']");
    assert.ok(envelopeBox);
    assert.match(envelopeBox.textContent ?? "", /policy-v2/);
    assert.match(envelopeBox.textContent ?? "", /命中关键词/);

    assert.ok(dom.window.document.querySelector("[data-testid='intake-mode-select']"));
    assert.ok(dom.window.document.querySelector("[data-testid='intake-source-select']"));
    assert.ok(dom.window.document.querySelector("[data-testid='intake-body-input']"));
    assert.ok(dom.window.document.querySelector("[data-testid='watchdog-refresh-btn']"));
    assert.match(
      dom.window.document.querySelector("[data-testid='key-storage-note']")?.textContent ?? "",
      /~\/\.yishitang\/keys\.json/,
    );
    assert.match(
      dom.window.document.querySelector("[data-testid='intake-routes-list']")?.textContent ?? "",
      /github:repo#1/,
    );
    assert.match(
      dom.window.document.querySelector("[data-testid='external-watchdog-card']")?.textContent ?? "",
      /运行中（healthy）/,
    );
    assert.match(
      dom.window.document.querySelector("[data-testid='poller-status-line']")?.textContent ?? "",
      /后台运行中（每 90 秒）/,
    );
    assert.match(
      dom.window.document.querySelector("[data-testid='poller-status-line']")?.textContent ?? "",
      /····7788/,
    );
    const pollNowBtn = dom.window.document.querySelector("[data-testid='poller-run-now-btn']");
    assert.ok(pollNowBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      pollNowBtn.click();
    });
    assert.match(
      dom.window.document.querySelector("[data-testid='poller-status-line']")?.textContent ?? "",
      /本次处理 1 条/,
    );

    assert.match(
      dom.window.document.querySelector("[data-testid='worktree-items-list']")?.textContent ?? "",
      /yishitang\/task-task-wt-1/,
    );
    const deleteWsBtn = dom.window.document.querySelector("[data-testid='worktree-delete-task-wt-1']");
    assert.ok(deleteWsBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      deleteWsBtn.click();
    });
    assert.equal(dom.window.document.querySelector("[data-testid='worktree-items-list']"), null);
  } finally {
    await React.act(async () => root.unmount());
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});

test("Grok two-pane SessionsView switches between Lead, Watchdog, and Worker roles and resolves inline approvals", async () => {
  const dom = installDom("http://127.0.0.1:3000/projects/project-demo/sessions");
  const resolved: { requestId: string; selectedOptionId?: string; answerText?: string }[] = [];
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
      dataDir: "/home/user/.yishitang",
      activeTurns: 0,
      pendingRequests: 1,
    }),
    fetchPending: async () => [
      {
        id: "auth-inline-1",
        requestId: "req-inline-1",
        turnId: "turn-inline-1",
        projectId: demoProjectId,
        agentId: "agent-coord",
        sessionId: sessions[0]?.id ?? "sess-1",
        toolName: "ask_user_question",
        toolCallId: "tc-inline-1",
        risk: "low",
        actionType: "other",
        title: "请拍板执行方式",
        summary: "请拍板",
        scope: "人机问答",
        impact: "不修改文件",
        argsPreview: { question: "选择发布方式" },
        structuredQuestion: {
          question: "选择发布方式",
          options: [
            { id: "opt-fast", label: "先出目录版" },
            { id: "opt-zip", label: "打压缩包" },
          ],
        },
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    subscribeEvents: (_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    },
    resolveRequest: async (requestId, body) => {
      resolved.push({
        requestId,
        selectedOptionId: body.selectedOptionId,
        answerText: body.answerText,
      });
      return true;
    },
    fetchExternalWatchdogStatus: async () => ({
      status: {
        active: true,
        state: "healthy",
        restartCount: 0,
        lastIncident: null,
      },
      incidents: [],
    }),
    fetchGitHubPollerStatus: async () => ({
      config: {
        enabled: true,
        projectId: demoProjectId,
        repos: ["ningyao955/multi-agent-console"],
        intervalSeconds: 90,
        includeIssues: true,
        includePullRequests: true,
        includeComments: true,
      },
      running: true,
      tokenPresent: true,
      tokenTail: "7788",
      totalPolls: 3,
      processedCount: 2,
      lastBatchCount: 1,
      lastError: null,
    }),
    triggerGitHubPollNow: async () => ({
      polledAt: "2026-12-02T09:00:00.000Z",
      reposChecked: 1,
      fetchedItems: 1,
      processedItems: 1,
      acceptedCount: 0,
      observedCount: 1,
      followupCount: 0,
      ignoredCount: 0,
      errors: [],
      status: {
        config: {
          enabled: true,
          projectId: demoProjectId,
          repos: ["ningyao955/multi-agent-console"],
          intervalSeconds: 90,
          includeIssues: true,
          includePullRequests: true,
          includeComments: true,
        },
        running: true,
        tokenPresent: true,
        tokenTail: "7788",
        totalPolls: 4,
        processedCount: 3,
        lastBatchCount: 1,
        lastError: null,
      },
    }),
    fetchTaskWorkspaces: async () => [
      {
        taskId: "task-wt-1",
        workspaceDir: "/home/user/.yishitang/workspaces/task-wt-1",
        mode: "git_worktree",
        repoRoot: "/home/user/repo",
        branchName: "yishitang/task-task-wt-1",
        createdAt: "2026-12-02T09:00:00.000Z",
      },
    ],
    deleteTaskWorkspace: async () => true,
  });

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("../console-store");
  const { SessionsView } = await import("../../components/sessions/sessions-view");

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <SessionsView projectId={demoProjectId} />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });

    assert.ok(dom.window.document.querySelector("[data-testid='roles-sidebar']"));
    assert.ok(dom.window.document.querySelector("[data-testid='chat-stage']"));
    assert.ok(dom.window.document.querySelector("[data-testid='chat-feed-scroll']"));
    assert.ok(dom.window.document.querySelector("[data-testid='role-item-lead']"));
    assert.ok(dom.window.document.querySelector("[data-testid='role-item-watchdog']"));
    assert.match(
      dom.window.document.querySelector("[data-testid='sidebar-engine-status']")?.textContent ?? "",
      /healthy/,
    );

    const chatStageText = dom.window.document.querySelector("[data-testid='chat-stage']")?.textContent ?? "";
    assert.equal(chatStageText.includes("三席解阻"), false, "chat pane should not show extra work thread pills");
    assert.equal(chatStageText.includes("客户纪要范围"), false, "chat pane should not show extra work thread pills");
    assert.equal(chatStageText.includes("数据源凭证"), false, "chat pane should not show extra work thread pills");
    assert.equal(
      dom.window.document.querySelector("[data-testid='inline-approval-auth-brief']"),
      null,
      "static fixture approvals should not clutter pure chat feed",
    );

    const optBtn = dom.window.document.querySelector("[data-testid='inline-question-option-opt-zip']");
    assert.ok(optBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      optBtn.click();
    });
    assert.deepEqual(resolved, [
      { requestId: "req-inline-1", selectedOptionId: "opt-zip", answerText: "打压缩包" },
    ]);

    const wdBtn = dom.window.document.querySelector("[data-testid='role-item-watchdog']");
    assert.ok(wdBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      wdBtn.click();
    });
    assert.ok(dom.window.document.querySelector("[data-testid='chat-scan-monitors']"));

    const workerBtn = dom.window.document.querySelector(
      "[data-testid^='role-item-']:not([data-testid='role-item-lead']):not([data-testid='role-item-watchdog'])",
    );
    assert.ok(workerBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      workerBtn.click();
    });
    const delegateBtn = dom.window.document.querySelector("[data-testid='delegate-to-worker-btn']");
    assert.ok(delegateBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      delegateBtn.click();
    });

    const leadInput = dom.window.document.querySelector("[data-testid='lead-chat-input']");
    assert.ok(leadInput instanceof dom.window.HTMLTextAreaElement);
    assert.match(leadInput.value, /请安排/);

    // Right collapsible sidebar opens Work Progress Mind Map
    assert.equal(dom.window.document.querySelector("[data-testid='progress-sidebar']"), null);
    const progressToggle = dom.window.document.querySelector("[data-testid='toggle-progress-sidebar']");
    assert.ok(progressToggle instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      progressToggle.click();
    });
    assert.ok(dom.window.document.querySelector("[data-testid='progress-sidebar']"));
    const mindmap = dom.window.document.querySelector("[data-testid='progress-mindmap']");
    assert.ok(mindmap);
    assert.ok(mindmap.querySelector("svg.mm-edges path"), "mind map should render curved SVG edges");
    assert.ok(mindmap.querySelector(`[data-testid='mindmap-node-root-${demoProjectId}']`));
    assert.ok(mindmap.querySelector("[data-testid='mindmap-node-task-task-unblock']"));
    assert.ok(mindmap.querySelector("[data-testid='mindmap-node-auth-auth-brief']"));

    // Clicking a mind map node opens the inspector; collapsing hides child tasks
    const taskNodeBtn = mindmap.querySelector("[data-testid='mindmap-node-task-task-unblock'] button.mm-node-btn");
    assert.ok(taskNodeBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      taskNodeBtn.click();
    });
    assert.ok(dom.window.document.querySelector("[data-testid='mindmap-inspector']"));

    const collapseBtn = dom.window.document.querySelector("[data-testid='mindmap-collapse-leaves']");
    assert.ok(collapseBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      collapseBtn.click();
    });
    assert.equal(mindmap.querySelector("[data-testid='mindmap-node-task-task-unblock']"), null);

    // Top-left back button appears on inner project routes and links to /projects, hidden on /projects hero
    const { PathnameContext } = require("next/dist/shared/lib/hooks-client-context.shared-runtime");
    const { ConsoleShell } = await import("../../components/shell/console-shell");
    await React.act(async () => {
      root.render(
        <PathnameContext.Provider value={`/projects/${demoProjectId}/sessions`}>
          <AppRouterContext.Provider value={router}>
            <ConsoleProvider>
              <ConsoleShell>
                <div />
              </ConsoleShell>
            </ConsoleProvider>
          </AppRouterContext.Provider>
        </PathnameContext.Provider>,
      );
    });
    const backBtn = dom.window.document.querySelector("[data-testid='header-back-btn']");
    assert.ok(backBtn instanceof dom.window.HTMLAnchorElement);
    assert.equal(backBtn.getAttribute("href"), "/projects");

    await React.act(async () => {
      root.render(
        <PathnameContext.Provider value="/projects">
          <AppRouterContext.Provider value={router}>
            <ConsoleProvider>
              <ConsoleShell>
                <div />
              </ConsoleShell>
            </ConsoleProvider>
          </AppRouterContext.Provider>
        </PathnameContext.Provider>,
      );
    });
    assert.equal(dom.window.document.querySelector("[data-testid='header-back-btn']"), null);

    const { ProjectList } = await import("../../components/projects/project-list");
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <ProjectList />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });
    const projectCardLink = dom.window.document.querySelector("a.project-link");
    assert.ok(projectCardLink instanceof dom.window.HTMLAnchorElement);
    assert.equal(projectCardLink.getAttribute("href"), `/projects/${demoProjectId}/sessions`);
  } finally {
    await React.act(async () => root.unmount());
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});

test("Desktop UpdateBanner and ConnectionsView guide users through check, download, and restart-to-update", async () => {
  const dom = installDom("http://127.0.0.1:3000/settings/connections");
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
    isLocalHost: () => false,
  });

  let currentState: DesktopUpdateState = {
    phase: "up_to_date",
    currentVersion: "0.2.0",
    latestVersion: "0.2.0",
    canAutoInstall: true,
  };
  const listeners = new Set<(state: DesktopUpdateState) => void>();
  let installCalls = 0;

  function emit(next: DesktopUpdateState) {
    currentState = next;
    for (const cb of listeners) cb(next);
  }

  setDesktopUpdaterOverride({
    getState: async () => currentState,
    checkNow: async () => {
      emit({
        phase: "available",
        currentVersion: "0.2.0",
        latestVersion: "0.3.0",
        releaseUrl: "https://github.com/ningyao955/multi-agent-console/releases/tag/v0.3.0",
        canAutoInstall: true,
      });
      return currentState;
    },
    download: async () => {
      emit({
        phase: "downloading",
        currentVersion: "0.2.0",
        latestVersion: "0.3.0",
        downloadPercent: 55,
        canAutoInstall: true,
      });
      emit({
        phase: "downloaded",
        currentVersion: "0.2.0",
        latestVersion: "0.3.0",
        downloadPercent: 100,
        canAutoInstall: true,
      });
      return currentState;
    },
    installNow: async () => {
      installCalls += 1;
      return true;
    },
    openReleasePage: async () => true,
    onStateChange: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  });

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("../console-store");
  const { UpdateBanner } = await import("../../components/shell/update-banner");
  const { ConnectionsView } = await import("../../components/settings/connections-view");

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <UpdateBanner />
            <ConnectionsView />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });

    assert.equal(dom.window.document.querySelector("[data-testid='desktop-update-banner']"), null);
    assert.match(
      dom.window.document.querySelector("[data-testid='app-update-status']")?.textContent ?? "",
      /当前已是最新版本/,
    );

    const checkBtn = dom.window.document.querySelector("[data-testid='check-updates-btn']");
    assert.ok(checkBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      checkBtn.click();
    });

    const banner = dom.window.document.querySelector("[data-testid='desktop-update-banner']");
    assert.ok(banner);
    assert.match(banner.textContent ?? "", /发现新版本 v0\.3\.0/);

    const updateBtn = dom.window.document.querySelector("[data-testid='update-banner-action']");
    assert.ok(updateBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      updateBtn.click();
    });

    const restartBtn = dom.window.document.querySelector("[data-testid='update-banner-restart']");
    assert.ok(restartBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      restartBtn.click();
    });
    assert.equal(installCalls, 1);
  } finally {
    await React.act(async () => root.unmount());
    setDesktopUpdaterOverride(null);
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});

test("Stage 8 delete-project clears all project-scoped state and persists empty project list cleanly", () => {
  const state = baseState();
  const next = applyProjectAction(state, { type: "delete-project", projectId: demoProjectId });

  assert.equal(next.projects.length, 0);
  assert.equal(next.agents.length, 0);
  assert.equal(next.tasks.length, 0);
  assert.equal(next.auths.length, 0);
  assert.equal(next.sessions.length, 0);
  assert.equal(next.messages.length, 0);
  assert.equal(next.selectedSessionId, null);

  const persisted = snapshotForStorage(next);
  const reloaded = coercePersisted(JSON.parse(JSON.stringify(persisted)), snapshotForStorage(state));
  assert.ok(reloaded);
  assert.equal(reloaded.projects.length, 0);
});

test("Stage 8 ProjectList two-step delete removes default demo project and SessionsView renders Grok avatars", async () => {
  const dom = installDom("http://127.0.0.1:3000/projects");
  setProviderTransport(
    async () =>
      new Response(JSON.stringify({ providers: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  setHarnessClientOverride({
    isLocalHost: () => false,
    probe: async () => null,
    loadState: async () => null,
    fetchKeyTails: async () => ({}),
    fetchPending: async () => [],
    subscribeEvents: (_onEvent, onStatus) => {
      onStatus?.("web_only");
      return () => {};
    },
  });

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("../console-store");
  const { ProjectList } = await import("../../components/projects/project-list");
  const { SessionsView } = await import("../../components/sessions/sessions-view");

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    // 1. Verify Grok Bot mascot avatars + dark composer structure in SessionsView
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <SessionsView projectId={demoProjectId} />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });
    const avatars = dom.window.document.querySelectorAll(".grok-role-avatar");
    assert.ok(avatars.length >= 2, "Expected Grok Bot mascot avatars in left roles rail");
    assert.ok(dom.window.document.querySelector(".grok-composer"), "Expected dark composer form");

    // 2. Verify ProjectList two-step delete removes built-in demo project cleanly
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <ProjectList />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });

    const projectLink = dom.window.document.querySelector("a.project-link");
    assert.equal(projectLink?.getAttribute("href"), `/projects/${demoProjectId}/sessions`);

    const delTrigger = dom.window.document.querySelector(`[data-testid='delete-project-${demoProjectId}']`);
    assert.ok(delTrigger instanceof dom.window.HTMLButtonElement);
    assert.match(delTrigger.textContent ?? "", /删除宗门/);

    // First click opens inline confirmation without deleting yet
    await React.act(async () => {
      delTrigger.click();
    });
    assert.ok(dom.window.document.querySelector("a.project-link"), "Project should still exist before confirmation");

    const confirmBtn = dom.window.document.querySelector(
      `[data-testid='confirm-delete-project-${demoProjectId}']`,
    );
    assert.ok(confirmBtn instanceof dom.window.HTMLButtonElement);

    // Second click deletes the project and shows empty state
    await React.act(async () => {
      confirmBtn.click();
    });

    assert.equal(dom.window.document.querySelector("a.project-link"), null);
    assert.match(dom.window.document.body.textContent ?? "", /尚未立宗/);
  } finally {
    dom.window.localStorage.clear();
    await React.act(async () => root.unmount());
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});

test("Stage 9 SuperagentV2Panels renders Budget, Memory, CI Healer, and Sandbox panels in ConnectionsView", async () => {
  const dom = installDom("http://127.0.0.1:3000/settings/connections");
  let memoriesState = [
    {
      id: "mem-1",
      projectId: demoProjectId,
      kind: "rule" as const,
      title: "禁止直推 main",
      content: "所有改动都走 PR 审查后合并",
      tags: ["git"],
      source: "manual" as const,
      createdAt: "2026-12-05T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
      useCount: 2,
    },
  ];
  let savedBudgetTurnLimit = 120_000;
  let savedSandboxMode: "process_hardened" | "docker_container" = "process_hardened";
  let ciPollCalls = 0;

  setProviderTransport(
    async () =>
      new Response(JSON.stringify({ providers: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  setHarnessClientOverride({
    isLocalHost: () => true,
    probe: async () => ({
      ok: true,
      service: "yishitang-harness",
      version: "0.3.0",
      workspaceRoot: "/tmp/ws",
      dataDir: "/home/user/.yishitang",
      activeTurns: 0,
      pendingRequests: 0,
    }),
    loadState: async () => ({ exists: false, state: null, meta: null, dataDir: "/home/user/.yishitang" }),
    fetchKeyTails: async () => ({}),
    fetchPending: async () => [],
    subscribeEvents: (_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    },
    fetchBudgetSnapshot: async (projectId) => ({
      projectId,
      policy: {
        enabled: true,
        maxTokensPerTurn: savedBudgetTurnLimit,
        maxTokensPerTask: 300_000,
        maxTokensPerDay: 1_500_000,
        compactionThresholdTokens: 24_000,
        maxInlineToolChars: 6_000,
      },
      dateKey: "2026-12-05",
      dailyTokensUsed: 4200,
      taskTokensUsed: {},
      compactionCount: 1,
      archivedArtifactsCount: 2,
    }),
    updateBudgetPolicy: async (projectId, patch) => {
      if (patch.maxTokensPerTurn) savedBudgetTurnLimit = patch.maxTokensPerTurn;
      return {
        projectId,
        policy: {
          enabled: patch.enabled ?? true,
          maxTokensPerTurn: savedBudgetTurnLimit,
          maxTokensPerTask: 300_000,
          maxTokensPerDay: 1_500_000,
          compactionThresholdTokens: 24_000,
          maxInlineToolChars: 6_000,
        },
        dateKey: "2026-12-05",
        dailyTokensUsed: 4200,
        taskTokensUsed: {},
        compactionCount: 1,
        archivedArtifactsCount: 2,
      };
    },
    fetchMemories: async () => memoriesState,
    deleteMemory: async (_projectId, entryId) => {
      memoriesState = memoriesState.filter((m) => m.id !== entryId);
      return true;
    },
    fetchCiHealerStatus: async () => ({
      config: {
        enabled: false,
        projectId: demoProjectId,
        repos: ["ningyao955/multi-agent-console"],
        intervalSeconds: 180,
        maxAutoHealAttempts: 2,
        branchAllowlist: [],
      },
      running: false,
      tokenPresent: true,
      totalPolls: ciPollCalls,
      attemptsByBranch: {},
      recentAttempts: [],
    }),
    triggerCiHealerPollNow: async () => {
      ciPollCalls += 1;
      return {
        polledAt: "2026-12-05T04:00:00.000Z",
        reposChecked: 1,
        failedRunsFound: 1,
        healsTriggered: 1,
        escalatedCount: 0,
        errors: [],
        status: {
          config: {
            enabled: false,
            projectId: demoProjectId,
            repos: ["ningyao955/multi-agent-console"],
            intervalSeconds: 180,
            maxAutoHealAttempts: 2,
            branchAllowlist: [],
          },
          running: false,
          tokenPresent: true,
          totalPolls: ciPollCalls,
          attemptsByBranch: { "ningyao955/multi-agent-console:main": 1 },
          recentAttempts: [],
        },
      };
    },
    fetchSandboxStatus: async () => ({
      config: {
        mode: savedSandboxMode,
        dockerImage: "node:22-alpine",
        allowNetwork: false,
        memoryLimitMb: 1024,
        cpuLimit: 2,
        pidsLimit: 128,
        timeoutMs: 30_000,
      },
      docker: { available: true, version: "27.3.1", checkedAt: "2026-12-05T04:00:00.000Z" },
      envAllowlistCount: 26,
    }),
    updateSandboxConfig: async (patch) => {
      if (patch.mode) savedSandboxMode = patch.mode;
      return {
        config: {
          mode: savedSandboxMode,
          dockerImage: patch.dockerImage ?? "node:22-alpine",
          allowNetwork: patch.allowNetwork ?? false,
          memoryLimitMb: patch.memoryLimitMb ?? 1024,
          cpuLimit: 2,
          pidsLimit: 128,
          timeoutMs: 30_000,
        },
        docker: { available: true, version: "27.3.1", checkedAt: "2026-12-05T04:00:00.000Z" },
        envAllowlistCount: 26,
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

    assert.ok(dom.window.document.querySelector("[data-testid='budget-panel']"));
    assert.match(
      dom.window.document.querySelector("[data-testid='budget-status-line']")?.textContent ?? "",
      /已耗用 4200 tokens/,
    );
    assert.ok(dom.window.document.querySelector("[data-testid='memory-list']"));
    assert.match(dom.window.document.body.textContent ?? "", /禁止直推 main/);
    assert.match(
      dom.window.document.querySelector("[data-testid='sandbox-docker-probe']")?.textContent ?? "",
      /可用（v27\.3\.1）/,
    );

    const delMemBtn = dom.window.document.querySelector("[data-testid='memory-delete-mem-1']");
    assert.ok(delMemBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      delMemBtn.click();
    });
    assert.equal(memoriesState.length, 0);

    const ciPollBtn = dom.window.document.querySelector("[data-testid='ci-healer-poll-btn']");
    assert.ok(ciPollBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      ciPollBtn.click();
    });
    assert.equal(ciPollCalls, 1);
    assert.match(
      dom.window.document.querySelector("[data-testid='ci-healer-status-line']")?.textContent ?? "",
      /触发自愈 1/,
    );
  } finally {
    dom.window.localStorage.clear();
    await React.act(async () => root.unmount());
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});

test("Security Audit UI: desktop KeyPanel skips localStorage, full_access requires confirmation + banner, and CLI catalog is gone", async () => {
  // 1. Verify dead CLI catalog options are completely removed from listCatalog() & credentialViews().
  assert.equal(
    listCatalog().some((item) => item.channel === "cli"),
    false,
    "listCatalog() must contain zero CLI entries",
  );
  assert.equal(
    credentialViews().some((item) => item.channel === "cli"),
    false,
    "credentialViews() must contain zero CLI entries",
  );

  // 2. Verify connected desktop KeyPanel writes ONLY to Harness (not localStorage) and checks via Harness.
  const dom = installDom("http://127.0.0.1:3000/settings/connections");
  const savedToHarness: { provider: string; secret: string }[] = [];
  const checkedViaHarness: { provider: string; modelId: string }[] = [];
  let webCheckCalled = false;
  let harnessTails: Record<string, { present: boolean; tail: string | null }> = {};

  setProviderTransport(async (url) => {
    if (url.includes("/api/providers/check")) {
      webCheckCalled = true;
    }
    return new Response(
      JSON.stringify({
        providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({
          provider,
          sharedAvailable: false,
        })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  setHarnessClientOverride({
    isLocalHost: () => true,
    probe: async () => ({
      ok: true,
      service: "yishitang-harness",
      version: "0.3.1",
      workspaceRoot: "/tmp/ws",
      dataDir: "/home/user/.yishitang",
      activeTurns: 0,
      pendingRequests: 0,
    }),
    loadState: async () => ({
      exists: false,
      state: null,
      meta: { schemaVersion: 1, importedLegacyAt: "2026-12-01T00:00:00.000Z" },
      dataDir: "/home/user/.yishitang",
    }),
    fetchKeyTails: async () => ({ ...harnessTails }),
    saveKey: async (provider, secret) => {
      savedToHarness.push({ provider, secret });
      const tail = secret.trim().slice(-4);
      harnessTails = { ...harnessTails, [provider]: { present: true, tail } };
      return { present: true, tail };
    },
    checkProviderModel: async (provider, modelId, now) => {
      checkedViaHarness.push({ provider, modelId });
      return {
        provider,
        modelId,
        channel: "api_key",
        credentialRef: `key:${provider}`,
        availability: "ok",
        checkedAt: now,
        checkError: null,
        keySource: "user",
      };
    },
    fetchPending: async () => [],
    subscribeEvents: (_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    },
    fetchIntakePolicy: async () => null,
    fetchIntakeLog: async () => [],
    fetchIntakeRoutes: async () => [],
    fetchExternalWatchdogStatus: async () => null,
    fetchGitHubPollerStatus: async () => null,
    fetchTaskWorkspaces: async () => [],
    fetchBudgetSnapshot: async () => null,
    fetchMemories: async () => [],
    fetchCiHealerStatus: async () => null,
    fetchSandboxStatus: async () => null,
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
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });

    const input = dom.window.document.querySelector("[data-testid='key-input-openai']");
    assert.ok(input instanceof dom.window.HTMLInputElement);
    const nativeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    await React.act(async () => {
      nativeSetter?.call(input, "sk-desktop-only-encrypted-9988");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const saveBtn = dom.window.document.querySelector("[data-testid='key-save-openai']");
    assert.ok(saveBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      saveBtn.click();
    });

    assert.equal(savedToHarness.length, 1);
    assert.equal(savedToHarness[0]?.provider, "openai");
    assert.equal(
      dom.window.localStorage.getItem(USER_KEYS_STORAGE),
      null,
      "desktop KeyPanel must NOT write plaintext keys to browser localStorage",
    );
    assert.equal(checkedViaHarness.length, 1, "desktop key check must route through local Harness");
    assert.equal(webCheckCalled, false, "desktop key check must not fall back to web /api/providers/check");

    // 2b. Verify fail-closed encryption error from local Harness surfaces clearly without writing localStorage.
    setHarnessClientOverride({
      isLocalHost: () => true,
      probe: async () => ({
        ok: true,
        service: "yishitang-harness",
        version: "0.3.4",
        workspaceRoot: "/tmp/ws",
        dataDir: "/home/user/.yishitang",
        activeTurns: 0,
        pendingRequests: 0,
      }),
      fetchKeyTails: async () => ({ ...harnessTails }),
      saveKey: async () => ({
        present: false,
        tail: null,
        error: "安全拒绝：Windows DPAPI 主密钥加密失败，已拒绝保存密钥（不会退回明文落盘）。",
      }),
      fetchPending: async () => [],
      subscribeEvents: (_onEvent, onStatus) => {
        onStatus?.("connected");
        return () => {};
      },
    });
    const xaiInput = dom.window.document.querySelector("[data-testid='key-input-xai']");
    assert.ok(xaiInput instanceof dom.window.HTMLInputElement);
    await React.act(async () => {
      nativeSetter?.call(xaiInput, "xai-fail-closed-test-5566");
      xaiInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const xaiSaveBtn = dom.window.document.querySelector("[data-testid='key-save-xai']");
    assert.ok(xaiSaveBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      xaiSaveBtn.click();
    });
    assert.match(
      dom.window.document.querySelector("[data-testid='key-save-error-xai']")?.textContent ?? "",
      /拒绝保存密钥/,
    );
    assert.equal(dom.window.localStorage.getItem(USER_KEYS_STORAGE), null);

    // 3. Verify SessionsView gates full_access behind confirmation + renders persistent warning banner.
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <SessionsView projectId={demoProjectId} />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });

    const permSelect = dom.window.document.querySelector("[data-testid='session-permission-select']");
    assert.ok(permSelect instanceof dom.window.HTMLSelectElement);
    assert.notEqual(permSelect.value, "full_access");

    const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value")?.set;
    await React.act(async () => {
      selectSetter?.call(permSelect, "full_access");
      permSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });

    // Must NOT immediately switch to full_access; confirmation dialog must appear first!
    assert.ok(
      dom.window.document.querySelector("[data-testid='full-access-confirm-bar']"),
      "switching to full_access must show explicit confirmation bar",
    );
    assert.equal(
      dom.window.document.querySelector("[data-testid='full-access-warning-banner']"),
      null,
      "warning banner must not appear before confirmation",
    );
    assert.notEqual(permSelect.value, "full_access");

    // Cancelling keeps safe mode.
    const cancelBtn = dom.window.document.querySelector("[data-testid='cancel-full-access-btn']");
    assert.ok(cancelBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      cancelBtn.click();
    });
    assert.equal(dom.window.document.querySelector("[data-testid='full-access-confirm-bar']"), null);
    assert.notEqual(permSelect.value, "full_access");

    // Selecting full_access again and confirming enables full_access and shows persistent banner.
    await React.act(async () => {
      selectSetter?.call(permSelect, "full_access");
      permSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const confirmBtn = dom.window.document.querySelector("[data-testid='confirm-full-access-btn']");
    assert.ok(confirmBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      confirmBtn.click();
    });
    assert.equal(permSelect.value, "full_access");
    assert.ok(
      dom.window.document.querySelector("[data-testid='full-access-warning-banner']"),
      "persistent warning banner must stay visible while in full_access",
    );

    // One-click exit returns to ask mode and clears banner.
    const exitBtn = dom.window.document.querySelector("[data-testid='exit-full-access-btn']");
    assert.ok(exitBtn instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      exitBtn.click();
    });
    assert.equal(permSelect.value, "ask");
    assert.equal(dom.window.document.querySelector("[data-testid='full-access-warning-banner']"), null);
  } finally {
    dom.window.localStorage.clear();
    await React.act(async () => root.unmount());
    setHarnessClientOverride(null);
    setProviderTransport(null);
    dom.window.close();
  }
});
