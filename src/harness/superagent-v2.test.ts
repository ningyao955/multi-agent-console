import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { HarnessAgentSpec, HarnessWorkerSpec } from "@/lib/harness/protocol";
import { HarnessRuntime } from "./agent-loop";
import { CiHealer } from "./ci-healer";
import {
  archiveLargeToolOutput,
  compactLoopMessages,
  estimateLoopMessagesTokens,
} from "./compaction";
import { DagScheduler, mergeDagBranches, validateDagPlan } from "./dag-scheduler";
import type { FetchLike, LoopMessage } from "./llm-client";
import { MemoryStore } from "./memory";
import { evaluatePermission } from "./permissions";
import {
  buildDockerRunArgs,
  buildSanitizedEnv,
  DEFAULT_SANDBOX_CONFIG,
  executeSandboxedCommand,
  probeDockerSandbox,
} from "./sandbox";
import { createHarnessServer } from "./server";
import { LocalKeyStore } from "./storage";
import { listTaskWorkspaces, prepareTaskWorkspace, runGitWithLockRetry } from "./workspaces";

const LEAD_AGENT: HarnessAgentSpec = {
  id: "agent-lead",
  name: "宗主",
  role: "协调",
  duty: "统筹协调",
  projectRole: "lead",
  canTalkToUser: true,
  permissionMode: "delegate",
  model: {
    provider: "openai",
    modelId: "gpt-4o-mini",
    channel: "api_key",
    credentialRef: "openai-key",
  },
};

const WORKER_A: HarnessWorkerSpec = {
  id: "worker-a",
  name: "前端子弟",
  role: "执行",
  duty: "前端开发",
  projectRole: "worker",
  reportsTo: "agent-lead",
  canTalkToUser: false,
  permissionMode: "auto_edit",
  model: {
    provider: "openai",
    modelId: "gpt-4o-mini",
    channel: "api_key",
    credentialRef: "openai-key",
  },
};

const WORKER_B: HarnessWorkerSpec = {
  id: "worker-b",
  name: "后端子弟",
  role: "执行",
  duty: "后端开发",
  projectRole: "worker",
  reportsTo: "agent-lead",
  canTalkToUser: false,
  permissionMode: "auto_edit",
  model: {
    provider: "openai",
    modelId: "gpt-4o-mini",
    channel: "api_key",
    credentialRef: "openai-key",
  },
};

