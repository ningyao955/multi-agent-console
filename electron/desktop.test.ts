import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  findFreePort,
  parseHarnessUrlArg,
  resolveAppPaths,
  waitForHttpReady,
} from "./runtime-helpers";
import {
  isNewerVersion,
  normalizeVersion,
  parseGitHubReleasePayload,
} from "../src/lib/harness/updater";
import { createPortableZip } from "../scripts/pack-win-zip.mjs";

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
  const testToken = "desktop-cli-test-token-1234567890";
  const child = spawn(
    process.execPath,
    [bundledCli, "serve", "--port", String(port), "--workspace", tmpDir, "--data-dir", tmpDir],
    {
      cwd: tmpDir,
      env: { ...process.env, YISHITANG_HARNESS_TOKEN: testToken },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  try {
    const ready = await waitForHttpReady(`http://127.0.0.1:${port}/health`, 10_000, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    assert.equal(ready, true);

    const unauthPending = await fetch(`http://127.0.0.1:${port}/requests/pending`);
    assert.equal(unauthPending.status, 401);

    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    assert.equal(res.status, 200);
    const health = (await res.json()) as {
      ok: boolean;
      service: string;
      version: string;
      authenticated?: boolean;
      dataDir: string;
    };
    assert.equal(health.ok, true);
    assert.equal(health.service, "yishitang-harness");
    assert.equal(health.authenticated, true);
    assert.equal(health.version, "0.3.4");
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
  const testToken = "desktop-supervise-token-9876543210";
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
      env: { ...process.env, YISHITANG_HARNESS_TOKEN: testToken },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let harnessPid: number | undefined;
  try {
    const ready = await waitForHttpReady(`http://127.0.0.1:${port}/health`, 10_000, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    assert.equal(ready, true);

    const unauthWd = await fetch(`http://127.0.0.1:${port}/watchdog/status`);
    assert.equal(unauthWd.status, 401);

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
    assert.equal(healthRes.status, 200);

    const wdRes = await fetch(`http://127.0.0.1:${port}/watchdog/status`, {
      headers: { Authorization: `Bearer ${testToken}` },
    });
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

test("afterPack hook preserves next-standalone server and node_modules in Electron resources", async () => {
  const req = createRequire(import.meta.url);
  const afterPack = req("../scripts/after-pack.cjs") as (ctx: {
    electronPlatformName: string;
    appOutDir: string;
    packager: { projectDir: string; appInfo: { productFilename: string } };
  }) => Promise<void>;

  const tmpProj = await mkdtemp(path.join(os.tmpdir(), "yishitang-proj-"));
  const tmpOut = await mkdtemp(path.join(os.tmpdir(), "yishitang-out-"));
  try {
    const standalone = path.join(tmpProj, "dist-electron", "next-standalone");
    await mkdir(path.join(standalone, "node_modules", "next"), { recursive: true });
    await writeFile(path.join(standalone, "server.js"), "// server\n", "utf8");
    await writeFile(path.join(standalone, "node_modules", "next", "package.json"), "{\"name\":\"next\"}\n", "utf8");

    await afterPack({
      electronPlatformName: "win32",
      appOutDir: tmpOut,
      packager: { projectDir: tmpProj, appInfo: { productFilename: "Yishitang" } },
    });

    assert.equal(existsSync(path.join(tmpOut, "resources", "next-standalone", "server.js")), true);
    assert.equal(
      existsSync(path.join(tmpOut, "resources", "next-standalone", "node_modules", "next", "package.json")),
      true,
    );
  } finally {
    await rm(tmpProj, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await rm(tmpOut, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("updater semver comparison and GitHub latest release parser handle version transitions cleanly", () => {
  assert.equal(normalizeVersion("v0.2.0"), "0.2.0");
  assert.equal(isNewerVersion("0.2.0", "0.1.0"), true);
  assert.equal(isNewerVersion("v0.1.1", "0.1.0"), true);
  assert.equal(isNewerVersion("0.2.0", "0.2.0"), false);
  assert.equal(isNewerVersion("0.1.9", "0.2.0"), false);
  assert.equal(isNewerVersion("0.2.0", "0.2.0-beta.1"), true);
  assert.equal(isNewerVersion("0.2.0-beta.1", "0.2.0"), false);

  const parsed = parseGitHubReleasePayload({
    tag_name: "v0.3.0",
    name: "议事堂 v0.3.0",
    body: "新增自动更新",
    html_url: "https://github.com/ningyao955/multi-agent-console/releases/tag/v0.3.0",
  });
  assert.deepEqual(parsed, {
    version: "0.3.0",
    releaseName: "议事堂 v0.3.0",
    releaseNotes: "新增自动更新",
    releaseUrl: "https://github.com/ningyao955/multi-agent-console/releases/tag/v0.3.0",
  });
  assert.equal(parseGitHubReleasePayload({ tag_name: "not-semver" }), null);
});

test("createPortableZip produces a Windows Explorer compatible zip without leading ./ entries", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "yishitang-zip-"));
  const srcDir = path.join(tmpDir, "unpacked");
  const zipPath = path.join(tmpDir, "portable.zip");

  try {
    await mkdir(path.join(srcDir, "resources", "app"), { recursive: true });
    await writeFile(path.join(srcDir, "Yishitang.exe"), "dummy-exe", "utf8");
    await writeFile(path.join(srcDir, "resources", "app", "test.txt"), "hello", "utf8");

    createPortableZip(srcDir, zipPath);
    assert.equal(existsSync(zipPath), true);

    if (process.platform === "win32") {
      const inspectScript = [
        "param([string]$zip)",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        "$z = [System.IO.Compression.ZipFile]::OpenRead($zip)",
        "$entries = @($z.Entries | ForEach-Object { $_.FullName -replace '\\\\', '/' })",
        "$z.Dispose()",
        "$sh = New-Object -ComObject Shell.Application",
        "$ns = $sh.NameSpace($zip)",
        "$shellCount = if ($null -eq $ns) { -1 } else { $ns.Items().Count }",
        "[pscustomobject]@{ entries = $entries; shellCount = $shellCount } | ConvertTo-Json -Compress",
      ].join("; ");
      const raw = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `& { ${inspectScript} }`, zipPath],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(raw.trim()) as { entries: string[]; shellCount: number };
      assert.equal(parsed.entries.includes("Yishitang.exe"), true);
      assert.equal(parsed.entries.includes("resources/app/test.txt"), true);
      assert.equal(
        parsed.entries.some((e) => e === "./" || e.startsWith("./")),
        false,
        "zip entries must not start with ./",
      );
      assert.ok(parsed.shellCount >= 2, `expected Shell.Application item count >= 2, got ${parsed.shellCount}`);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("NSIS installer config, Electron exit hook, and prepare-electron prevent Windows MAX_PATH upgrade failures", () => {
  const rootDir = process.cwd();
  const builderYml = readFileSync(path.join(rootDir, "electron-builder.yml"), "utf8");
  const installerNsh = readFileSync(path.join(rootDir, "electron", "installer.nsh"), "utf8");
  const mainTs = readFileSync(path.join(rootDir, "electron", "main.ts"), "utf8");
  const prepareScript = readFileSync(path.join(rootDir, "scripts", "prepare-electron.mjs"), "utf8");

  assert.match(builderYml, /include:\s*electron\/installer\.nsh/);
  assert.match(installerNsh, /!macro customInit/);
  assert.match(installerNsh, /!macro customUnInit/);
  assert.match(
    installerNsh,
    /rmdir \/S \/Q "\\\\\?\\\$\{TARGET_DIR\}\\resources\\next-standalone\\\.next\\server\\route-cache"/,
  );
  assert.equal(installerNsh.includes('if exist "\\\\?\\'), false, "cmd.exe if exist fails on \\\\?\\ paths");
  assert.match(installerNsh, /Pop \$0/);
  assert.match(mainTs, /cleanupStandaloneRuntimeCache/);
  assert.match(mainTs, /"route-cache"/);
  assert.match(prepareScript, /MAX_STANDALONE_RELATIVE_PATH/);
  assert.match(prepareScript, /route-cache/);

  // Ensure bloated unused resources/app/node_modules (20k+ files) is excluded from NSIS
  // and cleaned from legacy installs before upgrade so the NSIS progress bar cannot stall.
  const afterPackCjs = readFileSync(path.join(rootDir, "scripts", "after-pack.cjs"), "utf8");
  assert.match(builderYml, /!node_modules\/\*\*\/\*/);
  assert.match(afterPackCjs, /unusedAppNodeModules/);
  assert.match(
    installerNsh,
    /rmdir \/S \/Q "\\\\\?\\\$\{TARGET_DIR\}\\resources\\app\\node_modules"/,
  );
});
