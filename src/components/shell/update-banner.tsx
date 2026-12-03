"use client";

import { useEffect, useState } from "react";
import { Download, RefreshCw, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  getDesktopUpdaterBridge,
  type DesktopUpdateState,
} from "@/lib/harness/updater";
import {
  APP_UPDATE_LATER_BTN,
  APP_UPDATE_NOW_BTN,
  APP_UPDATE_OPEN_PAGE_BTN,
  APP_UPDATE_RESTART_BTN,
} from "@/lib/ui-terms";

export function UpdateBanner() {
  const [update, setUpdate] = useState<DesktopUpdateState | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);

  useEffect(() => {
    const bridge = getDesktopUpdaterBridge();
    if (!bridge) return;
    let cancelled = false;
    void bridge.getState().then((initial) => {
      if (!cancelled) setUpdate(initial);
    });
    const unsubscribe = bridge.onStateChange((next) => {
      if (!cancelled) setUpdate(next);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  if (!update) return null;

  const isVisiblePhase =
    update.phase === "available" ||
    update.phase === "downloading" ||
    update.phase === "downloaded";

  if (!isVisiblePhase) return null;
  if (
    update.phase === "available" &&
    dismissedVersion &&
    dismissedVersion === (update.latestVersion ?? "")
  ) {
    return null;
  }

  const bridge = getDesktopUpdaterBridge();
  const nextLabel = update.latestVersion ? `v${update.latestVersion}` : "新版本";
  const pct = Math.min(100, Math.max(0, Math.round(update.downloadPercent ?? 0)));

  return (
    <div
      className="update-banner"
      role="status"
      aria-live="polite"
      data-testid="desktop-update-banner"
      data-phase={update.phase}
    >
      <div className="update-banner-main">
        {update.phase === "downloaded" ? (
          <RefreshCw size={15} className="update-banner-icon is-ready" aria-hidden="true" />
        ) : update.phase === "downloading" ? (
          <Download size={15} className="update-banner-icon" aria-hidden="true" />
        ) : (
          <Sparkles size={15} className="update-banner-icon" aria-hidden="true" />
        )}

        <div className="update-banner-copy">
          {update.phase === "available" ? (
            <span className="t-sm">
              发现新版本 <strong>{nextLabel}</strong>（当前 v{update.currentVersion}），升级不会清除本地数据与密钥。
            </span>
          ) : update.phase === "downloading" ? (
            <>
              <span className="t-sm">
                正在下载新版本 <strong>{nextLabel}</strong>（<span className="tabular">{pct}%</span>）…
              </span>
              <span className="update-progress-track" aria-hidden="true">
                <span className="update-progress-fill" style={{ width: `${pct}%` }} />
              </span>
            </>
          ) : (
            <span className="t-sm">
              新版本 <strong>{nextLabel}</strong> 已就绪，重启软件即可完成更新。
            </span>
          )}
        </div>
      </div>

      <div className="update-banner-actions">
        {update.phase === "available" ? (
          <>
            <Button
              type="button"
              data-testid="update-banner-action"
              onClick={() => {
                if (!bridge) return;
                if (update.canAutoInstall) void bridge.download();
                else void bridge.openReleasePage();
              }}
            >
              {update.canAutoInstall ? APP_UPDATE_NOW_BTN : APP_UPDATE_OPEN_PAGE_BTN}
            </Button>
            <button
              type="button"
              className="update-dismiss-btn"
              data-testid="update-banner-dismiss"
              aria-label={APP_UPDATE_LATER_BTN}
              onClick={() => setDismissedVersion(update.latestVersion ?? "dismissed")}
            >
              <X size={14} aria-hidden="true" />
              <span>{APP_UPDATE_LATER_BTN}</span>
            </button>
          </>
        ) : update.phase === "downloaded" ? (
          <Button
            type="button"
            data-testid="update-banner-restart"
            onClick={() => {
              void bridge?.installNow();
            }}
          >
            {APP_UPDATE_RESTART_BTN}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
