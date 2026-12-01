import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8"));
const version = pkg.version || "0.1.0";
const unpackedDir = path.join(rootDir, "release", "win-unpacked");
const zipPath = path.join(rootDir, "release", `Yishitang-${version}-win-x64.zip`);

if (!existsSync(path.join(unpackedDir, "Yishitang.exe"))) {
  throw new Error(`Missing unpacked desktop build at ${unpackedDir}`);
}

rmSync(zipPath, { force: true });
console.log(`[pack-win-zip] Creating ${zipPath}...`);
execFileSync("tar", ["-a", "-c", "-f", zipPath, "-C", unpackedDir, "."], {
  cwd: rootDir,
  stdio: "inherit",
});
console.log(`[pack-win-zip] Done -> ${zipPath}`);
