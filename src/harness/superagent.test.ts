import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { HarnessEvent } from "@/lib/harness/protocol";
import { HarnessRuntime } from "./agent-loop";
import {
  HarnessSupervisor,
  readExternalWatchdogIncidents,
  readExternalWatchdogStatus,
  type SupervisedChild,
} from "./external-watchdog";
import { IntakeManager } from "./intake";
import { createHarnessServer } from "./server";
import { taskWorkspacePath } from "./workspaces";

const TEST_KEY = "sk-stage4-superagent-key-1234";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "yishitang-superagent-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("IntakeManager defaults to observe mode, supports auto mode with envelope, and routes followups directly", async () => {
  await withTempDir(async (dir) => {
    const intake = new IntakeManager(dir);
    const initial = await intake.getPolicy();
    assert.equal(initial.mode, "observe");

    // Ignored author
    const ignored = await intake.processEvent({
      projectId: "proj-1",
      source: "github_issue",
      threadKey: "github:repo#bot-1",
      author: "dependabot[bot]",
      title: "Bump deps",
      body: "Automated PR",
    });
    assert.equal(ignored.decision, "ignore");

    // Observe mode -> would_accept, no route created
    const observed = await intake.processEvent({
      projectId: "proj-1",
      source: "github_issue",
      threadKey: "github:repo#101",
      author: "ningyao955",
      title: "修复导航栏重叠",
      body: "请帮忙检查",
    });
    assert.equal(observed.decision, "would_accept");
    assert.ok(observed.authorizationEnvelope?.reason);
    assert.equal((await intake.listRoutes()).length, 0);

    // Switch to auto mode -> accept + route + authorizationEnvelope
    await intake.updatePolicy({
      mode: "auto",
      policyVersion: "policy-v2",
      triggerKeywords: ["修复"],
    });
    const accepted = await intake.processEvent({
      projectId: "proj-1",
      source: "github_issue",
      threadKey: "github:repo#101",
      author: "ningyao955",
      title: "修复导航栏重叠",
      body: "请帮忙检查",
    });
    assert.equal(accepted.decision, "accept");
    assert.equal(accepted.policyVersion, "policy-v2");
    assert.ok(accepted.route?.taskId);
    assert.ok(accepted.route?.sessionId);
    assert.equal(accepted.authorizationEnvelope?.policyVersion, "policy-v2");

    // Even if policy switches back to observe and restricts keywords, follow-up on same threadKey routes directly!
    await intake.updatePolicy({ mode: "observe", triggerKeywords: ["不存在的关键词"] });
    const followup = await intake.processEvent({
      projectId: "proj-1",
      source: "github_comment",
      threadKey: "github:repo#101",
      author: "ningyao955",
      title: "补充截图说明",
      body: "再看看移动端",
    });
    assert.equal(followup.decision, "followup_direct");
    assert.equal(followup.route?.taskId, accepted.route?.taskId);
    assert.equal(followup.route?.sessionId, accepted.route?.sessionId);
  });
});