function openaiJsonResponse(
  message: { content?: string; tool_calls?: { id: string; name: string; arguments: Record<string, unknown> }[] },
  usage = { prompt_tokens: 120, completion_tokens: 40 },
) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: message.content ?? "",
            ...(message.tool_calls
              ? {
                  tool_calls: message.tool_calls.map((tc) => ({
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  })),
                }
              : {}),
          },
        },
      ],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function waitForPendingRequest(
  runtime: HarnessRuntime,
  toolName?: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = runtime
      .listPendingRequests()
      .find((item) => !toolName || item.toolName === toolName);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for pending request (${toolName ?? "any"})`);
}

function initTempGitRepo(dir: string) {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
}

test("Budget hard circuit-breaker pauses before exceeding turn limit, allows +50% override, and halts on abort", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-budget-"));
  const wsDir = path.join(tmpDir, "ws");
  const dataDir = path.join(tmpDir, "data");
  await writeFile(path.join(tmpDir, "placeholder"), "ok", "utf8");
  await rm(path.join(tmpDir, "placeholder"));
  await import("node:fs/promises").then((fs) => fs.mkdir(wsDir, { recursive: true }));

  let llmCalls = 0;
  const stubFetch: FetchLike = async () => {
    llmCalls += 1;
    if (llmCalls === 1) {
      return openaiJsonResponse(
        {
          tool_calls: [{ id: "tc-1", name: "list_dir", arguments: { path: "." } }],
        },
        { prompt_tokens: 900, completion_tokens: 300 }, // 1200 tokens > 1000 turn limit
      );
    }
    return openaiJsonResponse({ content: "预算追加后已完成任务。" }, { prompt_tokens: 100, completion_tokens: 50 });
  };

  try {
    const runtime = new HarnessRuntime({
      workspaceRoot: wsDir,
      dataDir,
      fetchImpl: stubFetch,
    });
    await runtime.budget.updatePolicy("proj-b", {
      enabled: true,
      maxTokensPerTurn: 1_000,
      maxTokensPerTask: 50_000,
      maxTokensPerDay: 100_000,
    });

    const started = await runtime.startTurn(
      {
        projectId: "proj-b",
        sessionId: "sess-b1",
        agent: LEAD_AGENT,
        userText: "检查工作区目录",
      },
      { keysByProvider: { openai: "sk-test-budget-1234567890" } },
    );

    const req = await waitForPendingRequest(runtime, "budget_override");
    assert.equal(llmCalls, 1, "Second LLM call must be blocked BEFORE upstream request");
    assert.equal(req.structuredQuestion?.options.some((o) => o.id === "raise_50"), true);

    runtime.resolveRequest(req.requestId, {
      decision: "approved",
      selectedOptionId: "raise_50",
    });

    const outcome = await runtime.waitForTurn(started.turnId);
    assert.equal(outcome, "completed");
    assert.equal(llmCalls, 2);

    const snap = await runtime.budget.getSnapshot("proj-b");
    assert.equal(snap.dailyTokensUsed, 1350);

    // Second turn: exceed daily cap immediately and reject -> ZERO LLM calls!
    const callsBefore = llmCalls;
    await runtime.budget.updatePolicy("proj-b", { maxTokensPerDay: 1_000 });
    const started2 = await runtime.startTurn(
      {
        projectId: "proj-b",
        sessionId: "sess-b2",
        agent: LEAD_AGENT,
        userText: "再次运行",
      },
      { keysByProvider: { openai: "sk-test-budget-1234567890" } },
    );
    const req2 = await waitForPendingRequest(runtime, "budget_override");
    runtime.resolveRequest(req2.requestId, {
      decision: "approved",
      selectedOptionId: "abort",
    });
    const outcome2 = await runtime.waitForTurn(started2.turnId);
    assert.equal(outcome2, "rejected");
    assert.equal(llmCalls, callsBefore, "Aborted budget gate must make zero upstream calls");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Large tool output archiving redacts secrets to artifacts/ and context compaction shrinks history", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-compact-"));
  try {
    const secret = "sk-super-secret-value-999999";
    const giantOutput = `HEAD_MARKER ${secret}\n${"line of verbose test log output\n".repeat(400)}TAIL_MARKER`;
    const archived = await archiveLargeToolOutput({
      dataDir: tmpDir,
      projectId: "proj-c",
      turnId: "turn-1",
      step: 2,
      toolName: "run_command",
      output: giantOutput,
      maxInlineChars: 1_000,
      secrets: [secret],
    });

    assert.equal(archived.archived, true);
    assert.ok(archived.artifactPath);
    assert.equal(archived.inlineContent.includes(secret), false);
    assert.match(archived.inlineContent, /HEAD_MARKER/);
    assert.match(archived.inlineContent, /TAIL_MARKER/);
    assert.match(archived.inlineContent, /已归档至/);

    const onDisk = await readFile(archived.artifactPath!, "utf8");
    assert.equal(onDisk.includes(secret), false, "Archived artifact must redact known secrets");
    assert.equal(onDisk.includes("[REDACTED]"), true);

    const longHistory: LoopMessage[] = [
      { role: "user", content: "最初目标：完成模块重构并跑通测试" },
      ...Array.from({ length: 12 }, (_, idx): LoopMessage => ({
        role: idx % 2 === 0 ? "assistant" : "user",
        content: `第 ${idx + 1} 轮讨论内容：${"细节记录 ".repeat(180)}`,
      })),
    ];
    const before = estimateLoopMessagesTokens("系统提示词", longHistory);
    const compacted = compactLoopMessages({
      systemPrompt: "系统提示词",
      messages: longHistory,
      thresholdTokens: Math.floor(before * 0.4),
      keepRecent: 4,
    });
    assert.equal(compacted.compacted, true);
    assert.ok(compacted.afterTokens < compacted.beforeTokens);
    assert.equal(compacted.messages[0]?.content, "最初目标：完成模块重构并跑通测试");
    assert.match(compacted.messages[1]?.content ?? "", /<compacted_context_summary>/);
    assert.equal(compacted.messages.length, 6);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Long-term MemoryStore redacts secrets, auto-distills approval scope changes, and injects Top-K into turns", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-mem-"));
  const wsDir = path.join(tmpDir, "ws");
  const dataDir = path.join(tmpDir, "data");
  await import("node:fs/promises").then((fs) => fs.mkdir(wsDir, { recursive: true }));

  try {
    const store = new MemoryStore(dataDir);
    const added = await store.add(
      "proj-m",
      {
        kind: "rule",
        title: "提交代码规范",
        content: "永远不要直接推 main 分支，且不得泄露 sk-leaked-secret-1234567890",
        tags: ["git", "pr"],
      },
      ["sk-leaked-secret-1234567890"],
    );
    assert.equal(added.content.includes("sk-leaked-secret"), false);
    assert.equal(added.content.includes("[REDACTED]"), true);

    const capturedSystems: string[] = [];
    let callNum = 0;
    const stubFetch: FetchLike = async (_url, init) => {
      callNum += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string; content: string }[] };
      const sys = body.messages?.find((m) => m.role === "system")?.content ?? "";
      capturedSystems.push(sys);
      if (callNum === 1) {
        return openaiJsonResponse({
          tool_calls: [{ id: "tc-w1", name: "write_file", arguments: { path: "note.txt", content: "hi" } }],
        });
      }
      return openaiJsonResponse({ content: "已按新范围调整。" });
    };

    const runtime = new HarnessRuntime({
      workspaceRoot: wsDir,
      dataDir,
      fetchImpl: stubFetch,
    });

    const askLead: HarnessAgentSpec = { ...LEAD_AGENT, permissionMode: "ask" };
    const started = await runtime.startTurn(
      {
        projectId: "proj-m",
        sessionId: "sess-m1",
        agent: askLead,
        userText: "帮我处理一下 git pr 代码规范",
      },
      { keysByProvider: { openai: "sk-test-memory-1234567890" } },
    );

    const req = await waitForPendingRequest(runtime, "write_file");
    runtime.resolveRequest(req.requestId, {
      decision: "scope_changed",
      scope: "只允许修改 docs/ 目录下的文件，不要动根目录",
    });

    const outcome = await runtime.waitForTurn(started.turnId);
    assert.equal(outcome, "completed");

    // Verify initial memory was injected into system prompt
    assert.match(capturedSystems[0] ?? "", /【宗门长期记忆与既有规矩/);
    assert.match(capturedSystems[0] ?? "", /提交代码规范/);

    // Verify scope_changed automatically distilled a new rule into MemoryStore
    const allMemories = await runtime.memory.list("proj-m");
    assert.equal(allMemories.length, 2);
    const distilled = allMemories.find((m) => m.source === "auto_approval_feedback");
    assert.ok(distilled);
    assert.match(distilled.content, /只允许修改 docs\/ 目录/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Parallel DAG scheduler rejects cycles, runs independent nodes concurrently, merges worktrees, and detects conflicts cleanly", async () => {
  const cycleCheck = validateDagPlan([
    { id: "a", title: "A", workerId: "w1", goal: "g1", dependsOn: ["b"] },
    { id: "b", title: "B", workerId: "w2", goal: "g2", dependsOn: ["a"] },
  ]);
  assert.equal(cycleCheck.ok, false);
  assert.match(cycleCheck.error ?? "", /循环依赖/);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-dag-"));
  const repoDir = path.join(tmpDir, "repo");
  const dataDir = path.join(tmpDir, "data");
  await import("node:fs/promises").then((fs) => fs.mkdir(repoDir, { recursive: true }));

  try {
    initTempGitRepo(repoDir);
    await writeFile(path.join(repoDir, "README.md"), "# base\n", "utf8");
    await writeFile(path.join(repoDir, "shared.txt"), "line1=base\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });

    const scheduler = new DagScheduler({ dataDir, workspaceRoot: repoDir });
    let activeNow = 0;
    let peakConcurrency = 0;
    let downstreamSaw: Record<string, string> = {};
    let releaseBarrier!: () => void;
    const bothEnteredBarrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const run = await scheduler.executePlan(
      {
        projectId: "proj-dag",
        sessionId: "sess-dag",
        title: "并行功能开发",
        maxConcurrency: 2,
        autoMerge: true,
        nodes: [
          { id: "fe", title: "前端组件", workerId: WORKER_A.id, goal: "写 frontend.txt" },
          { id: "be", title: "后端接口", workerId: WORKER_B.id, goal: "写 backend.txt" },
          {
            id: "qa",
            title: "联调汇总",
            workerId: WORKER_A.id,
            goal: "汇总前后端成果",
            dependsOn: ["fe", "be"],
          },
        ],
      },
      async ({ node, workspaceDir, upstreamOutputs }) => {
        activeNow += 1;
        if (activeNow > peakConcurrency) peakConcurrency = activeNow;
        if (node.id === "fe" || node.id === "be") {
          if (activeNow >= 2) {
            releaseBarrier();
          } else {
            await Promise.race([
              bothEnteredBarrier,
              new Promise((r) => setTimeout(r, 5_000)),
            ]);
          }
          const fname = node.id === "fe" ? "frontend.txt" : "backend.txt";
          await writeFile(path.join(workspaceDir, fname), `from-${node.id}\n`, "utf8");
          const addRes = await runGitWithLockRetry(workspaceDir, ["add", fname]);
          assert.equal(addRes.ok, true, `git add failed for ${node.id}: ${addRes.stderr}`);
          const commitRes = await runGitWithLockRetry(workspaceDir, ["commit", "-m", `feat: ${node.id}`]);
          assert.equal(commitRes.ok, true, `git commit failed for ${node.id}: ${commitRes.stderr}`);
        } else {
          downstreamSaw = { ...upstreamOutputs };
        }

        activeNow -= 1;
        return { ok: true, output: `done-${node.id}`, workerName: node.workerId };
      },
    );

    assert.equal(run.status, "completed");
    assert.equal(peakConcurrency, 2, "fe and be should run in parallel");
    assert.deepEqual(downstreamSaw, { fe: "done-fe", be: "done-be" });
    assert.equal(run.mergeResult?.attempted, true);
    assert.equal(run.mergeResult?.ok, true);
    assert.ok(run.mergeResult?.integrationWorkspaceDir);
    const mergedFe = await readFile(path.join(run.mergeResult!.integrationWorkspaceDir!, "frontend.txt"), "utf8");
    const mergedBe = await readFile(path.join(run.mergeResult!.integrationWorkspaceDir!, "backend.txt"), "utf8");
    assert.match(mergedFe, /from-fe/);
    assert.match(mergedBe, /from-be/);

    // Verify 4-way concurrent worktree creation on the same git repo never fails on .git lock contention
    const parallelWorkspaces = await Promise.all(
      ["p1", "p2", "p3", "p4"].map((id) =>
        prepareTaskWorkspace({
          dataDir,
          taskId: `stress-${id}`,
          sourceWorkspaceRoot: repoDir,
        }),
      ),
    );
    for (const ws of parallelWorkspaces) {
      assert.equal(ws.mode, "git_worktree", `concurrent worktree ${ws.taskId} must not degrade to plain directory`);
      assert.ok(ws.branchName);
    }
    const indexedWorkspaces = await listTaskWorkspaces(dataDir);
    for (const id of ["p1", "p2", "p3", "p4"]) {
      assert.ok(
        indexedWorkspaces.some((w) => w.taskId === `stress-${id}`),
        `workspace index must preserve stress-${id} without lost concurrent writes`,
      );
    }

    // Verify clean conflict detection and abort when two branches touch the same line
    const conflictRun = await scheduler.executePlan(
      {
        projectId: "proj-dag",
        sessionId: "sess-dag-conflict",
        title: "冲突测试",
        maxConcurrency: 2,
        autoMerge: false,
        nodes: [
          { id: "c1", title: "改法1", workerId: WORKER_A.id, goal: "改 shared.txt" },
          { id: "c2", title: "改法2", workerId: WORKER_B.id, goal: "改 shared.txt" },
        ],
      },
      async ({ node, workspaceDir }) => {
        await writeFile(path.join(workspaceDir, "shared.txt"), `line1=${node.id}\n`, "utf8");
        const addRes = await runGitWithLockRetry(workspaceDir, ["add", "shared.txt"]);
        assert.equal(addRes.ok, true, `git add failed for ${node.id}: ${addRes.stderr}`);
        const commitRes = await runGitWithLockRetry(workspaceDir, ["commit", "-m", `change ${node.id}`]);
        assert.equal(commitRes.ok, true, `git commit failed for ${node.id}: ${commitRes.stderr}`);
        return { ok: true, output: node.id };
      },
    );
    const conflictMerge = await mergeDagBranches({
      dataDir,
      dagId: "conflict-case",
      repoRoot: repoDir,
      branches: conflictRun.nodes.map((n) => n.workspaceBranch!).filter(Boolean),
    });
    assert.equal(conflictMerge.attempted, true);
    assert.equal(conflictMerge.ok, false);
    assert.ok(conflictMerge.conflictFiles?.includes("shared.txt"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test("CiHealer polls failed GitHub Actions runs, caps retries at maxAutoHealAttempts, and escalates cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-ciheal-"));
  const dataDir = path.join(tmpDir, "data");
  const keyStore = new LocalKeyStore(dataDir);
  const ghToken = "ghp_ci_secret_token_9876543210";
  await keyStore.saveKey("github", ghToken);

  let currentRunId = 100;
  const stubFetch: FetchLike = async (url) => {
    const u = String(url);
    if (u.includes("/actions/runs?status=failure")) {
      currentRunId += 1;
      return new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: currentRunId,
              name: "CI Build",
              head_branch: "feat/demo",
              head_sha: "abcdef1234567890",
              conclusion: "failure",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/jobs?")) {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 500 + currentRunId,
              name: "unit-tests",
              conclusion: "failure",
              steps: [{ name: "Run npm test", conclusion: "failure", number: 4 }],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.includes("/logs")) {
      return new Response(`Error: AssertionError in foo.test.ts (token=${ghToken})`, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const healed: number[] = [];
  const escalated: number[] = [];
  try {
    const healer = new CiHealer({
      dataDir,
      keyStore,
      fetchImpl: stubFetch,
      onHealTriggered: (attempt) => {
        assert.equal(attempt.failureSummary.includes(ghToken), false, "CI logs must redact GitHub token");
        healed.push(attempt.runId);
      },
      onEscalated: (attempt) => {
        escalated.push(attempt.runId);
      },
    });
    await healer.updateConfig({
      enabled: false,
      projectId: "project-demo",
      repos: ["ningyao955/multi-agent-console"],
      maxAutoHealAttempts: 2,
    });

    const p1 = await healer.pollNow();
    assert.equal(p1.healsTriggered, 1);
    assert.equal(p1.escalatedCount, 0);

    const p2 = await healer.pollNow();
    assert.equal(p2.healsTriggered, 1);
    assert.equal(p2.escalatedCount, 0);

    // 3rd failure on same branch hits cap (2/2) -> escalated, no further auto-heal
    const p3 = await healer.pollNow();
    assert.equal(p3.healsTriggered, 0);
    assert.equal(p3.escalatedCount, 1);
    assert.deepEqual(healed, [101, 102]);
    assert.deepEqual(escalated, [103]);

    const reset = await healer.resetAttempts("ningyao955/multi-agent-console:feat/demo");
    assert.equal(reset.attemptsByBranch["ningyao955/multi-agent-console:feat/demo"], undefined);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Two-tier Sandbox strips secret env vars, enforces timeouts, builds hardened Docker args, and fails closed without Docker", async () => {
  const sanitized = buildSanitizedEnv({
    PATH: process.env.PATH,
    OPENAI_API_KEY: "sk-must-not-leak",
    GITHUB_TOKEN: "ghp_must_not_leak",
    CUSTOM_SECRET_VALUE: "topsecret",
    NODE_ENV: "test",
  });
  assert.equal("OPENAI_API_KEY" in sanitized, false);
  assert.equal("GITHUB_TOKEN" in sanitized, false);
  assert.equal("CUSTOM_SECRET_VALUE" in sanitized, false);
  assert.equal(sanitized.NODE_ENV, "test");
  assert.equal(sanitized.GIT_TERMINAL_PROMPT, "0");

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-sandbox-"));
  try {
    // Tier 1: process_hardened must hide host secret env var from child command
    const echoCmd =
      process.platform === "win32"
        ? "echo SECRET=%OPENAI_API_KEY% SAFE=%NODE_ENV%"
        : "echo SECRET=$OPENAI_API_KEY SAFE=$NODE_ENV";
    const res = await executeSandboxedCommand({
      command: echoCmd,
      cwd: tmpDir,
      workspaceRoot: tmpDir,
      config: DEFAULT_SANDBOX_CONFIG,
      baseEnv: {
        ...process.env,
        OPENAI_API_KEY: "sk-secret-env-check",
        NODE_ENV: "sandbox_ok",
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.stdout.includes("sk-secret-env-check"), false);
    assert.match(res.stdout, /SAFE=sandbox_ok/);

    // Docker args include full hardening + network=none
    const dockerArgs = buildDockerRunArgs({
      workspaceRoot: tmpDir,
      cwd: tmpDir,
      command: "npm test",
      config: {
        ...DEFAULT_SANDBOX_CONFIG,
        mode: "docker_container",
        allowNetwork: false,
        memoryLimitMb: 512,
        cpuLimit: 2,
        pidsLimit: 64,
      },
    });
    assert.ok(dockerArgs.includes("--cap-drop=ALL"));
    assert.ok(dockerArgs.includes("--security-opt=no-new-privileges"));
    assert.ok(dockerArgs.includes("--network=none"));
    assert.ok(dockerArgs.includes("--memory=512m"));
    assert.ok(dockerArgs.includes("--pids-limit=64"));

    // Fail-closed when docker_container mode is selected but Docker daemon is unavailable
    const failClosed = await executeSandboxedCommand({
      command: "echo should_not_run",
      cwd: tmpDir,
      workspaceRoot: tmpDir,
      config: { ...DEFAULT_SANDBOX_CONFIG, mode: "docker_container" },
      dockerProbe: async () => ({
        available: false,
        reason: "Docker daemon offline",
        checkedAt: new Date().toISOString(),
      }),
    });
    assert.equal(failClosed.ok, false);
    assert.match(failClosed.stderr, /不会静默降级/);

    const mockedProbe = await probeDockerSandbox(async () => ({
      stdout: "27.3.1\n",
      stderr: "",
    }));
    assert.equal(mockedProbe.available, true);
    assert.equal(mockedProbe.version, "27.3.1");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Harness HTTP server exposes /budget, /memory, /dag, /ci-healer, and /sandbox routes", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-v2srv-"));
  const server = await createHarnessServer({
    port: 0,
    workspaceRoot: tmpDir,
    dataDir: path.join(tmpDir, "data"),
    dockerExecImpl: async () => ({ stdout: "27.1.0\n", stderr: "" }),
  });

  try {
    const authHeaders = { Authorization: `Bearer ${server.authToken}` };

    const bPut = await fetch(`${server.url}/budget/proj-1`, {
      method: "PUT",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ maxTokensPerTurn: 88_000 }),
    });
    assert.equal(bPut.status, 200);
    const bJson = (await bPut.json()) as { snapshot: { policy: { maxTokensPerTurn: number } } };
    assert.equal(bJson.snapshot.policy.maxTokensPerTurn, 88_000);

    const mPost = await fetch(`${server.url}/memory/proj-1`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ kind: "rule", title: "测试规范", content: "必须先跑 lint" }),
    });
    assert.equal(mPost.status, 201);
    const mCreated = (await mPost.json()) as { entry: { id: string } };

    const mGet = await fetch(`${server.url}/memory/proj-1`, { headers: authHeaders });
    assert.equal(mGet.status, 200);
    const mList = (await mGet.json()) as { entries: { id: string }[] };
    assert.equal(mList.entries.length, 1);

    const mDel = await fetch(`${server.url}/memory/proj-1/${mCreated.entry.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    assert.equal(mDel.status, 200);

    const dagRes = await fetch(`${server.url}/dag/proj-1`, { headers: authHeaders });
    assert.equal(dagRes.status, 200);

    const ciRes = await fetch(`${server.url}/ci-healer/status`, { headers: authHeaders });
    assert.equal(ciRes.status, 200);

    const sbRes = await fetch(`${server.url}/sandbox/status`, { headers: authHeaders });
    assert.equal(sbRes.status, 200);
    const sbJson = (await sbRes.json()) as { status: { docker: { available: boolean; version?: string } } };
    assert.equal(sbJson.status.docker.available, true);
    assert.equal(sbJson.status.docker.version, "27.1.0");
  } finally {
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("DAG merge_dag_branches always requires approval and dispatch_parallel_plan defaults autoMerge to false", async () => {
  for (const mode of ["ask", "auto_edit", "delegate", "full_access"] as const) {
    const evalRes = evaluatePermission(
      "merge_dag_branches",
      { dagId: "dag-test", branches: ["yishitang/a", "yishitang/b"] },
      mode,
    );
    assert.equal(evalRes.decision, "ask", `merge_dag_branches must ask in ${mode} mode`);
    assert.equal(evalRes.risk, "high");
    assert.equal(evalRes.actionType, "merge");
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-dag-gate-"));
  const repoDir = path.join(tmpDir, "repo");
  const dataDir = path.join(tmpDir, "data");
  await import("node:fs/promises").then((fs) => fs.mkdir(repoDir, { recursive: true }));

  try {
    initTempGitRepo(repoDir);
    await writeFile(path.join(repoDir, "README.md"), "# gate\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    // 1. When autoMerge is omitted, HarnessRuntime must NOT auto-merge branches.
    let callStep = 0;
    const defaultNoMergeFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string }[] };
      callStep += 1;
      // Lead's first call dispatches a 1-node DAG without autoMerge specified.
      if (callStep === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "tc-dag-default",
                      type: "function",
                      function: {
                        name: "dispatch_parallel_plan",
                        arguments: JSON.stringify({
                          title: "默认不合并测试",
                          nodes: [{ id: "n1", title: "节点1", workerId: WORKER_A.id, goal: "回报完成" }],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Worker or Lead final reply
      const isWorker = (body.messages ?? []).length <= 2;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: isWorker ? "子弟完成" : "宗主汇总完成" } }],
          usage: { prompt_tokens: 80, completion_tokens: 30 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const runtime1 = new HarnessRuntime({
      dataDir: path.join(dataDir, "r1"),
      workspaceRoot: repoDir,
      fetchImpl: defaultNoMergeFetch,
    });
    const started1 = await runtime1.startTurn(
      {
        projectId: "proj-gate",
        sessionId: "sess-gate-1",
        agent: LEAD_AGENT,
        workers: [WORKER_A],
        userText: "启动并行节点",
        permissionMode: "delegate",
      },
      { keysByProvider: { openai: "sk-test-gate-1234" } },
    );
    assert.equal(await runtime1.waitForTurn(started1.turnId), "completed");
    const runs1 = runtime1.dag.listRuns("proj-gate");
    assert.equal(runs1.length, 1);
    assert.equal(runs1[0]?.mergeResult?.attempted, false, "autoMerge must default to false");

    // 2. When autoMerge: true IS explicitly passed, merge must wait for user approval (even in full_access!).
    let callStep2 = 0;
    const autoMergeFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string }[] };
      callStep2 += 1;
      if (callStep2 === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [
                    {
                      id: "tc-dag-merge",
                      type: "function",
                      function: {
                        name: "dispatch_parallel_plan",
                        arguments: JSON.stringify({
                          title: "请求合并测试",
                          autoMerge: true,
                          nodes: [{ id: "m1", title: "合并节点", workerId: WORKER_A.id, goal: "回报完成" }],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const isWorker = (body.messages ?? []).length <= 2;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: isWorker ? "子弟完成" : "已收到拒绝合并结果" } }],
          usage: { prompt_tokens: 80, completion_tokens: 30 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const server = await createHarnessServer({
      port: 0,
      dataDir: path.join(dataDir, "r2"),
      workspaceRoot: repoDir,
      fetchImpl: autoMergeFetch,
    });
    try {
      const mergeRequests: string[] = [];
      server.runtime.eventLog.subscribe((event) => {
        if (event.type === "request.opened" && event.toolName === "merge_dag_branches") {
          mergeRequests.push(event.requestId);
          // Reject the automatic merge request to confirm git merge is blocked.
          server.runtime.resolveRequest(event.requestId, { decision: "rejected" });
        }
      });

      const started2 = await server.runtime.startTurn(
        {
          projectId: "proj-gate-2",
          sessionId: "sess-gate-2",
          agent: { ...LEAD_AGENT, permissionMode: "full_access" },
          workers: [WORKER_A],
          userText: "启动并请求合并",
          permissionMode: "full_access",
        },
        { keysByProvider: { openai: "sk-test-gate-5678" } },
      );
      assert.equal(await server.runtime.waitForTurn(started2.turnId), "completed");
      assert.equal(mergeRequests.length, 1, "merge_dag_branches must open an approval request even in full_access");
      const runs2 = server.runtime.dag.listRuns("proj-gate-2");
      assert.equal(runs2[0]?.mergeResult?.attempted, false, "rejected merge must NOT execute git merge");
      assert.equal(runs2[0]?.mergeResult?.ok, false);

      // Unauthenticated local process cannot trigger manual DAG merge
      const unauthManual = await fetch(`${server.url}/dag/${encodeURIComponent(runs2[0]!.dagId)}/merge`, {
        method: "POST",
      });
      assert.equal(unauthManual.status, 401);

      // Explicit manual merge via POST /dag/:dagId/merge succeeds after inspection with Bearer auth.
      const manualRes = await fetch(`${server.url}/dag/${encodeURIComponent(runs2[0]!.dagId)}/merge`, {
        method: "POST",
        headers: { Authorization: `Bearer ${server.authToken}` },
      });
      assert.equal(manualRes.status, 200);
      const manualBody = (await manualRes.json()) as { run: { mergeResult?: { attempted: boolean; ok: boolean } } };
      assert.equal(manualBody.run.mergeResult?.attempted, true);
      assert.equal(manualBody.run.mergeResult?.ok, true);
    } finally {
      await server.close();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
