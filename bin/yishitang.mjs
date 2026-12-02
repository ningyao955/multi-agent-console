#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const cliEntry = path.join(rootDir, "src", "harness", "cli.ts");
const args = process.argv.slice(2);
const finalArgs = args.length > 0 ? args : ["serve"];

const child = spawn(
  process.execPath,
  ["--import", "tsx", cliEntry, ...finalArgs],
  {
    cwd: process.cwd(),
    stdio: "inherit",
  },
);

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
