#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const bundledCli = path.join(rootDir, "dist-electron", "harness-cli.cjs");
const tsCli = path.join(rootDir, "src", "harness", "cli.ts");
const args = process.argv.slice(2);
const finalArgs = args.length > 0 ? args : ["serve"];

const child = existsSync(bundledCli)
  ? spawn(process.execPath, [bundledCli, ...finalArgs], {
      cwd: process.cwd(),
      stdio: "inherit",
    })
  : spawn(process.execPath, ["--import", "tsx", tsCli, ...finalArgs], {
      cwd: process.cwd(),
      stdio: "inherit",
    });

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
