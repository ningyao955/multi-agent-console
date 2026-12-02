import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist-electron");
const skipNext = process.argv.includes("--skip-next");

mkdirSync(outDir, { recursive: true });

if (!skipNext) {
  const nextBin = path.join(rootDir, "node_modules", "next", "dist", "bin", "next");
  console.log("[prepare-electron] Building Next.js standalone bundle...");
  execFileSync(process.execPath, [nextBin, "build"], {
    cwd: rootDir,
    stdio: "inherit",
    env: {
      ...process.env,
      YISHITANG_ELECTRON_BUILD: "1",
    },
  });

  const standaloneSrc = path.join(rootDir, ".next", "standalone");
  const staticSrc = path.join(rootDir, ".next", "static");
  const publicSrc = path.join(rootDir, "public");
  const standaloneDest = path.join(outDir, "next-standalone");

  if (!existsSync(path.join(standaloneSrc, "server.js"))) {
    throw new Error("Missing .next/standalone/server.js after Next.js standalone build.");
  }

  rmSync(standaloneDest, { recursive: true, force: true });
  cpSync(standaloneSrc, standaloneDest, { recursive: true, force: true });

  if (existsSync(staticSrc)) {
    cpSync(staticSrc, path.join(standaloneDest, ".next", "static"), {
      recursive: true,
      force: true,
    });
  }
  if (existsSync(publicSrc)) {
    cpSync(publicSrc, path.join(standaloneDest, "public"), {
      recursive: true,
      force: true,
    });
  }
}

console.log("[prepare-electron] Bundling Electron main, preload, and harness CLI...");

await Promise.all([
  esbuild({
    entryPoints: [path.join(rootDir, "electron", "main.ts")],
    outfile: path.join(outDir, "main.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["electron"],
    tsconfig: path.join(rootDir, "tsconfig.json"),
  }),
  esbuild({
    entryPoints: [path.join(rootDir, "electron", "preload.ts")],
    outfile: path.join(outDir, "preload.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["electron"],
    tsconfig: path.join(rootDir, "tsconfig.json"),
  }),
  esbuild({
    entryPoints: [path.join(rootDir, "src", "harness", "cli.ts")],
    outfile: path.join(outDir, "harness-cli.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    tsconfig: path.join(rootDir, "tsconfig.json"),
  }),
]);

console.log("[prepare-electron] Done -> dist-electron/");
