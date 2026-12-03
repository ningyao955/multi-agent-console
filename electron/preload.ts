import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { DesktopUpdateState } from "../src/lib/harness/updater";
import { parseHarnessUrlArg } from "./runtime-helpers";

const harnessUrl = parseHarnessUrlArg(process.argv) ?? "http://127.0.0.1:3141";

const UPDATE_CHANNELS = {
  getState: "yishitang:update:get-state",
  check: "yishitang:update:check",
  download: "yishitang:update:download",
  install: "yishitang:update:install",
  openPage: "yishitang:update:open-page",
  stateEvent: "yishitang:update:state",
} as const;

contextBridge.exposeInMainWorld("__YISHITANG_DESKTOP__", {
  isDesktop: true,
  harnessUrl,
  platform: process.platform,
  updater: {
    getState: () => ipcRenderer.invoke(UPDATE_CHANNELS.getState) as Promise<DesktopUpdateState>,
    checkNow: () => ipcRenderer.invoke(UPDATE_CHANNELS.check) as Promise<DesktopUpdateState>,
    download: () => ipcRenderer.invoke(UPDATE_CHANNELS.download) as Promise<DesktopUpdateState>,
    installNow: () => ipcRenderer.invoke(UPDATE_CHANNELS.install) as Promise<boolean>,
    openReleasePage: () => ipcRenderer.invoke(UPDATE_CHANNELS.openPage) as Promise<boolean>,
    onStateChange: (listener: (state: DesktopUpdateState) => void) => {
      const handler = (_event: IpcRendererEvent, nextState: DesktopUpdateState) => {
        listener(nextState);
      };
      ipcRenderer.on(UPDATE_CHANNELS.stateEvent, handler);
      return () => {
        ipcRenderer.removeListener(UPDATE_CHANNELS.stateEvent, handler);
      };
    },
  },
});
