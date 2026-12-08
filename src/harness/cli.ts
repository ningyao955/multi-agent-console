import crypto from "node:crypto";
import path from "node:path";
import { DEFAULT_HARNESS_PORT } from "@/lib/harness/protocol";
import { createNodeHarnessSpawner, HarnessSupervisor } from "./external-watchdog";
import { createHarnessServer, defaultDataDir } from "./server";

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  const subcommand = args[0] && !args[0].startsWith("-") ? args[0] : "serve";
  let port = Number(process.env.YISHITANG_HARNESS_PORT ?? DEFAULT_HARNESS_PORT) || DEFAULT_HARNESS_PORT;
  let workspaceRoot = process.cwd();
  let dataDir = defaultDataDir();
  let intervalMs = 5_000;
  let stallMs = 120_000;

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
    } else if (token === "--interval-ms" && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isFinite(parsed) && parsed >= 200) intervalMs = parsed;
      i += 1;
    } else if (token === "--stall-ms" && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isFinite(parsed) && parsed >= 1000) stallMs = parsed;
      i += 1;
    }
  }
  return { subcommand, port, workspaceRoot, dataDir, intervalMs, stallMs };
}

async function main() {
  const { subcommand, port, workspaceRoot, dataDir, intervalMs, stallMs } = parseArgs(process.argv);
  const authToken =
    process.env.YISHITANG_HARNESS_TOKEN?.trim() || crypto.randomBytes(32).toString("hex");
  const tokenFromEnv = Boolean(process.env.YISHITANG_HARNESS_TOKEN?.trim());

  if (subcommand === "serve") {
    const handle = await createHarnessServer({ port, workspaceRoot, dataDir, authToken });
    console.log(`[yishitang-harness] listening on ${handle.url}`);
    console.log(`[yishitang-harness] workspace=${workspaceRoot} dataDir=${dataDir}`);
    if (!tokenFromEnv) {
      console.log(
        "[yishitang-harness] bearer auth enabled with ephemeral token (set YISHITANG_HARNESS_TOKEN to share with a local dev UI)",
      );
    }

    const shutdown = async () => {
      await handle.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  if (subcommand === "supervise") {
    const selfPath = path.resolve(
      typeof __filename === "string" && __filename.length > 0
        ? __filename
        : (process.argv[1] ?? ""),
    );
    const harnessUrl = `http://127.0.0.1:${port}`;
    const supervisor = new HarnessSupervisor({
      dataDir,
      harnessUrl,
      authToken,
      intervalMs,
      stallTimeoutMs: stallMs,
      spawnChild: createNodeHarnessSpawner({
        cliScriptPath: selfPath,
        port,
        workspaceRoot,
        dataDir,
        authToken,
      }),
      onIncident: (incident) => {
        console.warn(`[yishitang-watchdog] ${incident.kind}: ${incident.detail}`);
      },
    });
    await supervisor.start();
    console.log(`[yishitang-watchdog] supervising ${harnessUrl} (dataDir=${dataDir})`);

    const shutdown = async () => {
      await supervisor.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  console.error(
    `未知命令: ${subcommand}。用法: yishitang <serve|supervise> [--port ${DEFAULT_HARNESS_PORT}] [--workspace DIR] [--data-dir DIR]`,
  );
  process.exit(1);
}

void main();
