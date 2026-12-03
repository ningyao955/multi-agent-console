import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

export function createPortableZip(unpackedDir, zipPath) {
  const srcDir = path.resolve(unpackedDir);
  const destZip = path.resolve(zipPath);

  if (!existsSync(srcDir)) {
    throw new Error(`Missing unpacked desktop build at ${srcDir}`);
  }

  rmSync(destZip, { force: true });

  // Pass explicit top-level entry names instead of `.` so tar avoids writing a `./`
  // root entry that causes Windows Explorer (zipfldr.dll) to reject the archive,
  // while keeping bsdtar's native Windows long-path (>260 chars) support.
  const entries = readdirSync(srcDir);
  if (entries.length === 0) {
    throw new Error(`Cannot create zip from empty directory ${srcDir}`);
  }

  execFileSync("tar", ["-a", "-c", "-f", destZip, "-C", srcDir, ...entries], {
    cwd: rootDir,
    stdio: "inherit",
  });
  return destZip;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const pkg = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const version = pkg.version || "0.1.0";
  const unpackedDir = path.join(rootDir, "release", "win-unpacked");
  const zipPath = path.join(rootDir, "release", `Yishitang-${version}-win-x64.zip`);

  if (!existsSync(path.join(unpackedDir, "Yishitang.exe"))) {
    throw new Error(`Missing unpacked desktop build at ${unpackedDir}`);
  }

  console.log(`[pack-win-zip] Creating ${zipPath}...`);
  createPortableZip(unpackedDir, zipPath);
  console.log(`[pack-win-zip] Done -> ${zipPath}`);
}
