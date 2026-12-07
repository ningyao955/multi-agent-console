import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveEffectivePermissionMode, type HarnessEvent } from "@/lib/harness/protocol";
import { HarnessRuntime } from "./agent-loop";
import { callLlmTurn, checkModelWithKey } from "./llm-client";
import { evaluatePermission } from "./permissions";
import { createHarnessServer } from "./server";
import { executeBuiltinTool } from "./tools";

const CANARY_KEY = "sk-canary-9988776655";

async function withTempDirs(fn: (dirs: { workspace: string; dataDir: string }) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "yishitang-harness-"));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  await import("node:fs/promises").then((fs) => fs.mkdir(workspace, { recursive: true }));
  try {
    await fn({ workspace, dataDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("builtin tools handle workspace files, block path traversal, run commands, block SSRF, and call GitHub API", async () => {
  await withTempDirs(async ({ workspace }) => {
    const written = await executeBuiltinTool(
      "write_file",
      { path: "notes/hello.txt", content: "line1\nline2\nline3" },
      { workspaceRoot: workspace },
    );
    assert.equal(written.ok, true);

    const edited = await executeBuiltinTool(
      "edit_file",
      { path: "notes/hello.txt", target: "line2", replacement: "line2-edited" },
      { workspaceRoot: workspace },
    );
    assert.equal(edited.ok, true);

    const read = await executeBuiltinTool(
      "read_file",
      { path: "notes/hello.txt", startLine: 2, endLine: 3 },
      { workspaceRoot: workspace },
    );
    assert.equal(read.ok, true);
    assert.equal(read.output, "line2-edited\nline3");

    const listed = await executeBuiltinTool(
      "list_dir",
      { path: "notes" },
      { workspaceRoot: workspace },
    );
    assert.equal(listed.ok, true);
    assert.match(listed.output, /\[file\] hello\.txt/);

    const escaped = await executeBuiltinTool(
      "read_file",
      { path: "../outside.txt" },
      { workspaceRoot: workspace },
    );
    assert.equal(escaped.ok, false);
    assert.match(escaped.output, /路径越界/);

    const cmd = await executeBuiltinTool(
      "run_command",
      { command: 'node -e "console.log(40 + 2)"' },
      { workspaceRoot: workspace },
    );
    assert.equal(cmd.ok, true);
    assert.match(cmd.output, /42/);

    const ssrf = await executeBuiltinTool(
      "web_fetch",
      { url: "http://127.0.0.1:8080/secret" },
      { workspaceRoot: workspace },
    );
    assert.equal(ssrf.ok, false);
    assert.match(ssrf.output, /阻止/);

    const fetched = await executeBuiltinTool(
      "web_fetch",
      { url: "https://example.com/page" },
      {
        workspaceRoot: workspace,
        fetchImpl: async () =>
          new Response("<html><body><h1>Hello</h1><p>World</p></body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      },
    );
    assert.equal(fetched.ok, true);
    assert.match(fetched.output, /Hello World/);

    let ghHeaders: HeadersInit | undefined;
    let ghUrl = "";
    const gh = await executeBuiltinTool(
      "github_api",
      { endpoint: "/repos/ningyao955/multi-agent-console", method: "GET" },
      {
        workspaceRoot: workspace,
        githubToken: "gho_test_token_1234",
        fetchImpl: async (url, init) => {
          ghUrl = url;
          ghHeaders = init?.headers;
          return new Response(JSON.stringify({ name: "multi-agent-console" }), { status: 200 });
        },
      },
    );
    assert.equal(gh.ok, true);
    assert.equal(ghUrl, "https://api.github.com/repos/ningyao955/multi-agent-console");
    assert.equal((ghHeaders as Record<string, string>).authorization, "Bearer gho_test_token_1234");
    assert.match(gh.output, /multi-agent-console/);
  });
});

test("permission matrix enforces ask / auto_edit / delegate / full_access and session override", () => {
  assert.equal(evaluatePermission("read_file", { path: "a.txt" }, "ask").decision, "allow");
  assert.equal(evaluatePermission("write_file", { path: "a.txt", content: "x" }, "ask").decision, "ask");
  assert.equal(evaluatePermission("write_file", { path: "a.txt", content: "x" }, "auto_edit").decision, "allow");
  assert.equal(evaluatePermission("web_fetch", { url: "https://example.com" }, "auto_edit").decision, "ask");
  assert.equal(evaluatePermission("web_fetch", { url: "https://example.com" }, "delegate").decision, "allow");
  assert.equal(evaluatePermission("run_command", { command: "git status" }, "delegate").decision, "allow");
  assert.equal(evaluatePermission("run_command", { command: "rm -rf /tmp/x" }, "delegate").decision, "ask");
  assert.equal(evaluatePermission("run_command", { command: "git push origin main" }, "delegate").decision, "ask");
  assert.equal(
    evaluatePermission("github_api", { endpoint: "/repos/a/b/issues", method: "POST" }, "delegate").decision,
    "ask",
  );
  assert.equal(
    evaluatePermission("github_api", { endpoint: "/repos/a/b/issues", method: "POST" }, "full_access").decision,
    "allow",
  );
  assert.equal(resolveEffectivePermissionMode("full_access", "ask", "delegate"), "full_access");
  assert.equal(resolveEffectivePermissionMode(undefined, "auto_edit", "delegate"), "delegate");
  assert.equal(resolveEffectivePermissionMode(undefined, "auto_edit", undefined), "auto_edit");
});

test("tool loop handles approval, NDJSON persistence, and keeps API keys out of logs", async () => {
  await withTempDirs(async ({ workspace, dataDir }) => {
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
                        id: "tc-1",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "out.txt", content: "approved-body" }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "已写入 out.txt。" } }],
            usage: { prompt_tokens: 12, completion_tokens: 6 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const events: HarnessEvent[] = [];
    let resolvedViaGate = false;
    runtime.eventLog.subscribe((evt) => {
      events.push(evt);
      if (evt.type === "request.opened") {
        assert.equal(evt.toolName, "write_file");
        assert.equal(evt.risk, "high");
        queueMicrotask(() => {
          resolvedViaGate = true;
          runtime.resolveRequest(evt.requestId, { decision: "approved" });
        });
      }
    });

    const started = await runtime.startTurn(
      {
        projectId: "proj-1",
        sessionId: "sess-approve",
        agent: {
          id: "lead-1",
          name: "宗主",
          role: "协调",
          projectRole: "lead",
          permissionMode: "ask",
          model: {
            provider: "openai",
            modelId: "gpt-4.1",
            channel: "api_key",
            credentialRef: "key:openai",
          },
        },
        userText: "写一个 out.txt",
      },
      { keysByProvider: { openai: CANARY_KEY } },
    );

    const outcome = await runtime.waitForTurn(started.turnId);
    assert.equal(outcome, "completed");
    assert.equal(resolvedViaGate, true);
    assert.equal(await readFile(path.join(workspace, "out.txt"), "utf8"), "approved-body");

    const types = events.map((e) => e.type);
    assert.ok(types.includes("item.started"));
    assert.ok(types.includes("request.opened"));
    assert.ok(types.includes("request.resolved"));
    assert.ok(types.includes("turn.completed"));

    const ndjson = await readFile(runtime.eventLog.sessionFilePath("sess-approve"), "utf8");
    assert.equal(ndjson.includes(CANARY_KEY), false);
    assert.equal(JSON.stringify(events).includes(CANARY_KEY), false);
  });
});

test("Anthropic tool_use rejection stops turn without executing tool, and scope_changed skips tool", async () => {
  await withTempDirs(async ({ workspace, dataDir }) => {
    const runtimeReject = new HarnessRuntime({
      workspaceRoot: workspace,
      dataDir,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            content: [
              {
                type: "tool_use",
                id: "anth-1",
                name: "write_file",
                input: { path: "blocked.txt", content: "should-not-exist" },
              },
            ],
            usage: { input_tokens: 15, output_tokens: 8 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    runtimeReject.eventLog.subscribe((evt) => {
      if (evt.type === "request.opened") {
        queueMicrotask(() => runtimeReject.resolveRequest(evt.requestId, { decision: "rejected" }));
      }
    });

    const rejectTurn = await runtimeReject.startTurn(
      {
        projectId: "proj-1",
        sessionId: "sess-reject",
        agent: {
          id: "lead-1",
          name: "宗主",
          role: "协调",
          projectRole: "lead",
          permissionMode: "ask",
          model: {
            provider: "anthropic",
            modelId: "claude-sonnet",
            channel: "api_key",
            credentialRef: "key:anthropic",
          },
        },
        userText: "写 blocked.txt",
      },
      { keysByProvider: { anthropic: CANARY_KEY } },
    );

    assert.equal(await runtimeReject.waitForTurn(rejectTurn.turnId), "rejected");
    assert.equal(existsSync(path.join(workspace, "blocked.txt")), false);

    // scope_changed case
    let scopeStep = 0;
    let sawScopeNote = false;
    const runtimeScope = new HarnessRuntime({
      workspaceRoot: workspace,
      dataDir,
      fetchImpl: async (_url, init) => {
        scopeStep += 1;
        if (scopeStep === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "tc-scope",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "wrong.txt", content: "nope" }),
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
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { content?: string }[] };
        sawScopeNote = JSON.stringify(body.messages ?? []).includes("只写 notes.md");
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "收到新范围。" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    runtimeScope.eventLog.subscribe((evt) => {
      if (evt.type === "request.opened") {
        queueMicrotask(() =>
          runtimeScope.resolveRequest(evt.requestId, {
            decision: "scope_changed",
            scope: "只写 notes.md",
          }),
        );
      }
    });
    const scopeTurn = await runtimeScope.startTurn(
      {
        projectId: "proj-1",
        sessionId: "sess-scope",
        agent: {
          id: "lead-1",
          name: "宗主",
          role: "协调",
          projectRole: "lead",
          permissionMode: "ask",
          model: {
            provider: "deepseek",
            modelId: "deepseek-flash",
            channel: "api_key",
            credentialRef: "key:deepseek",
          },
        },
        userText: "改文件",
      },
      { keysByProvider: { deepseek: CANARY_KEY } },
    );
    assert.equal(await runtimeScope.waitForTurn(scopeTurn.turnId), "completed");
    assert.equal(existsSync(path.join(workspace, "wrong.txt")), false);
    assert.equal(sawScopeNote, true);
  });
});

test("pauseTurn and resumeTurn suspend and continue execution cleanly", async () => {
  await withTempDirs(async ({ workspace, dataDir }) => {
    let llmCount = 0;
    let releaseFirst!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const runtime = new HarnessRuntime({
      workspaceRoot: workspace,
      dataDir,
      fetchImpl: async () => {
        llmCount += 1;
        if (llmCount === 1) {
          releaseFirst();
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "tc-list",
                        type: "function",
                        function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) },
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
          JSON.stringify({ choices: [{ message: { content: "恢复后完成" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const events: HarnessEvent[] = [];
    let turnId = "";
    runtime.eventLog.subscribe((evt) => {
      events.push(evt);
      if (evt.type === "item.started" && evt.itemKind === "tool_result" && turnId) {
        void runtime.pauseTurn(turnId);
      }
    });

    const started = await runtime.startTurn(
      {
        projectId: "proj-1",
        sessionId: "sess-pause",
        agent: {
          id: "lead-1",
          name: "宗主",
          role: "协调",
          projectRole: "lead",
          permissionMode: "ask",
          model: {
            provider: "openai",
            modelId: "gpt-4.1",
            channel: "api_key",
            credentialRef: "key:openai",
          },
        },
        userText: "列一下目录",
      },
      { keysByProvider: { openai: CANARY_KEY } },
    );
    turnId = started.turnId;
    await firstInFlight;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(llmCount, 1);
    assert.ok(events.some((e) => e.type === "item.started" && e.status === "paused"));

    await runtime.resumeTurn(turnId);
    assert.equal(await runtime.waitForTurn(turnId), "completed");
    assert.equal(llmCount, 2);
    assert.ok(events.some((e) => e.type === "item.started" && e.status === "resumed"));
  });
});

test("Lead delegate_task propagates permissionMode to worker, gates worker tool, and reports to Lead inbox", async () => {
  await withTempDirs(async ({ workspace, dataDir }) => {
    let leadStep = 0;
    let workerStep = 0;
    const runtime = new HarnessRuntime({
      workspaceRoot: workspace,
      dataDir,
      fetchImpl: async (url) => {
        if (url.includes("api.anthropic.com")) {
          workerStep += 1;
          if (workerStep === 1) {
            return new Response(
              JSON.stringify({
                content: [
                  {
                    type: "tool_use",
                    id: "w-write",
                    name: "write_file",
                    input: { path: "worker-artifact.md", content: "# Report\nok" },
                  },
                ],
                usage: { input_tokens: 5, output_tokens: 5 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              content: [{ type: "text", text: "子弟已完成 worker-artifact.md" }],
              usage: { input_tokens: 5, output_tokens: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        leadStep += 1;
        if (leadStep === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "lead-del",
                        type: "function",
                        function: {
                          name: "delegate_task",
                          arguments: JSON.stringify({
                            workerId: "worker-1",
                            goal: "写出产物文件",
                            artifact: "方案",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 8, completion_tokens: 4 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "宗主收悉：子弟已交差。" } }],
            usage: { prompt_tokens: 8, completion_tokens: 4 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const events: HarnessEvent[] = [];
    runtime.eventLog.subscribe((evt) => {
      events.push(evt);
      if (evt.type === "request.opened") {
        assert.equal(evt.agentId, "worker-1");
        assert.equal(evt.toolName, "write_file");
        queueMicrotask(() => runtime.resolveRequest(evt.requestId, { decision: "approved" }));
      }
    });

    await assert.rejects(
      () =>
        runtime.startTurn(
          {
            projectId: "proj-1",
            sessionId: "sess-cli-rej",
            agent: {
              id: "lead-1",
              name: "宗主",
              role: "协调",
              projectRole: "lead",
              model: {
                provider: "claude",
                modelId: "claude-sonnet",
                channel: "cli",
                credentialRef: "cli:claude",
              },
            },
            userText: "测试拒绝 CLI",
          },
          { keysByProvider: {} },
        ),
      /仅支持 HTTP API/,
    );

    const started = await runtime.startTurn(
      {
        projectId: "proj-1",
        sessionId: "sess-lead",
        agent: {
          id: "lead-1",
          name: "宗主",
          role: "协调",
          projectRole: "lead",
          permissionMode: "ask",
          model: {
            provider: "deepseek",
            modelId: "deepseek-flash",
            channel: "api_key",
            credentialRef: "key:deepseek",
          },
        },
        workers: [
          {
            id: "worker-1",
            name: "代码子弟",
            role: "执行",
            duty: "代码",
            projectRole: "worker",
            reportsTo: "lead-1",
            canTalkToUser: false,
            permissionMode: "full_access",
            model: {
              provider: "anthropic",
              modelId: "claude-sonnet",
              channel: "api_key",
              credentialRef: "key:anthropic",
            },
          },
        ],
        userText: "让代码子弟产出 worker-artifact.md",
      },
      { keysByProvider: { deepseek: CANARY_KEY, anthropic: CANARY_KEY } },
    );

    assert.equal(await runtime.waitForTurn(started.turnId), "completed");
    assert.equal(await readFile(path.join(workspace, "worker-artifact.md"), "utf8"), "# Report\nok");
    const reportEvent = events.find(
      (e) => e.type === "item.started" && e.itemKind === "worker_report" && e.sessionId === "sess-lead",
    );
    assert.ok(reportEvent);
  });
});

test("HTTP + SSE server rejects untrusted Origin, streams live events, and replays afterSeq", async () => {
  await withTempDirs(async ({ workspace, dataDir }) => {
    let step = 0;
    const handle = await createHarnessServer({
      port: 0,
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
                        id: "srv-1",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({ path: "sse.txt", content: "via-sse" }),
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
          JSON.stringify({ choices: [{ message: { content: "SSE 完成" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    try {
      const evil = await fetch(`${handle.url}/health`, {
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(evil.status, 403);

      const healthRes = await fetch(`${handle.url}/health`, {
        headers: { Origin: "http://127.0.0.1:3000" },
      });
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { ok: boolean; service: string };
      assert.equal(health.ok, true);
      assert.equal(health.service, "yishitang-harness");

      const sseController = new AbortController();
      const sseRes = await fetch(`${handle.url}/events?sessionId=sess-http`, {
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const received: HarnessEvent[] = [];

      const turnRes = await fetch(`${handle.url}/turns`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Console-Key": CANARY_KEY,
        },
        body: JSON.stringify({
          projectId: "proj-http",
          sessionId: "sess-http",
          agent: {
            id: "lead-http",
            name: "宗主",
            role: "协调",
            projectRole: "lead",
            permissionMode: "ask",
            model: {
              provider: "openai",
              modelId: "gpt-4.1",
              channel: "api_key",
              credentialRef: "key:openai",
            },
          },
          userText: "写 sse.txt",
        }),
      });
      assert.equal(turnRes.status, 202);

      const deadline = Date.now() + 5000;
      let resolved = false;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          const evt = JSON.parse(dataLine.slice(6)) as HarnessEvent;
          received.push(evt);
          if (evt.type === "request.opened" && !resolved) {
            resolved = true;
            const res = await fetch(`${handle.url}/requests/${evt.requestId}/resolve`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ decision: "approved" }),
            });
            assert.equal(res.status, 200);
          }
        }
        if (received.some((e) => e.type === "turn.completed")) break;
      }
      sseController.abort();

      assert.ok(received.some((e) => e.type === "request.opened"));
      assert.ok(received.some((e) => e.type === "request.resolved"));
      assert.ok(received.some((e) => e.type === "turn.completed" && e.outcome === "completed"));
      assert.equal(await readFile(path.join(workspace, "sse.txt"), "utf8"), "via-sse");

      const replayRes = await fetch(`${handle.url}/sessions/sess-http/events?afterSeq=1`);
      assert.equal(replayRes.status, 200);
      const replayBody = (await replayRes.json()) as { events: HarnessEvent[] };
      assert.ok(replayBody.events.length >= 3);
      assert.ok(replayBody.events.every((e) => e.seq > 1));
    } finally {
      await handle.close();
    }
  });
});

test("xAI Grok turns use the OpenAI-compatible chat request and the same error mapping", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const result = await callLlmTurn(
    {
      provider: "xai",
      modelId: "grok-4.7",
      apiKey: CANARY_KEY,
      system: "只在本机批阅写文件",
      messages: [{ role: "user", content: "写 sse.txt" }],
      tools: [
        {
          name: "write_file",
          description: "write a file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      ],
    },
    {
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "call-write",
                      type: "function",
                      function: { name: "write_file", arguments: JSON.stringify({ path: "sse.txt" }) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 3, completion_tokens: 4 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );

  assert.equal(calls[0]?.url, "https://api.x.ai/v1/chat/completions");
  assert.equal(calls[0]?.init?.redirect, "error");
  const headers = calls[0]?.init?.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${CANARY_KEY}`);
  assert.equal(headers["x-api-key"], undefined);
  const body = JSON.parse(String(calls[0]?.init?.body)) as {
    model?: string;
    stream?: boolean;
    tools?: { type?: string; function?: { name?: string } }[];
  };
  assert.equal(body.model, "grok-4.7");
  assert.equal(body.stream, undefined);
  assert.equal(body.tools?.[0]?.type, "function");
  assert.equal(body.tools?.[0]?.function?.name, "write_file");
  assert.equal(result.ok, true);
  assert.equal(result.toolCalls[0]?.name, "write_file");
  assert.deepEqual(result.toolCalls[0]?.arguments, { path: "sse.txt" });
  assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 4 });
  assert.equal(JSON.stringify(result).includes(CANARY_KEY), false);

  const limited = await callLlmTurn(
    {
      provider: "xai",
      modelId: "grok-4.7",
      apiKey: CANARY_KEY,
      system: "s",
      messages: [{ role: "user", content: "u" }],
      tools: [],
    },
    {
      fetchImpl: async () => new Response(JSON.stringify({ error: CANARY_KEY }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "2" },
      }),
    },
  );
  assert.equal(limited.ok, false);
  assert.equal(limited.error?.code, "rate_limited");
  assert.equal(limited.error?.httpStatus, 429);
  assert.equal(limited.error?.retryAfterMs, 2000);
  assert.equal(JSON.stringify(limited).includes(CANARY_KEY), false);

  const listed = await checkModelWithKey("xai", "grok-4.3", CANARY_KEY, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ data: [{ id: "grok-4.7" }, { id: "grok-4.3" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(listed.availability, "ok");
  assert.equal(calls.at(-1)?.url, "https://api.x.ai/v1/models");
  const missing = await checkModelWithKey("xai", "grok-4", CANARY_KEY, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [{ id: "grok-4.7" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.equal(missing.availability, "unverified");
  assert.equal(missing.checkError?.code, "model_not_found");
});
