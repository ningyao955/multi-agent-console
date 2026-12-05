import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

const MAX_STANDALONE_RELATIVE_PATH = 165;

function findLongestRelativePath(baseDir, currentDir = baseDir) {
  let longest = { len: 0, rel: "" };
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    const rel = path.relative(baseDir, full);
    if (rel.length > longest.len) {
      longest = { len: rel.length, rel };
    }
    if (entry.isDirectory()) {
      const nested = findLongestRelativePath(baseDir, full);
      if (nested.len > longest.len) longest = nested;
    }
  }
  return longest;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist-electron");
const skipNext = process.argv.includes("--skip-next");

mkdirSync(outDir, { recursive: true });

if (!skipNext) {
  // Remove any stale route-cache left over from non-Electron web builds before compiling standalone.
  rmSync(path.join(rootDir, ".next", "server", "route-cache"), { recursive: true, force: true });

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

  // Belt-and-suspenders: strip any route-cache directory and verify every packaged file
  // stays safely below Windows MAX_PATH (260) inside NSIS $PLUGINSDIR\old-install.
  rmSync(path.join(standaloneDest, ".next", "server", "route-cache"), {
    recursive: true,
    force: true,
  });
  const longest = findLongestRelativePath(standaloneDest);
  console.log(
    `[prepare-electron] Longest next-standalone relative path: ${longest.len} chars (${longest.rel})`,
  );
  if (longest.len > MAX_STANDALONE_RELATIVE_PATH) {
    throw new Error(
      `next-standalone path exceeds Windows NSIS safe limit (${longest.len} > ${MAX_STANDALONE_RELATIVE_PATH}): ${longest.rel}`,
    );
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
