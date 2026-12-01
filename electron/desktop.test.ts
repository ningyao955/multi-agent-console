import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  findFreePort,
  parseHarnessUrlArg,
  resolveAppPaths,
  waitForHttpReady,
} from "./runtime-helpers";

test("electron runtime helpers parse harness URL, allocate free ports, and resolve packaged/dev paths", async () => {
  assert.equal(
    parseHarnessUrlArg(["electron", "--yishitang-harness-url=http://127.0.0.1:4123/"]),
    "http://127.0.0.1:4123",
  );
  assert.equal(parseHarnessUrlArg(["electron"]), null);

  const port = await findFreePort(0, "127.0.0.1");
  assert.ok(Number.isInteger(port) && port > 0);

  const devPaths = resolveAppPaths({
    isPackaged: false,
    appPath: "/repo",
    resourcesPath: "/repo/resources",
    distDir: "/repo/dist-electron",
  });
  assert.equal(devPaths.standaloneServerPath, path.join("/repo", "dist-electron", "next-standalone", "server.js"));

  const prodPaths = resolveAppPaths({
    isPackaged: true,
    appPath: "/app/resources/app",
    resourcesPath: "/app/resources",
    distDir: "/app/resources/app/dist-electron",
  });
  assert.equal(prodPaths.standaloneServerPath, path.join("/app/resources", "next-standalone", "server.js"));
});

test("bundled harness-cli.cjs runs standalone on plain Node without tsx and answers /health", async () => {
  const rootDir = process.cwd();
  execFileSync(process.execPath, [path.join(rootDir, "scripts", "prepare-electron.mjs"), "--skip-next"], {
    cwd: rootDir,
    stdio: "pipe",
  });

  const bundledCli = path.join(rootDir, "dist-electron", "harness-cli.cjs");
  assert.equal(existsSync(bundledCli), true);
  assert.equal(existsSync(path.join(rootDir, "dist-electron", "main.cjs")), true);
  assert.equal(existsSync(path.join(rootDir, "dist-electron", "preload.cjs")), true);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-cli-"));
  const port = await findFreePort(0, "127.0.0.1");
  const child = spawn(
    process.execPath,
    [bundledCli, "serve", "--port", String(port), "--workspace", tmpDir, "--data-dir", tmpDir],
    {
      cwd: tmpDir,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  try {
    const ready = await waitForHttpReady(`http://127.0.0.1:${port}/health`, 10_000);
    assert.equal(ready, true);
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const health = (await res.json()) as { ok: boolean; service: string; dataDir: string };
    assert.equal(health.ok, true);
    assert.equal(health.service, "yishitang-harness");
    assert.equal(path.resolve(health.dataDir), path.resolve(tmpDir));
  } finally {
    child.kill();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      setTimeout(resolve, 1_500);
    });
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("bundled harness-cli.cjs runs supervise on plain Node and exposes active watchdog status", async () => {
  const rootDir = process.cwd();
  execFileSync(process.execPath, [path.join(rootDir, "scripts", "prepare-electron.mjs"), "--skip-next"], {
    cwd: rootDir,
    stdio: "pipe",
  });

  const bundledCli = path.join(rootDir, "dist-electron", "harness-cli.cjs");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-supervise-"));
  const port = await findFreePort(0, "127.0.0.1");
  const child = spawn(
    process.execPath,
    [
      bundledCli,
      "supervise",
      "--port",
      String(port),
      "--workspace",
      tmpDir,
      "--data-dir",
      tmpDir,
      "--interval-ms",
      "400",
    ],
    {
      cwd: tmpDir,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let harnessPid: number | undefined;
  try {
    const ready = await waitForHttpReady(`http://127.0.0.1:${port}/health`, 10_000);
    assert.equal(ready, true);

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);

    const wdRes = await fetch(`http://127.0.0.1:${port}/watchdog/status`);
    assert.equal(wdRes.status, 200);
    const wdBody = (await wdRes.json()) as {
      status?: { active?: boolean; harnessPid?: number };
    };
    assert.equal(wdBody.status?.active, true);
    assert.equal(typeof wdBody.status?.harnessPid, "number");
    harnessPid = wdBody.status?.harnessPid;
  } finally {
    if (typeof harnessPid === "number") {
      try {
        process.kill(harnessPid);
      } catch {
        // Ignore already exited child
      }
    }
    child.kill();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      setTimeout(resolve, 1_500);
    });
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
