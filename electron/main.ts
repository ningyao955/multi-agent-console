import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, dialog, shell } from "electron";
import { findFreePort, resolveAppPaths, waitForHttpReady } from "./runtime-helpers";

const children: ChildProcess[] = [];
let mainWindow: BrowserWindow | null = null;
let quitting = false;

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
          spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } else {
          child.kill();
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
}

async function bootDesktop() {
  const paths = resolveAppPaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    distDir: __dirname,
  });

  const dataDir = path.join(os.homedir(), ".yishitang");
  const defaultWorkspace = path.join(dataDir, "workspace");
  mkdirSync(defaultWorkspace, { recursive: true });

  const harnessPort = await findFreePort(3141, "127.0.0.1");
  const harnessUrl = `http://127.0.0.1:${harnessPort}`;

  spawnNodeChild(
    paths.harnessCliPath,
    ["supervise", "--port", String(harnessPort), "--workspace", defaultWorkspace, "--data-dir", dataDir],
    dataDir,
  );

  const harnessOk = await waitForHttpReady(`${harnessUrl}/health`, 20_000);
  if (!harnessOk) {
    dialog.showErrorBox("议事堂启动失败", "本机引擎（Harness）未能按时就绪。");
    app.quit();
    return;
  }

  let targetUrl = process.env.ELECTRON_RENDERER_URL?.trim();
  if (!targetUrl) {
    const uiPort = await findFreePort(3000, "127.0.0.1");
    spawnNodeChild(paths.standaloneServerPath, [], paths.standaloneDir, {
      NODE_ENV: "production",
      HOSTNAME: "127.0.0.1",
      PORT: String(uiPort),
    });
    targetUrl = `http://127.0.0.1:${uiPort}/sessions`;
    const uiOk = await waitForHttpReady(targetUrl, 20_000);
    if (!uiOk) {
      dialog.showErrorBox("议事堂启动失败", "本地界面服务未能按时启动。");
      app.quit();
      return;
    }
  }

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

  await mainWindow.loadURL(targetUrl);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    void bootDesktop();
  });

  app.on("before-quit", () => {
    quitting = true;
    stopAllChildren();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" || quitting) {
      stopAllChildren();
      app.quit();
    }
  });
}
