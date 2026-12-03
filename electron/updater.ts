import { existsSync } from "node:fs";
import path from "node:path";
import { app, ipcMain, shell, type BrowserWindow } from "electron";
import { autoUpdater } from "electron-updater";
import {
  GITHUB_LATEST_RELEASE_API,
  GITHUB_RELEASES_PAGE_URL,
  isNewerVersion,
  normalizeVersion,
  parseGitHubReleasePayload,
  type DesktopUpdateState,
} from "../src/lib/harness/updater";

export const UPDATE_CHANNELS = {
  getState: "yishitang:update:get-state",
  check: "yishitang:update:check",
  download: "yishitang:update:download",
  install: "yishitang:update:install",
  openPage: "yishitang:update:open-page",
  stateEvent: "yishitang:update:state",
} as const;

export interface DesktopUpdaterOptions {
  getMainWindow: () => BrowserWindow | null;
  beforeInstallQuit: () => void;
}

function formatReleaseNotes(notes: unknown): string {
  if (typeof notes === "string") return notes.trim().slice(0, 1200);
  if (Array.isArray(notes)) {
    return notes
      .map((entry) =>
        entry && typeof entry === "object" && typeof (entry as { note?: unknown }).note === "string"
          ? (entry as { note: string }).note
          : "",
      )
      .filter(Boolean)
      .join("\n")
      .slice(0, 1200);
  }
  return "";
}

function hasNativeUpdaterConfig(): boolean {
  if (!app.isPackaged) return false;
  const cfgPath = path.join(process.resourcesPath, "app-update.yml");
  return existsSync(cfgPath);
}

