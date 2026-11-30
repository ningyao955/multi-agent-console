/** Stored projects and unread dots stay off the first paint so it matches the server. */
export function consoleContentReady(mounted: boolean): boolean {
  return mounted;
}

export function projectsForFirstPaint<T>(mounted: boolean, projects: T[]): T[] {
  return consoleContentReady(mounted) ? projects : [];
}

export function showUnreadDot(mounted: boolean, unread: boolean): boolean {
  return consoleContentReady(mounted) && unread;
}
