import net from "node:net";
import path from "node:path";

export async function findFreePort(preferredPort: number, host = "127.0.0.1"): Promise<number> {
  const tryPort = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.once("error", reject);
      server.listen(port, host, () => {
        const address = server.address();
        const bound = typeof address === "object" && address ? address.port : port;
        server.close((err) => (err ? reject(err) : resolve(bound)));
      });
    });

  if (preferredPort > 0) {
    try {
      return await tryPort(preferredPort);
    } catch {
      // Fall back to OS-assigned ephemeral port
    }
  }
  return tryPort(0);
}

export function parseHarnessUrlArg(argv: string[]): string | null {
  for (const arg of argv) {
    if (arg.startsWith("--yishitang-harness-url=")) {
      const value = arg.slice("--yishitang-harness-url=".length).trim();
      if (value) return value.replace(/\/+$/, "");
    }
  }
  return null;
}

export async function waitForHttpReady(
  url: string,
  timeoutMs = 15_000,
  options?: { headers?: Record<string, string> },
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        headers: options?.headers,
        signal: AbortSignal.timeout(1_500),
      });
      if (res.ok || res.status < 500) return true;
    } catch {
      // Not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

export interface ResolvedElectronPaths {
  harnessCliPath: string;
  standaloneDir: string;
  standaloneServerPath: string;
  preloadPath: string;
}

export function resolveAppPaths(input: {
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
  distDir: string;
}): ResolvedElectronPaths {
  const standaloneDir = input.isPackaged
    ? path.join(input.resourcesPath, "next-standalone")
    : path.join(input.appPath, "dist-electron", "next-standalone");
  return {
    harnessCliPath: path.join(input.distDir, "harness-cli.cjs"),
    standaloneDir,
    standaloneServerPath: path.join(standaloneDir, "server.js"),
    preloadPath: path.join(input.distDir, "preload.cjs"),
  };
}
