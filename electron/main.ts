import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { findFreePort, resolveAppPaths, waitForHttpReady } from "./runtime-helpers";
import { DesktopUpdater } from "./updater";

const HARNESS_CONFIG_CHANNEL = "yishitang:harness:get-config";

const children: ChildProcess[] = [];
let mainWindow: BrowserWindow | null = null;
let desktopUpdater: DesktopUpdater | null = null;
let standaloneDirPath: string | null = null;
let quitting = false;

const SPLASH_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>议事堂 · 启动中</title>
<style>
  html,body{margin:0;height:100%;background:#0b1013;color:#fff;font-family:"Geist","Inter",system-ui,sans-serif;display:flex;align-items:center;justify-content:center}
  .box{text-align:center;display:flex;flex-direction:column;align-items:center;gap:14px}
  .seal{width:40px;height:40px;border-radius:8px;background:#ffb0a4;color:#0b0f12;font-weight:700;font-size:20px;display:flex;align-items:center;justify-content:center}
  .title{font-size:18px;font-weight:600;letter-spacing:0.08em}
  .sub{font-size:13px;color:rgba(255,255,255,0.6)}
  .bar{width:180px;height:3px;border-radius:999px;background:rgba(255,255,255,0.12);overflow:hidden}
  .bar>i{display:block;width:45%;height:100%;background:#8ec8f0;animation:slide 1.2s ease-in-out infinite}
  @keyframes slide{0%{transform:translateX(-100%)}100%{transform:translateX(260%)}}
</style>
</head>
<body>
  <div class="box">
    <div class="seal">宗</div>
    <div class="title">议事堂</div>
    <div class="sub">正在拉起本机引擎与工作台…</div>
    <div class="bar"><i></i></div>
  </div>
</body>
</html>`;

function spawnNodeChild(
  scriptPath: string,
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): ChildProcess {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    cwd,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  return child;
}

function stopAllChildren() {
  for (const child of children) {
    if (!child.killed && child.exitCode === null) {
      try {
        if (process.platform === "win32" && typeof child.pid === "number") {
          execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 4_000,
          });
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        try {
          child.kill();
        } catch {
          // Ignore already-exited child
        }
      }
    }
  }
  children.length = 0;
  cleanupStandaloneRuntimeCache();
}

function cleanupStandaloneRuntimeCache() {
  if (!standaloneDirPath) return;
  try {
    rmSync(path.join(standaloneDirPath, ".next", "server", "route-cache"), {
      recursive: true,
      force: true,
    });
  } catch {
    // Ignore cleanup errors on exit
  }
}

function bringMainWindowToFront() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.setAlwaysOnTop(true);
  mainWindow.focus();
  mainWindow.setAlwaysOnTop(false);
}

async function bootDesktop() {
  const paths = resolveAppPaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    distDir: __dirname,
  });
  standaloneDirPath = paths.standaloneDir;

  const dataDir = path.join(os.homedir(), ".yishitang");
  const defaultWorkspace = path.join(dataDir, "workspace");
  mkdirSync(defaultWorkspace, { recursive: true });

  const harnessPort = await findFreePort(3141, "127.0.0.1");
  const harnessUrl = `http://127.0.0.1:${harnessPort}`;
  // Per-launch ephemeral Bearer token kept strictly in memory (never on disk or argv).
  const harnessToken = crypto.randomBytes(32).toString("hex");

  ipcMain.removeAllListeners(HARNESS_CONFIG_CHANNEL);
  ipcMain.on(HARNESS_CONFIG_CHANNEL, (event) => {
    const frameUrl = event.senderFrame?.url ?? "";
    const isLocalFrame =
      /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(frameUrl);
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      event.sender === mainWindow.webContents &&
      isLocalFrame
    ) {
      event.returnValue = { harnessUrl, harnessToken };
      return;
    }
    event.returnValue = null;
  });

  // Show the window immediately with a clean dark splash screen so double-clicking gives instant feedback.
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#0b1013",
    title: "议事堂 · 多 Agent 指挥台",
    autoHideMenuBar: true,
    webPreferences: {
      preload: paths.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--yishitang-harness-url=${harnessUrl}`],
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        void shell.openExternal(url);
      }
    } catch {
      // Ignore malformed URLs
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, navUrl) => {
    if (
      navUrl.startsWith("data:") ||
      /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(navUrl)
    ) {
      return;
    }
    event.preventDefault();
    try {
      const parsed = new URL(navUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        void shell.openExternal(navUrl);
      }
    } catch {
      // Ignore malformed URLs
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(SPLASH_HTML)}`);

  desktopUpdater = new DesktopUpdater({
    getMainWindow: () => mainWindow,
    beforeInstallQuit: () => {
      quitting = true;
      desktopUpdater?.stop();
      stopAllChildren();
    },
  });

  spawnNodeChild(
    paths.harnessCliPath,
    ["supervise", "--port", String(harnessPort), "--workspace", defaultWorkspace, "--data-dir", dataDir],
    dataDir,
    { YISHITANG_HARNESS_TOKEN: harnessToken },
  );

  let targetUrl = process.env.ELECTRON_RENDERER_URL?.trim();
  const uiReadyPromise = targetUrl
    ? Promise.resolve(true)
    : (async () => {
        const uiPort = await findFreePort(3000, "127.0.0.1");
        spawnNodeChild(paths.standaloneServerPath, [], paths.standaloneDir, {
          NODE_ENV: "production",
          HOSTNAME: "127.0.0.1",
          PORT: String(uiPort),
        });
        targetUrl = `http://127.0.0.1:${uiPort}/projects`;
        return waitForHttpReady(targetUrl, 20_000);
      })();

  const [harnessOk, uiOk] = await Promise.all([
    waitForHttpReady(`${harnessUrl}/health`, 20_000, {
      headers: { Authorization: `Bearer ${harnessToken}` },
    }),
    uiReadyPromise,
  ]);

  if (!harnessOk) {
    dialog.showErrorBox("议事堂启动失败", "本机引擎（Harness）未能按时就绪。");
    stopAllChildren();
    app.quit();
    return;
  }

  if (!uiOk || !targetUrl) {
    dialog.showErrorBox("议事堂启动失败", "本地界面服务未能按时启动。");
    stopAllChildren();
    app.quit();
    return;
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    await mainWindow.loadURL(targetUrl);
    desktopUpdater.startBackgroundChecks();
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    bringMainWindowToFront();
  });

  app.whenReady().then(() => {
    void bootDesktop();
  });

  app.on("before-quit", () => {
    quitting = true;
    desktopUpdater?.stop();
    stopAllChildren();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" || quitting) {
      desktopUpdater?.stop();
      stopAllChildren();
      app.quit();
    }
  });
}