export class DesktopUpdater {
  private state: DesktopUpdateState;
  private readonly getMainWindow: () => BrowserWindow | null;
  private readonly beforeInstallQuit: () => void;
  private readonly nativeEnabled: boolean;
  private checkInFlight: Promise<DesktopUpdateState> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: DesktopUpdaterOptions) {
    this.getMainWindow = options.getMainWindow;
    this.beforeInstallQuit = options.beforeInstallQuit;
    this.nativeEnabled = hasNativeUpdaterConfig();
    this.state = {
      phase: "idle",
      currentVersion: app.getVersion(),
      releaseUrl: GITHUB_RELEASES_PAGE_URL,
      canAutoInstall: this.nativeEnabled,
    };

    if (this.nativeEnabled) {
      this.configureNativeUpdater();
    }
    this.registerIpcHandlers();
  }

  getState(): DesktopUpdateState {
    return { ...this.state };
  }

  private setState(patch: Partial<DesktopUpdateState>) {
    this.state = {
      ...this.state,
      ...patch,
      currentVersion: app.getVersion(),
      canAutoInstall: this.nativeEnabled,
    };
    const win = this.getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(UPDATE_CHANNELS.stateEvent, this.getState());
    }
  }

  private configureNativeUpdater() {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowPrerelease = false;

    autoUpdater.on("checking-for-update", () => {
      this.setState({ phase: "checking", error: undefined });
    });

    autoUpdater.on("update-available", (info) => {
      const version = normalizeVersion(info.version);
      this.setState({
        phase: "available",
        latestVersion: version,
        releaseName: info.releaseName ?? `v${version}`,
        releaseNotes: formatReleaseNotes(info.releaseNotes),
        releaseUrl: `${GITHUB_RELEASES_PAGE_URL}/tag/v${encodeURIComponent(version)}`,
        downloadPercent: 0,
        checkedAt: new Date().toISOString(),
        error: undefined,
      });
    });

    autoUpdater.on("update-not-available", (info) => {
      const version = info?.version ? normalizeVersion(info.version) : app.getVersion();
      this.setState({
        phase: "up_to_date",
        latestVersion: version,
        checkedAt: new Date().toISOString(),
        error: undefined,
      });
    });

    autoUpdater.on("download-progress", (progress) => {
      const pct = Math.min(100, Math.max(0, Math.round(progress.percent ?? 0)));
      this.setState({
        phase: "downloading",
        downloadPercent: pct,
        error: undefined,
      });
    });

    autoUpdater.on("update-downloaded", (info) => {
      const version = normalizeVersion(info.version);
      this.setState({
        phase: "downloaded",
        latestVersion: version,
        downloadPercent: 100,
        checkedAt: new Date().toISOString(),
        error: undefined,
      });
    });

    autoUpdater.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err || "检查更新失败");
      this.setState({
        phase: "error",
        checkedAt: new Date().toISOString(),
        error: message.slice(0, 240),
      });
    });
  }

  private registerIpcHandlers() {
    ipcMain.handle(UPDATE_CHANNELS.getState, () => this.getState());
    ipcMain.handle(UPDATE_CHANNELS.check, () => this.checkNow());
    ipcMain.handle(UPDATE_CHANNELS.download, () => this.downloadUpdate());
    ipcMain.handle(UPDATE_CHANNELS.install, () => this.installNow());
    ipcMain.handle(UPDATE_CHANNELS.openPage, async () => {
      const target = this.state.releaseUrl || GITHUB_RELEASES_PAGE_URL;
      await shell.openExternal(target);
      return true;
    });
  }

  startBackgroundChecks() {
    this.stop();
    // Wait 8 seconds after boot so startup stays instant.
    this.initialTimer = setTimeout(() => {
      void this.checkNow();
    }, 8_000);
    this.initialTimer.unref?.();

    // Re-check every 4 hours while desktop app remains open.
    this.periodicTimer = setInterval(() => {
      void this.checkNow();
    }, 4 * 60 * 60 * 1000);
    this.periodicTimer.unref?.();
  }

  stop() {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  private async checkViaGitHubApi(): Promise<DesktopUpdateState> {
    this.setState({ phase: "checking", error: undefined });
    try {
      const res = await fetch(GITHUB_LATEST_RELEASE_API, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `Yishitang-Desktop/${app.getVersion()}`,
        },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        this.setState({
          phase: "error",
          checkedAt: new Date().toISOString(),
          error: `无法读取 GitHub 最新版本（HTTP ${res.status}）`,
        });
        return this.getState();
      }
      const parsed = parseGitHubReleasePayload(await res.json());
      if (!parsed) {
        this.setState({
          phase: "up_to_date",
          latestVersion: app.getVersion(),
          checkedAt: new Date().toISOString(),
          error: undefined,
        });
        return this.getState();
      }
      if (isNewerVersion(parsed.version, app.getVersion())) {
        this.setState({
          phase: "available",
          latestVersion: parsed.version,
          releaseName: parsed.releaseName,
          releaseNotes: parsed.releaseNotes,
          releaseUrl: parsed.releaseUrl,
          checkedAt: new Date().toISOString(),
          error: undefined,
        });
      } else {
        this.setState({
          phase: "up_to_date",
          latestVersion: parsed.version,
          releaseUrl: parsed.releaseUrl,
          checkedAt: new Date().toISOString(),
          error: undefined,
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "网络请求失败";
      this.setState({
        phase: "error",
        checkedAt: new Date().toISOString(),
        error: msg.slice(0, 240),
      });
    }
    return this.getState();
  }

  async checkNow(): Promise<DesktopUpdateState> {
    if (this.state.phase === "downloading" || this.state.phase === "downloaded") {
      return this.getState();
    }
    if (this.checkInFlight) return this.checkInFlight;

    const task = (async () => {
      if (!this.nativeEnabled) {
        return this.checkViaGitHubApi();
      }
      try {
        this.setState({ phase: "checking", error: undefined });
        await autoUpdater.checkForUpdates();
        // If native updater succeeded, event listeners updated state.
        // If still checking (e.g. skipped), fall back to GitHub API.
        if (this.state.phase === "checking") {
          return await this.checkViaGitHubApi();
        }
        return this.getState();
      } catch {
        // Fallback to GitHub Releases API (e.g. Release uploaded without latest.yml yet)
        return this.checkViaGitHubApi();
      }
    })().finally(() => {
      this.checkInFlight = null;
    });

    this.checkInFlight = task;
    return task;
  }

  async downloadUpdate(): Promise<DesktopUpdateState> {
    if (!this.nativeEnabled) {
      await shell.openExternal(this.state.releaseUrl || GITHUB_RELEASES_PAGE_URL);
      return this.getState();
    }
    if (this.state.phase === "downloading" || this.state.phase === "downloaded") {
      return this.getState();
    }
    this.setState({ phase: "downloading", downloadPercent: 0, error: undefined });
    try {
      await autoUpdater.downloadUpdate();
    } catch (error) {
      const msg = error instanceof Error ? error.message : "下载更新包失败";
      this.setState({
        phase: "error",
        error: msg.slice(0, 240),
      });
    }
    return this.getState();
  }

  installNow(): boolean {
    if (!this.nativeEnabled || this.state.phase !== "downloaded") {
      return false;
    }
    // Synchronously terminate harness & standalone server child processes before NSIS overwrites files.
    this.beforeInstallQuit();
    setImmediate(() => {
      autoUpdater.quitAndInstall(false, true);
    });
    return true;
  }
}