test("ask_user_question opens structured options even in full_access and passes choice back to model", async () => {
  await withTempDir(async (dir) => {
    const workspace = path.join(dir, "ws");
    const dataDir = path.join(dir, "data");
    let step = 0;
    let sawSelectedChoice = false;

    const runtime = new HarnessRuntime({
      workspaceRoot: workspace,
      dataDir,
      fetchImpl: async (_url, init) => {
        step += 1;
        if (step === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "q-1",
                        type: "function",
                        function: {
                          name: "ask_user_question",
                          arguments: JSON.stringify({
                            question: "发布目标选哪个？",
                            options: [
                              { id: "opt-dir", label: "绿色目录版" },
                              { id: "opt-nsis", label: "安装包" },
                            ],
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const body = String(init?.body ?? "");
        sawSelectedChoice = body.includes("opt-dir") && body.includes("绿色目录版");
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "好的，按绿色目录版推进。" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const opened: HarnessEvent[] = [];
    runtime.eventLog.subscribe((evt) => {
      if (evt.type === "request.opened") {
        opened.push(evt);
        assert.equal(evt.toolName, "ask_user_question");
        assert.equal(evt.structuredQuestion?.options.length, 2);
        queueMicrotask(() =>
          runtime.resolveRequest(evt.requestId, {
            decision: "approved",
            selectedOptionId: "opt-dir",
            answerText: "绿色目录版",
          }),
        );
      }
    });

    const started = await runtime.startTurn(
      {
        projectId: "proj-q",
        sessionId: "sess-q",
        agent: {
          id: "lead-q",
          name: "宗主",
          role: "协调",
          projectRole: "lead",
          permissionMode: "full_access",
          model: {
            provider: "openai",
            modelId: "gpt-4.1",
            channel: "api_key",
            credentialRef: "key:openai",
          },
        },
        userText: "帮我决定打包形态",
      },
      { keysByProvider: { openai: TEST_KEY } },
    );

    assert.equal(await runtime.waitForTurn(started.turnId), "completed");
    assert.equal(opened.length, 1);
    assert.equal(sawSelectedChoice, true);
  });
});

test("each task runs in its own isolated workspace directory and run_command requires approval even in full_access", async () => {
  await withTempDir(async (dir) => {
    const workspace = path.join(dir, "root-ws");
    const dataDir = path.join(dir, "data");
    let step = 0;

    const runtime = new HarnessRuntime({
      workspaceRoot: workspace,
      dataDir,
      fetchImpl: async () => {
        step += 1;
        if (step === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "w-1",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "task-only.txt", content: "isolated" }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (step === 2) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "cmd-1",
                        type: "function",
                        function: {
                          name: "run_command",
                          arguments: JSON.stringify({ command: 'node -e "console.log(process.cwd())"' }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "隔离区任务完成。" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const approvedTools: string[] = [];
    runtime.eventLog.subscribe((evt) => {
      if (evt.type === "request.opened") {
        approvedTools.push(evt.toolName);
        queueMicrotask(() => runtime.resolveRequest(evt.requestId, { decision: "approved" }));
      }
    });

    const started = await runtime.startTurn(
      {
        projectId: "proj-iso",
        sessionId: "sess-iso",
        taskId: "task-iso-alpha",
        agent: {
          id: "lead-iso",
          name: "宗主",
          role: "协调",
          projectRole: "lead",
          permissionMode: "full_access",
          model: {
            provider: "openai",
            modelId: "gpt-4.1",
            channel: "api_key",
            credentialRef: "key:openai",
          },
        },
        userText: "在独立工作区写文件并执行命令",
      },
      { keysByProvider: { openai: TEST_KEY } },
    );

    assert.equal(await runtime.waitForTurn(started.turnId), "completed");
    // write_file was auto-allowed by full_access, but run_command MUST still ask approval!
    assert.deepEqual(approvedTools, ["run_command"]);

    const isolatedDir = taskWorkspacePath(dataDir, "task-iso-alpha");
    assert.equal(await readFile(path.join(isolatedDir, "task-only.txt"), "utf8"), "isolated");
    assert.equal(existsSync(path.join(workspace, "task-only.txt")), false);
  });
});

test("HarnessSupervisor restarts crashed harness, cancels stalled running turns, and preserves awaiting_approval turns", async () => {
  await withTempDir(async (dir) => {
    const children: { exitCb?: (code: number | null) => void; killed: boolean }[] = [];
    let spawnCount = 0;
    let cancelledTurnId = "";

    const supervisor = new HarnessSupervisor({
      dataDir: dir,
      harnessUrl: "http://127.0.0.1:3999",
      intervalMs: 60_000,
      stallTimeoutMs: 5_000,
      spawnChild: () => {
        spawnCount += 1;
        const state = { exitCb: undefined as ((code: number | null) => void) | undefined, killed: false };
        children.push(state);
        const child: SupervisedChild = {
          pid: 1000 + spawnCount,
          get exitCode() {
            return state.killed ? 1 : null;
          },
          kill: () => {
            state.killed = true;
          },
          onExit: (cb) => {
            state.exitCb = cb;
          },
        };
        return child;
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith("/turns") && (!init?.method || init.method === "GET")) {
          const oldTs = new Date(Date.now() - 20_000).toISOString();
          return new Response(
            JSON.stringify({
              turns: [
                {
                  turnId: "turn-stalled-1",
                  sessionId: "s1",
                  projectId: "p1",
                  agentId: "a1",
                  status: "running",
                  permissionMode: "ask",
                  startedAt: oldTs,
                  updatedAt: oldTs,
                },
                {
                  turnId: "turn-waiting-approval",
                  sessionId: "s2",
                  projectId: "p1",
                  agentId: "a1",
                  status: "awaiting_approval",
                  permissionMode: "ask",
                  startedAt: oldTs,
                  updatedAt: oldTs,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/turns/") && url.endsWith("/cancel")) {
          cancelledTurnId = url;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
    });

    await supervisor.start();
    assert.equal(spawnCount, 1);

    await supervisor.tick();
    assert.match(cancelledTurnId, /turn-stalled-1\/cancel$/);

    // Simulate unexpected process exit -> supervisor restarts harness
    children[0]!.exitCb?.(1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(spawnCount, 2);

    const status = await readExternalWatchdogStatus(dir);
    assert.equal(status.active, true);
    assert.equal(status.restartCount, 1);

    const incidents = await readExternalWatchdogIncidents(dir);
    assert.ok(incidents.some((i) => i.kind === "turn_stalled" && i.turnId === "turn-stalled-1"));
    assert.ok(incidents.some((i) => i.kind === "process_exit"));
    assert.ok(incidents.some((i) => i.kind === "restarted"));

    await supervisor.stop();
  });
});

test("Harness HTTP server exposes /intake/* and /watchdog/status routes", async () => {
  await withTempDir(async (dir) => {
    const handle = await createHarnessServer({
      port: 0,
      workspaceRoot: path.join(dir, "ws"),
      dataDir: dir,
    });
    try {
      const policyRes = await fetch(`${handle.url}/intake/policy`);
      assert.equal(policyRes.status, 200);
      const policyBody = (await policyRes.json()) as { policy: { mode: string } };
      assert.equal(policyBody.policy.mode, "observe");

      const putRes = await fetch(`${handle.url}/intake/policy`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "auto" }),
      });
      assert.equal(putRes.status, 200);

      const evRes = await fetch(`${handle.url}/intake/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-http",
          source: "github_issue",
          threadKey: "github:org/repo#9",
          author: "ningyao955",
          title: "测试 HTTP 接单",
          body: "详情",
        }),
      });
      assert.equal(evRes.status, 200);
      const evBody = (await evRes.json()) as { decision: string };
      assert.equal(evBody.decision, "accept");

      const wdRes = await fetch(`${handle.url}/watchdog/status`);
      assert.equal(wdRes.status, 200);
      const wdBody = (await wdRes.json()) as { status: { state: string } };
      assert.equal(wdBody.status.state, "standalone");
    } finally {
      await handle.close();
    }
  });
});
