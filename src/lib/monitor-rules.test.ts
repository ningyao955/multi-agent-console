import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agents,
  auths,
  demoProject,
  messages,
  sessions,
  tasks,
  users,
} from "./fixtures";
import { BLOCKED_PREFIX, PATROL, RECHECK, TRACE_NOTIFY, TRACE_WATCHDOG_DOWN, WATCHDOG, YOU } from "./ui-terms";
import {
  DEFAULT_CHECK_INTERVAL,
  botStatusLine,
  chatSpeakerLabel,
  defaultMonitors,
  joinSentences,
  parseCheckInterval,
} from "./domain/project";
import { registerMonitorTimers } from "./monitor-timers";
import { planDropAgent, planRecheckAgent, planRecover } from "./provider-plans";
import { restoreConsole } from "./restore";
import { driftNeedles, evaluateMonitors } from "./monitors/evaluate";
import { coercePersisted } from "./persist";
import { applyProjectAction, autoScan, type MachineState } from "./project-machine";
import { checkBindingSync, saveApiKey } from "./providers";

function demoState(): MachineState {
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
    monitorResume: {},
    dispatchError: null,
    notice: null,
    selectedSessionId: null,
  };
}

test("default interval is 30 minutes", () => {
  assert.equal(parseCheckInterval(DEFAULT_CHECK_INTERVAL), 30 * 60_000);
  assert.equal(parseCheckInterval("每 2 小时"), 2 * 3_600_000);
  assert.equal(parseCheckInterval("每天"), 24 * 3_600_000);
  assert.equal(parseCheckInterval("未识别"), 30 * 60_000);
  assert.equal(parseCheckInterval("每 0 分钟"), 30 * 60_000);
  assert.equal(parseCheckInterval("每 0 小时"), 30 * 60_000);
  assert.equal(parseCheckInterval("每 48 小时"), 24 * 3_600_000);
  assert.equal(parseCheckInterval("每 2000 分钟"), 24 * 3_600_000);
  assert.ok(parseCheckInterval("每 0 分钟") >= 30 * 60_000);
});

test("timer registration on mount and cleanup on unmount", () => {
  const registered: { ms: number }[] = [];
  const cleared: number[] = [];
  let nextId = 0;
  const ticks: string[] = [];
  const cleanup = registerMonitorTimers(
    [
      { id: "project-demo", checkInterval: DEFAULT_CHECK_INTERVAL },
      { id: "project-slow", checkInterval: "每 2 小时" },
    ],
    (projectId) => ticks.push(projectId),
    (callback, ms) => {
      registered.push({ ms });
      callback();
      return ++nextId;
    },
    (id) => cleared.push(id),
  );
  assert.deepEqual(registered.map((item) => item.ms), [30 * 60_000, 2 * 3_600_000]);
  assert.deepEqual(ticks, ["project-demo", "project-slow"]);
  cleanup();
  assert.deepEqual(cleared, [1, 2]);
});

test("a blocked bot with a live CLI is not described as available", () => {
  const line = botStatusLine({
    runtime: "blocked",
    model: { availability: "ok" },
  });
  assert.equal(line.includes("可用"), false);
  assert.match(line, new RegExp(BLOCKED_PREFIX));
  assert.match(line, new RegExp(RECHECK));
});

