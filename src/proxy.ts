import { NextResponse, type NextRequest } from "next/server";

/**
 * script-src carries a per-request nonce plus strict-dynamic so Next's
 * hydration scripts run without a third-party host. style-src stays
 * 'unsafe-inline' because React style props and Next's injected CSS do not
 * share one nonce; a style injection is a much smaller risk than a script.
 */
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const isDev = process.env.NODE_ENV === "development";
  const host = (request.headers.get("host") ?? "").split(":")[0]?.toLowerCase() ?? "";
  const isLocal = isDev || host === "127.0.0.1" || host === "localhost";
  const connectSrc = isLocal
    ? "connect-src 'self' http://127.0.0.1:* http://localhost:*"
    : "connect-src 'self'";
  const contentSecurityPolicy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    connectSrc,
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", contentSecurityPolicy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", contentSecurityPolicy);
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
