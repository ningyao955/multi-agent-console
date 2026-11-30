import path from "node:path";
import { DEFAULT_HARNESS_PORT } from "@/lib/harness/protocol";
import { createHarnessServer, defaultDataDir } from "./server";

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  const subcommand = args[0] && !args[0].startsWith("-") ? args[0] : "serve";
  let port = Number(process.env.YISHITANG_HARNESS_PORT ?? DEFAULT_HARNESS_PORT) || DEFAULT_HARNESS_PORT;
  let workspaceRoot = process.cwd();
  let dataDir = defaultDataDir();

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--port" && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) port = parsed;
      i += 1;
    } else if (token === "--workspace" && args[i + 1]) {
      workspaceRoot = path.resolve(args[i + 1]);
      i += 1;
    } else if (token === "--data-dir" && args[i + 1]) {
      dataDir = path.resolve(args[i + 1]);
      i += 1;
    }
  }
  return { subcommand, port, workspaceRoot, dataDir };
}

async function main() {
  const { subcommand, port, workspaceRoot, dataDir } = parseArgs(process.argv);
  if (subcommand !== "serve") {
    console.error(`未知命令: ${subcommand}。用法: yishitang serve [--port ${DEFAULT_HARNESS_PORT}] [--workspace DIR] [--data-dir DIR]`);
    process.exit(1);
  }
  const handle = await createHarnessServer({ port, workspaceRoot, dataDir });
  console.log(`[yishitang-harness] listening on ${handle.url}`);
  console.log(`[yishitang-harness] workspace=${workspaceRoot} dataDir=${dataDir}`);

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main();
