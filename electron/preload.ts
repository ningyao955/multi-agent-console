import { contextBridge } from "electron";
import { parseHarnessUrlArg } from "./runtime-helpers";

const harnessUrl = parseHarnessUrlArg(process.argv) ?? "http://127.0.0.1:3141";

contextBridge.exposeInMainWorld("__YISHITANG_DESKTOP__", {
  isDesktop: true,
  harnessUrl,
  platform: process.platform,
});
