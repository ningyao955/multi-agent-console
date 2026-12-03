/**
 * Browser-safe desktop updater protocol & pure semver helpers.
 * Must never import node:* or electron modules.
 */

export const GITHUB_REPO_OWNER = "ningyao955";
export const GITHUB_REPO_NAME = "multi-agent-console";
export const GITHUB_RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases`;
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/latest`;

export type UpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "downloaded"
  | "up_to_date"
  | "error"
  | "unsupported";

export interface DesktopUpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  downloadPercent?: number;
  canAutoInstall: boolean;
  checkedAt?: string;
  error?: string;
}

export interface DesktopUpdaterBridge {
  getState: () => Promise<DesktopUpdateState>;
  checkNow: () => Promise<DesktopUpdateState>;
  download: () => Promise<DesktopUpdateState>;
  installNow: () => Promise<boolean>;
  openReleasePage: () => Promise<boolean>;
  onStateChange: (listener: (state: DesktopUpdateState) => void) => () => void;
}

declare global {
  interface Window {
    __YISHITANG_UPDATER_OVERRIDE__?: DesktopUpdaterBridge;
  }
}

let updaterOverride: DesktopUpdaterBridge | null = null;

export function setDesktopUpdaterOverride(bridge: DesktopUpdaterBridge | null): void {
  updaterOverride = bridge;
}

export function getDesktopUpdaterBridge(): DesktopUpdaterBridge | null {
  if (updaterOverride) return updaterOverride;
  if (typeof window === "undefined") return null;
  if (window.__YISHITANG_UPDATER_OVERRIDE__) return window.__YISHITANG_UPDATER_OVERRIDE__;
  return window.__YISHITANG_DESKTOP__?.updater ?? null;
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, "");
}

function parseSemverParts(raw: string): { core: [number, number, number]; prerelease: string } | null {
  const cleaned = normalizeVersion(raw);
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? "",
  };
}

/** Returns true strictly when `candidate` is newer than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseSemverParts(candidate);
  const b = parseSemverParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i];
  }
  // Stable release is newer than prerelease of same version.
  if (!a.prerelease && b.prerelease) return true;
  if (a.prerelease && !b.prerelease) return false;
  return a.prerelease.localeCompare(b.prerelease) > 0;
}

export interface ParsedGitHubRelease {
  version: string;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
}

export function parseGitHubReleasePayload(raw: unknown): ParsedGitHubRelease | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const tag = typeof rec.tag_name === "string" ? rec.tag_name.trim() : "";
  const version = normalizeVersion(tag);
  if (!version || !parseSemverParts(version)) return null;
  const releaseName =
    typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : `v${version}`;
  const releaseNotes = typeof rec.body === "string" ? rec.body.trim().slice(0, 1200) : "";
  const releaseUrl =
    typeof rec.html_url === "string" && rec.html_url.startsWith("https://")
      ? rec.html_url
      : `${GITHUB_RELEASES_PAGE_URL}/tag/${encodeURIComponent(tag)}`;
  return { version, releaseName, releaseNotes, releaseUrl };
}
