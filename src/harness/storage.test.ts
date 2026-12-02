import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agents, auths, demoProject, messages, sessions, tasks, users } from "@/lib/fixtures";
import { snapshotForStorage } from "@/lib/persist";
import { createHarnessServer } from "./server";
import { importLegacyPayload, LocalKeyStore, LocalStateStore } from "./storage";

const SECRET_CANARY = "sk-stage2-secret-canary-987654";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "yishitang-storage-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function sampleSnapshot(projectName = "本地持久化宗门") {
  return snapshotForStorage({
    users,
    agents,
    tasks,
    auths,
    sessions,
    messages,
    projects: [{ ...demoProject, name: projectName }],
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
}

test("LocalStateStore writes atomically, tolerates corrupt JSON, and blocks secret leaks", async () => {
  await withTempDir(async (dir) => {
    const store = new LocalStateStore(dir);
    assert.equal(await store.readState(), null);

    await writeFile(store.statePath, "{corrupt-json", "utf8");
    assert.equal(await store.readState(), null);

    const snap = sampleSnapshot();
    const { lastSavedAt } = await store.writeState(snap, [SECRET_CANARY]);
    assert.ok(lastSavedAt);
    const loaded = await store.readState();
    assert.equal(loaded?.projects[0]?.name, "本地持久化宗门");
    const meta = await store.readMeta();
    assert.equal(meta?.schemaVersion, 1);
    assert.equal(meta?.lastSavedAt, lastSavedAt);

    const leakedSnap = {
      ...snap,
      projects: [{ ...demoProject, name: `leaked-${SECRET_CANARY}` }],
    };
    await assert.rejects(
      () => store.writeState(leakedSnap, [SECRET_CANARY]),
      /不得包含明文密钥/,
    );
  });
});

test("LocalKeyStore stores keys securely, returns tails only, and importLegacyPayload migrates cleanly", async () => {
  await withTempDir(async (dir) => {
    const stateStore = new LocalStateStore(dir);
    const keyStore = new LocalKeyStore(dir);

    const saved = await keyStore.saveKey("openai", SECRET_CANARY);
    assert.deepEqual(saved, { provider: "openai", present: true, tail: "7654" });

    const tails = await keyStore.listTails();
    assert.equal(tails.openai?.present, true);
    assert.equal(tails.openai?.tail, "7654");
    assert.equal(tails.deepseek?.present, false);
    assert.equal(JSON.stringify(tails).includes(SECRET_CANARY), false);

    const result = await importLegacyPayload(stateStore, keyStore, {
      snapshot: sampleSnapshot("旧缓存迁入宗门"),
      keys: { deepseek: "sk-deepseek-legacy-4321" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.importedState, true);
    assert.equal(result.importedProjects, 1);
    assert.equal(result.importedKeyCount, 1);
    assert.equal(JSON.stringify(result).includes("4321"), false);
    assert.equal((await stateStore.readState())?.projects[0]?.name, "旧缓存迁入宗门");
    assert.equal((await stateStore.readMeta())?.importedLegacyAt, result.importedAt);

    await keyStore.deleteKey("openai");
    assert.equal((await keyStore.listTails()).openai?.present, false);
    await keyStore.clearAll();
    assert.equal((await keyStore.listTails()).deepseek?.present, false);
  });
});

test("Harness HTTP storage routes persist state/keys, check models, and run turns without X-Console-Key header", async () => {
  await withTempDir(async (dir) => {
    const workspace = path.join(dir, "ws");
    const dataDir = path.join(dir, "data");
    const handle = await createHarnessServer({
      port: 0,
      workspaceRoot: workspace,
      dataDir,
      fetchImpl: async (url, init) => {
        const authHeader = (init?.headers as Record<string, string>)?.authorization ?? "";
        assert.equal(authHeader, `Bearer ${SECRET_CANARY}`);
        if (String(url).endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "gpt-4.1" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "用本地 keys.json 密钥回复成功。" } }],
            usage: { prompt_tokens: 5, completion_tokens: 7 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    try {
      const importRes = await fetch(`${handle.url}/storage/import-legacy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Console-Keys-Map": Buffer.from(JSON.stringify({ openai: SECRET_CANARY })).toString("base64"),
        },
        body: JSON.stringify({ snapshot: sampleSnapshot("HTTP迁移宗门") }),
      });
      assert.equal(importRes.status, 200);
      const importText = await importRes.text();
      assert.equal(importText.includes(SECRET_CANARY), false);

      const stateRes = await fetch(`${handle.url}/storage/state`);
      assert.equal(stateRes.status, 200);
      const stateBody = (await stateRes.json()) as { exists: boolean; state: { projects: { name: string }[] }; meta: { importedLegacyAt?: string } };
      assert.equal(stateBody.exists, true);
      assert.equal(stateBody.state.projects[0]?.name, "HTTP迁移宗门");
      assert.ok(stateBody.meta.importedLegacyAt);

      const keysRes = await fetch(`${handle.url}/storage/keys`);
      assert.equal(keysRes.status, 200);
      const keysText = await keysRes.text();
      assert.equal(keysText.includes(SECRET_CANARY), false);
      assert.match(keysText, /7654/);

      const checkRes = await fetch(`${handle.url}/providers/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "openai", modelId: "gpt-4.1" }),
      });
      assert.equal(checkRes.status, 200);
      const checkBody = (await checkRes.json()) as { availability: string };
      assert.equal(checkBody.availability, "ok");

      const turnRes = await fetch(`${handle.url}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-s2",
          sessionId: "sess-s2",
          agent: {
            id: "lead-s2",
            name: "宗主",
            role: "协调",
            projectRole: "lead",
            model: {
              provider: "openai",
              modelId: "gpt-4.1",
              channel: "api_key",
              credentialRef: "key:openai",
            },
          },
          userText: "测试本地密钥兜底",
        }),
      });
      assert.equal(turnRes.status, 202);
      const started = (await turnRes.json()) as { turnId: string };
      assert.equal(await handle.runtime.waitForTurn(started.turnId), "completed");

      const ndjson = await readFile(handle.runtime.eventLog.sessionFilePath("sess-s2"), "utf8");
      assert.equal(ndjson.includes(SECRET_CANARY), false);
      assert.match(ndjson, /keys\.json 密钥回复成功/);
    } finally {
      await handle.close();
    }
  });
});
