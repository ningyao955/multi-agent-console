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
}

module.exports = afterPack;
module.exports.default = afterPack;
