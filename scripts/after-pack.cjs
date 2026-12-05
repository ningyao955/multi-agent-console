/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");

async function afterPack(context) {
  const projectDir = context.packager.projectDir;
  const src = path.join(projectDir, "dist-electron", "next-standalone");
  if (!fs.existsSync(path.join(src, "server.js")) || !fs.existsSync(path.join(src, "node_modules", "next"))) {
    throw new Error(`Missing prepared next-standalone bundle or node_modules/next at ${src}`);
  }

  const resourcesDir =
    context.electronPlatformName === "darwin"
      ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
      : path.join(context.appOutDir, "resources");

  const dest = path.join(resourcesDir, "next-standalone");
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true, dereference: true });

  if (!fs.existsSync(path.join(dest, "node_modules", "next"))) {
    throw new Error(`Failed to copy next-standalone node_modules/next into ${dest}`);
  }

  // Main, preload, and harness-cli are fully bundled by esbuild; remove any unused
  // resources/app/node_modules so NSIS doesn't extract/copy 20,000+ redundant files.
  const unusedAppNodeModules = path.join(resourcesDir, "app", "node_modules");
  if (fs.existsSync(unusedAppNodeModules)) {
    fs.rmSync(unusedAppNodeModules, { recursive: true, force: true });
  }
}

module.exports = afterPack;
module.exports.default = afterPack;
