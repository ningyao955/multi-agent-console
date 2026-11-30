/** First paint of the connections page. Credentials are not known yet. */
export type ConnectionPhase = "loading" | "ready" | "unreachable";

export function initialConnectionPhase(): ConnectionPhase {
  return "loading";
}

/**
 * Server HTML and the client's first render both use "loading", so a key that
 * is already configured cannot flip the row from 未配置 to 已配置 during hydration.
 * A failed credentials request is "unreachable", not "未配置".
 */
export function apiConnectionLabel(phase: ConnectionPhase, configured: boolean): string {
  if (phase === "loading") return "检查中";
  if (phase === "unreachable") return "服务端不可达";
  return configured ? "已配置" : "未配置";
}

export function apiConnectionHint(phase: ConnectionPhase, configuredHint: string): string {
  if (phase === "unreachable") return "暂时无法确认是否已配置。服务端恢复后再看。";
  return configuredHint;
}