test("dropping a bot blocks its running tasks and does not change the model", () => {
  const state = demoState();
  const lead = state.agents.find((agent) => agent.id === "agent-coord");
  assert.ok(lead?.model);
  const plan = planDropAgent(lead, state.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(plan);
  const next = applyProjectAction(state, { type: "apply-availability", ...plan });
  const task = next.tasks.find((item) => item.id === "task-unblock");
  const updated = next.agents.find((agent) => agent.id === "agent-coord");
  assert.equal(task?.status, "blocked");
  assert.equal(updated?.runtime, "blocked");
  assert.equal(updated?.model?.modelId, lead.model.modelId);
  assert.equal(updated?.model?.provider, lead.model.provider);
});

test("a card recheck after a dropped api_key ref does not restore the bot until recovered", () => {
  saveApiKey("anthropic", "sk-ant-monitor-rule-9999");
  const base = demoState();
  const state = {
    ...base,
    agents: base.agents.map((agent) =>
      agent.id === "agent-exec"
        ? {
            ...agent,
            model: {
              provider: "anthropic",
              modelId: "claude-sonnet",
              channel: "api_key" as const,
              credentialRef: "key:anthropic",
              availability: "ok" as const,
              checkedAt: "2026-11-13T00:00:00.000Z",
              checkError: null,
            },
          }
        : agent,
    ),
  };
  const bot = state.agents.find((agent) => agent.id === "agent-exec");
  assert.ok(bot);
  const drill = planDropAgent(bot, state.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(drill);
  const dropped = applyProjectAction(state, { type: "apply-availability", ...drill });
  const down = dropped.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(down?.model?.availability, "missing_key");
  const checked = planRecheckAgent(down!, "2026-11-13T03:01:00.000Z");
  assert.ok(checked);
  assert.notEqual(checked.availability, "ok");
  const rechecked = applyProjectAction(dropped, {
    type: "recover-agent",
    agentId: down!.id,
    ...checked,
  });
  assert.equal(rechecked.agents.find((agent) => agent.id === "agent-exec")?.model?.availability, "missing_key");
  const repaired = planRecover(down!, "2026-11-13T03:02:00.000Z");
  assert.equal(repaired?.availability, "ok");
});

function withEscalation(escalation: "both" | "notify_user" | "notify_lead") {
  const base = demoState();
  return {
    ...base,
    projects: [
      {
        ...demoProject,
        watchdog: { ...demoProject.watchdog, escalation },
      },
    ],
  };
}

for (const escalation of ["notify_user", "notify_lead", "both"] as const) {
  test(`while Watchdog is down (${escalation}), alerts stay on the list and the trace is the monitor`, () => {
    const state = withEscalation(escalation);
    const watchdog = state.agents.find((agent) => agent.id === "agent-watchdog");
    assert.ok(watchdog);
    const plan = planDropAgent(watchdog, state.agents, "2026-11-13T03:00:00.000Z");
    assert.ok(plan);
    const dropped = applyProjectAction(state, { type: "apply-availability", ...plan });
    assert.ok(
      dropped.alerts.some((alert) => alert.ruleType === "error" && alert.subjectId === "agent-watchdog"),
    );
    assert.equal(dropped.watchdogMessages.some((message) => message.from === "watchdog"), false);
    assert.equal(dropped.messages.some((message) => message.authorName === "Watchdog"), false);
    assert.ok(
      dropped.traces.some(
        (trace) => trace.actorId === "monitor" && trace.summary.includes(TRACE_WATCHDOG_DOWN),
      ),
    );
    const sent = applyProjectAction(dropped, {
      type: "watchdog-send",
      projectId: demoProject.id,
      text: "还在吗",
    });
    assert.equal(sent.watchdogMessages.length, dropped.watchdogMessages.length);
    assert.match(sent.notice?.text ?? "", /不能对话/);

    const scanned = applyProjectAction(dropped, {
      type: "scan-quiet",
      projectId: demoProject.id,
    });
    assert.ok(scanned.alerts.length > dropped.alerts.length);
    assert.equal(scanned.watchdogMessages.some((message) => message.from === "watchdog"), false);
    const newAlerts = scanned.alerts.length - dropped.alerts.length;
    const monitorTraces = scanned.traces.filter((trace) => trace.actorId === "monitor").length;
    const droppedMonitorTraces = dropped.traces.filter((trace) => trace.actorId === "monitor").length;
    assert.ok(monitorTraces - droppedMonitorTraces >= newAlerts);
  });
}

test("three refreshes while a worker is down do not add alerts or Watchdog lines", () => {
  const state = demoState();
  for (const id of ["agent-coord", "agent-watchdog", "agent-research", "agent-review"]) {
    const agent = state.agents.find((item) => item.id === id);
    if (agent) planRecover(agent, "2026-11-13T02:00:00.000Z");
  }
  const worker = state.agents.find((agent) => agent.id === "agent-exec");
  assert.ok(worker);
  const plan = planDropAgent(worker, state.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(plan);
  let current = applyProjectAction(state, { type: "apply-availability", ...plan });
  current = applyProjectAction(current, { type: "scan-all-quiet" });
  const alerts = current.alerts.length;
  const chats = current.watchdogMessages.length;
  const watchdogLines = current.traces.filter((trace) => trace.summary.startsWith(TRACE_NOTIFY)).length;
  assert.ok(alerts > 0);
  assert.ok(chats > 0);
  for (let i = 0; i < 3; i += 1) {
    const restored = restoreConsole(current, { ...current, version: 1 });
    current = applyProjectAction(restored, { type: "scan-all-quiet" });
  }
  assert.equal(current.alerts.length, alerts);
  assert.equal(current.watchdogMessages.length, chats);
  assert.equal(
    current.traces.filter((trace) => trace.summary.startsWith(TRACE_NOTIFY)).length,
    watchdogLines,
  );
});

function apiFixtureState(): MachineState {
  saveApiKey("anthropic", "sk-ant-fixture-9999");
  saveApiKey("openai", "sk-openai-fixture-9999");
  const base = demoState();
  return {
    ...base,
    agents: base.agents.map((agent) =>
      agent.id === "agent-exec"
        ? {
            ...agent,
            model: {
              provider: "anthropic",
              modelId: "claude-sonnet",
              channel: "api_key" as const,
              credentialRef: "key:anthropic",
              availability: "ok" as const,
              checkedAt: "2026-11-13T00:00:00.000Z",
              checkError: null,
            },
          }
        : agent.id === "agent-watchdog"
          ? {
              ...agent,
              model: {
                provider: "openai",
                modelId: "gpt-4.1",
                channel: "api_key" as const,
                credentialRef: "key:openai",
                availability: "ok" as const,
                checkedAt: "2026-11-13T00:00:00.000Z",
                checkError: null,
              },
            }
          : agent,
    ),
  };
}

test("drop, recover, and drop again records two error events", () => {
  for (const id of ["agent-exec", "agent-watchdog"] as const) {
    const state = apiFixtureState();
    const bot = state.agents.find((agent) => agent.id === id);
    assert.ok(bot);
    const first = planDropAgent(bot, state.agents, "2026-11-13T03:00:00.000Z");
    assert.ok(first);
    const dropped = applyProjectAction(state, { type: "apply-availability", ...first });
    const eventsAfterDrop = dropped.events.filter((event) => event.subjectId === id && event.ruleType === "error");
    assert.equal(eventsAfterDrop.length, 1);
    const back = planRecover(bot, "2026-11-13T04:00:00.000Z");
    assert.ok(back);
    const recovered = applyProjectAction(dropped, { type: "recover-agent", agentId: id, ...back });
    assert.equal(recovered.agents.find((agent) => agent.id === id)?.runtime, "ready");
    assert.equal(recovered.emittedKeys.includes(`error:agent:${id}`), false);
    const second = planDropAgent(bot, recovered.agents, "2026-11-13T05:00:00.000Z");
    assert.ok(second);
    const droppedAgain = applyProjectAction(recovered, { type: "apply-availability", ...second });
    assert.equal(
      droppedAgain.events.filter((event) => event.subjectId === id && event.ruleType === "error").length,
      2,
    );
    if (id === "agent-watchdog") {
      assert.ok(droppedAgain.traces.filter((trace) => trace.actorId === "monitor" && trace.summary.includes("已掉线")).length >= 2);
    }
  }
});

function clearDrops(state: MachineState) {
  for (const agent of state.agents) planRecover(agent, "2026-11-13T01:00:00.000Z");
}

test("a refresh that restores the dependency but leaves the bot blocked adds nothing", () => {
  const state = apiFixtureState();
  clearDrops(state);
  const worker = state.agents.find((agent) => agent.id === "agent-exec");
  assert.ok(worker);
  const plan = planDropAgent(worker, state.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(plan);
  const dropped = applyProjectAction(state, { type: "apply-availability", ...plan });
  const baseline = applyProjectAction({ ...dropped, notice: null }, { type: "scan-all-quiet" });
  const restoredModelSnapshot = {
    ...baseline,
    version: 1,
    notice: null,
    agents: baseline.agents.map((agent) =>
      agent.id === "agent-exec" && agent.model
        ? { ...agent, model: { ...agent.model, availability: "ok" as const } }
        : agent,
    ),
  };
  const refreshed = restoreConsole({ ...baseline, notice: null }, restoredModelSnapshot);
  const scanned = applyProjectAction(refreshed, { type: "scan-all-quiet" });
  const bot = scanned.agents.find((agent) => agent.id === "agent-exec");
  assert.equal(bot?.model?.availability, "ok");
  assert.equal(bot?.runtime, "blocked");
  assert.equal(scanned.emittedKeys.includes("error:agent:agent-exec"), true);
  assert.equal(scanned.alerts.length, baseline.alerts.length);
  assert.equal(scanned.watchdogMessages.length, baseline.watchdogMessages.length);
  assert.equal(scanned.traces.length, baseline.traces.length);
  assert.equal(scanned.notice, null);
  assert.equal(scanned.alerts.some((alert) => alert.message.includes("（ok）")), false);
});

test("unchanged availability on restore does not block again", () => {
  const state = demoState();
  clearDrops(state);
  const worker = state.agents.find((agent) => agent.id === "agent-exec");
  assert.ok(worker);
  const plan = planDropAgent(worker, state.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(plan);
  const dropped = applyProjectAction({ ...state, notice: null }, { type: "apply-availability", ...plan });
  const refreshed = restoreConsole({ ...dropped, notice: null }, { ...dropped, version: 1, notice: null });
  assert.equal(refreshed.notice, null);
  assert.equal(refreshed.alerts.length, dropped.alerts.length);
});

test("no recovery trace when the error monitor is off", () => {
  const base = demoState();
  const project = {
    ...demoProject,
    monitors: demoProject.monitors.map((monitor) =>
      monitor.type === "error" ? { ...monitor, enabled: false } : monitor,
    ),
  };
  const state = { ...base, projects: [project] };
  const watchdog = state.agents.find((agent) => agent.id === "agent-watchdog");
  assert.ok(watchdog);
  const down = planDropAgent(watchdog, state.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(down);
  const dropped = applyProjectAction(state, { type: "apply-availability", ...down });
  assert.equal(dropped.events.some((event) => event.subjectId === "agent-watchdog"), false);
  const back = planRecover(watchdog, "2026-11-13T04:00:00.000Z");
  assert.ok(back);
  const recovered = applyProjectAction(dropped, { type: "recover-agent", agentId: watchdog.id, ...back });
  assert.equal(recovered.traces.some((trace) => trace.summary.includes("已恢复")), false);

  const off = {
    ...demoState(),
    projects: [{ ...demoProject, watchdog: { ...demoProject.watchdog, enabled: false } }],
  };
  const offBot = off.agents.find((agent) => agent.id === "agent-watchdog");
  assert.ok(offBot);
  const offDown = planDropAgent(offBot, off.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(offDown);
  const offDropped = applyProjectAction(off, { type: "apply-availability", ...offDown });
  const offBack = planRecover(offBot, "2026-11-13T04:00:00.000Z");
  assert.ok(offBack);
  const offRecovered = applyProjectAction(offDropped, {
    type: "recover-agent",
    agentId: offBot.id,
    ...offBack,
  });
  assert.equal(offRecovered.traces.some((trace) => trace.summary.includes("已恢复")), false);
});

test("a recovered bot with a legacy key emits on the next drop", () => {
  const state = demoState();
  clearDrops(state);
  const worker = state.agents.find((agent) => agent.id === "agent-exec");
  assert.ok(worker);
  const carrying = {
    ...state,
    emittedKeys: ["error:agent:agent-exec:missing_cli:2026-11-13T03:00:00.000Z"],
  };
  const upgraded = restoreConsole(carrying, { ...carrying, version: 1 });
  assert.equal(upgraded.agents.find((agent) => agent.id === "agent-exec")?.runtime, "ready");
  assert.equal(upgraded.agents.find((agent) => agent.id === "agent-exec")?.model?.availability, "ok");
  assert.equal(upgraded.emittedKeys.includes("error:agent:agent-exec"), false);
  const plan = planDropAgent(worker, upgraded.agents, "2026-11-13T05:00:00.000Z");
  assert.ok(plan);
  const dropped = applyProjectAction(upgraded, { type: "apply-availability", ...plan });
  assert.equal(
    dropped.events.filter((event) => event.subjectId === "agent-exec" && event.ruleType === "error").length,
    1,
  );

  const stillBlocked = {
    ...state,
    agents: state.agents.map((agent) =>
      agent.id === "agent-exec" ? { ...agent, runtime: "blocked" as const } : agent,
    ),
    emittedKeys: ["error:agent:agent-exec:ok:2026-11-13T03:00:00.000Z"],
  };
  const kept = restoreConsole(stillBlocked, { ...stillBlocked, version: 1 });
  assert.equal(kept.agents.find((agent) => agent.id === "agent-exec")?.runtime, "blocked");
  assert.equal(kept.emittedKeys.includes("error:agent:agent-exec"), true);
});

test("old timestamped dedupe keys collapse to one key per bot", () => {
  const fallback = demoState();
  const stored = coercePersisted(
    {
      version: 1,
      emittedKeys: [
        "error:agent:agent-exec:missing_cli:2026-11-13T03:00:00.000Z",
        "error:agent:agent-exec:ok",
        "progress:task-unblock:2",
      ],
    },
    fallback,
  );
  assert.ok(stored);
  assert.deepEqual(stored?.emittedKeys.filter((key) => key.startsWith("error:agent:agent-exec")), [
    "error:agent:agent-exec",
  ]);
  assert.ok(stored?.emittedKeys.includes("progress:task-unblock:2"));
});

test("Watchdog recovery is recorded by the monitor", () => {
  const state = apiFixtureState();
  const watchdog = state.agents.find((agent) => agent.id === "agent-watchdog");
  assert.ok(watchdog);
  const down = planDropAgent(watchdog, state.agents, "2026-11-13T03:00:00.000Z");
  assert.ok(down);
  const dropped = applyProjectAction(state, { type: "apply-availability", ...down });
  const back = planRecover(watchdog, "2026-11-13T04:00:00.000Z");
  assert.ok(back);
  const restored = applyProjectAction(dropped, {
    type: "recover-agent",
    agentId: watchdog.id,
    ...back,
  });
  assert.equal(restored.agents.find((agent) => agent.id === watchdog.id)?.runtime, "ready");
  assert.ok(
    restored.traces.some((trace) => trace.actorId === "monitor" && trace.summary.includes("已恢复")),
  );
});

test("legacy monitor chat rows are not shown as Watchdog", () => {
  assert.equal(chatSpeakerLabel("monitor"), PATROL);
  assert.equal(chatSpeakerLabel("user"), YOU);
  assert.equal(chatSpeakerLabel("watchdog"), WATCHDOG);
});

test("Watchdog status copy does not say it can take a task or double the period", () => {
  const status = botStatusLine(
    { runtime: "blocked", model: { availability: "ok" } },
    { forWatchdog: true },
  );
  assert.equal(status.includes("派单"), false);
  assert.equal(status.includes("可用"), false);
  const sentence = joinSentences(
    `claude / claude-sonnet（本机 CLI） · ${status}`,
    "只谈进度、异常和偏航，不派单、不审批。",
  );
  assert.equal(sentence.includes("。。"), false);
  assert.match(sentence, /才能对话。只谈进度/);
});

test("drift needles split on commas, semicolons, and newlines", () => {
  assert.deepEqual(driftNeedles("不承诺上线日期；不改预算，不外发\n不写结论; keep"), [
    "不承诺上线日期",
    "不改预算",
    "不外发",
    "不写结论",
    "keep",
  ]);
});

test("a report that hits one 不做什么 item raises drift", () => {
  const project = demoProject;
  const task = {
    ...tasks[0]!,
    id: "task-split",
    projectId: project.id,
    status: "active" as const,
    outOfScope: "不承诺上线日期；不改预算",
    driftMarked: false,
  };
  const findings = evaluateMonitors(project, {
    tasks: [task],
    auths: [],
    agents,
    sessions: [{ id: "s-split", taskId: task.id }],
    messages: [
      {
        id: "m-split",
        sessionId: "s-split",
        kind: "note",
        role: "执行",
        authorName: "执行 Agent",
        at: "2026-11-13T00:00:00.000Z",
        body: "这次只提到不改预算。",
      },
    ],
    faults: [],
    ciFailures: [],
    usage: 0,
    now: "2026-11-13T02:00:00.000Z",
  });
  const drift = findings.filter((finding) => finding.type === "drift");
  assert.equal(drift.length, 1);
  assert.match(drift[0]!.message, /不改预算/);
  assert.doesNotMatch(drift[0]!.message, /不承诺上线日期/);
});

test("opening the demo data without a button produces the five overdue alerts", () => {
  const scanned = applyProjectAction(demoState(), { type: "scan-all-quiet" });
  const alerts = scanned.alerts.filter((alert) => alert.projectId === demoProject.id);
  assert.equal(alerts.length, 5);
  assert.equal(alerts.filter((alert) => alert.ruleType === "progress").length, 1);
  assert.equal(alerts.filter((alert) => alert.ruleType === "auth_pending").length, 3);
  assert.equal(alerts.filter((alert) => alert.ruleType === "outbound").length, 1);
});

test("a new overdue approval and a new report run a check without a button", () => {
  const prev = demoState();
  const auth = {
    ...auths[0]!,
    id: "auth-event",
    projectId: demoProject.id,
    state: "pending" as const,
    actionType: "other" as const,
    createdAt: "2026-11-01T00:00:00.000Z",
  };
  const afterAuth = autoScan(prev, { ...prev, auths: [auth, ...prev.auths] });
  assert.ok(
    afterAuth.events.some((event) => event.ruleType === "auth_pending" && event.subjectId === "auth-event"),
  );

  const task = {
    ...tasks[0]!,
    id: "task-event-report",
    projectId: demoProject.id,
    status: "active" as const,
    outOfScope: "不外发",
    driftMarked: false,
    lastReportAt: "2026-11-13T00:00:00.000Z",
  };
  const scanned = autoScan(prev, {
    ...prev,
    tasks: [task, ...prev.tasks],
    sessions: [
      {
        id: "session-event-report",
        title: "回报",
        taskId: task.id,
        projectId: demoProject.id,
        updatedAt: "2026-11-13T01:00:00.000Z",
        unread: false,
        preview: "",
      },
      ...prev.sessions,
    ],
    messages: [
      ...prev.messages,
      {
        id: "msg-event-report",
        sessionId: "session-event-report",
        kind: "report" as const,
        role: "执行" as const,
        authorName: "执行 Agent",
        at: "2026-11-13T01:00:00.000Z",
        conclusion: "正文里写了不外发。",
        points: [],
        source: { label: "构造回报" },
      },
    ],
  });
  assert.ok(
    scanned.events.some((event) => event.ruleType === "drift" && event.subjectId === task.id),
  );
});

test("storage falls back per field and a refresh does not recheck api_key upstream", () => {
  const fallback = demoState();
  assert.equal(coercePersisted({}, fallback), null);
  assert.equal(coercePersisted(null, fallback), null);
  const partial = coercePersisted({ version: 1, projects: null, tasks: null }, fallback);
  assert.ok(partial);
  assert.equal(partial?.projects.length, fallback.projects.length);
  assert.equal(partial?.tasks.length, fallback.tasks.length);

  const now = "2026-11-13T00:00:00.000Z";
  const binding = {
    ...checkBindingSync(
      { provider: "openai", modelId: "gpt-4.1", channel: "api_key", credentialRef: "key:openai" },
      now,
    ),
    availability: "ok" as const,
    checkError: null,
  };
  const created = applyProjectAction(demoState(), {
    type: "create-project",
    input: {
      projectId: "p-refresh",
      name: "刷新",
      goal: "刷新后先不连上游",
      ownerUserId: "user-duty",
      lead: { name: "负责人", duty: "负责", model: binding },
      workers: [],
      watchdogEnabled: false,
      watchdogModel: binding,
      checkInterval: DEFAULT_CHECK_INTERVAL,
      escalation: "both",
      monitors: defaultMonitors(),
      resume: {},
    },
  });
  const restored = restoreConsole({ ...demoState(), callFailures: { "keep-me": 2 } }, { ...created, version: 1 });
  const project = restored.projects.find((item) => item.id === "p-refresh");
  const lead = restored.agents.find((agent) => agent.id === project?.leadAgentId);
  assert.equal(lead?.model?.availability, "ok");
  assert.equal(lead?.model?.modelId, "gpt-4.1");
  assert.equal(restored.callFailures?.["keep-me"], undefined);
  assert.equal(restored.tasks.every((task) => task.modelRun == null), true);
});

test("Watchdog off produces no events", () => {
  const state = demoState();
  const project = {
    ...demoProject,
    watchdog: { ...demoProject.watchdog, enabled: false },
    monitors: demoProject.monitors.map((monitor) => ({ ...monitor, enabled: false })),
  };
  const scanned = applyProjectAction(
    { ...state, projects: [project] },
    { type: "scan-all-quiet" },
  );
  assert.equal(scanned.events.length, 0);
  assert.equal(scanned.alerts.length, 0);
});
