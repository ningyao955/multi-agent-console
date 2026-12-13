export type GuardResult = { ok: true } | { ok: false; status: 403 | 415 };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

export interface GuardInput {
  method: string;
  host: string | null;
  origin: string | null;
  contentType: string | null;
  secFetchSite?: string | null;
  forwardedProto?: string | null;
  requestUrl?: string | null;
  allowedHosts?: string | null;
}

/**
 * Local and deployed host guard.
 * localhost and 127.0.0.1 stay on http. Any other host must be HTTPS, allow
 * same-origin GET without an Origin header, and require an Origin of
 * https://that-host on non-GET requests (and whenever Origin is sent).
 * A cross-site fetch is refused even when the Origin matches.
 */
export function authorizeLocal(input: GuardInput): GuardResult {
  const host = input.host?.trim() ?? "";
  const parsed = splitHost(host);
  if (!parsed || !hostAllowed(parsed, input.allowedHosts, requestIsHttps(input))) {
    return { ok: false, status: 403 };
  }
  const https = requestIsHttps(input);
  if (!parsed.local && !https) return { ok: false, status: 403 };
  if (!parsed.local) {
    if (input.origin != null && input.origin !== expectedOrigin(parsed, true)) {
      return { ok: false, status: 403 };
    }
  } else if (input.origin != null && input.origin !== `http://${host}`) {
    return { ok: false, status: 403 };
  }
  if (input.secFetchSite?.trim().toLowerCase() === "cross-site") return { ok: false, status: 403 };
  const method = input.method.toUpperCase();
  if (method === "GET") return { ok: true };
  if (!input.origin) return { ok: false, status: 403 };
  const contentType = input.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (contentType !== "application/json") return { ok: false, status: 415 };
  return { ok: true };
}

export function guardHeaders(
  request: Request,
  allowedHosts?: string | null,
): GuardResult {
  return authorizeLocal({
    method: request.method,
    host: request.headers.get("host"),
    origin: request.headers.get("origin"),
    contentType: request.headers.get("content-type"),
    secFetchSite: request.headers.get("sec-fetch-site"),
    forwardedProto: request.headers.get("x-forwarded-proto"),
    requestUrl: request.url,
    allowedHosts,
  });
}

interface ParsedHost {
  hostname: string;
  port: string | null;
  local: boolean;
}

function splitHost(host: string): ParsedHost | null {
  if (!host || host.startsWith("[")) return null;
  const colon = host.lastIndexOf(":");
  let hostname = host;
  let port: string | null = null;
  if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) {
    hostname = host.slice(0, colon);
    port = host.slice(colon + 1);
  }
  hostname = hostname.toLowerCase();
  if (!hostname) return null;
  return { hostname, port, local: LOCAL_HOSTS.has(hostname) };
}

function requestIsHttps(input: GuardInput): boolean {
  const forwarded = input.forwardedProto?.split(",")[0]?.trim().toLowerCase();
  if (forwarded) return forwarded === "https";
  if (!input.requestUrl) return false;
  try {
    return new URL(input.requestUrl).protocol === "https:";
  } catch {
    return false;
  }
}

function effectivePort(parsed: ParsedHost, https: boolean): string {
  if (parsed.port) return parsed.port;
  return https ? "443" : "80";
}

function hostAllowed(parsed: ParsedHost, allowlist: string | null | undefined, https: boolean): boolean {
  if (parsed.local) return true;
  if (!allowlist?.trim()) return false;
  const port = effectivePort(parsed, https);
  for (const entry of allowlist.split(",")) {
    const token = entry.trim().toLowerCase();
    if (!token) continue;
    const listed = splitHost(token);
    if (!listed || listed.local) continue;
    if (listed.port) {
      if (listed.hostname === parsed.hostname && listed.port === port) return true;
    } else if (listed.hostname === parsed.hostname && port === "443") {
      return true;
    }
  }
  return false;
}

function expectedOrigin(parsed: ParsedHost, https: boolean): string {
  const port = effectivePort(parsed, https);
  if (!parsed.port || port === "443") return `https://${parsed.hostname}`;
  return `https://${parsed.hostname}:${port}`;
}
