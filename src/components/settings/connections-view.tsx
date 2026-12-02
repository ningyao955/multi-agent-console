"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { useConsole } from "@/lib/console-store";
import { fetchCredentialProbe } from "@/lib/providers";
import { initialConnectionPhase, type ConnectionPhase } from "@/lib/providers/connection-status";
import { KeyPanel, type SharedRow } from "@/components/settings/key-panel";
import { harnessBaseUrl } from "@/lib/harness/client";
import type { LegacyImportResult } from "@/lib/harness/protocol";
import {
  CLEAR_LEGACY_AFTER_IMPORT,
  DESKTOP_REQUIRED,
  HARNESS_DESKTOP_HINT,
  HARNESS_LABEL,
  HARNESS_MODERN,
  HARNESS_STATUS_LABEL,
  IMPORT_LEGACY_BTN,
  IMPORT_LEGACY_DONE,
  LOCAL_STORAGE_MODERN,
  LOCAL_STORAGE_TITLE,
  STORAGE_WEB_HINT,
} from "@/lib/ui-terms";

export function ConnectionsView() {
  const {
    state,
    dispatch,
    hydrated,
    harnessDataDir,
    storageMeta,
    legacyImportAvailable,
    importLegacyData,
    refreshHarness,
  } = useConsole();
  const [phase, setPhase] = useState<ConnectionPhase>(initialConnectionPhase);
  const [shared, setShared] = useState<SharedRow[]>([]);
  const [clearAfter, setClearAfter] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<LegacyImportResult | null>(null);
  const harnessStatus = state.harnessStatus ?? "checking";

  useEffect(() => {
    let cancelled = false;
    void fetchCredentialProbe().then((probe) => {
      if (cancelled) return;
      dispatch({ type: "apply-credential-probe", probe });
      setShared(probe.ok ? probe.shared : []);
      setPhase(probe.ok ? "ready" : "unreachable");
    });
    return () => {
      cancelled = true;
    };
  }, [dispatch]);

  if (!hydrated) {
    return (
      <div className="page wizard">
        <h1 className="page-title">通联</h1>
        <KeyPanel shared={[]} reachable />
        <DataPlaceholder />
      </div>
    );
  }

  async function handleImportLegacy() {
    if (importing) return;
    setImporting(true);
    try {
      const res = await importLegacyData(clearAfter);
      if (res) setImportResult(res);
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="page wizard">
      <h1 className="page-title">通联</h1>
      <KeyPanel shared={shared} reachable={phase !== "unreachable"} />
      <section className="project-section" aria-labelledby="harness-title">
        <h2 id="harness-title" className="t-md">
          {HARNESS_LABEL} <span className="t-xs muted">{HARNESS_MODERN}</span>
        </h2>
        <div className="alert-row" data-testid="harness-status-card">
          <strong>{harnessBaseUrl().replace(/^https?:\/\//, "")}</strong>
          <span className="t-sm" data-testid="harness-status-label">
            {HARNESS_STATUS_LABEL[harnessStatus]}
          </span>
          <span className="t-sm muted">
            {harnessStatus === "connected"
              ? "已连接本机常驻引擎，所有模型调用均走 HTTP API，不接入本机 CLI。"
              : harnessStatus === "web_only"
                ? `${DESKTOP_REQUIRED}。${HARNESS_DESKTOP_HINT}`
                : "本机未检测到引擎进程。在项目目录运行 npm run harness 后点重新探测。"}
          </span>
          {harnessStatus !== "web_only" ? (
            <Button type="button" variant="outline" onClick={() => void refreshHarness()}>
              重新探测
            </Button>
          ) : null}
        </div>
      </section>
      <section className="project-section" aria-labelledby="storage-title" data-testid="local-storage-section">
        <h2 id="storage-title" className="t-md">
          {LOCAL_STORAGE_TITLE} <span className="t-xs muted">{LOCAL_STORAGE_MODERN}</span>
        </h2>
        {harnessStatus === "connected" ? (
          <div className="alert-row" data-testid="storage-connected-card">
            <strong className="mono">{harnessDataDir ?? "~/.yishitang"}</strong>
            <span className="t-sm">已启用本地文件存储（state.json / keys.json / sessions/*.ndjson）</span>
            {storageMeta?.importedLegacyAt ? (
              <span className="t-sm muted" data-testid="legacy-imported-note">
                {IMPORT_LEGACY_DONE}
                {importResult
                  ? `（项目 ${importResult.importedProjects}、差事 ${importResult.importedTasks}、密钥 ${importResult.importedKeyCount}）`
                  : ""}
              </span>
            ) : null}
            {legacyImportAvailable ? (
              <div className="inline-actions">
                <label className="switch-row">
                  <input
                    type="checkbox"
                    checked={clearAfter}
                    onChange={(event) => setClearAfter(event.target.checked)}
                  />
                  <span className="t-sm">{CLEAR_LEGACY_AFTER_IMPORT}</span>
                </label>
                <Button
                  type="button"
                  data-testid="import-legacy-btn"
                  disabled={importing}
                  onClick={() => void handleImportLegacy()}
                >
                  {importing ? "导入中…" : IMPORT_LEGACY_BTN}
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="alert-row" data-testid="storage-web-card">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">{STORAGE_WEB_HINT}</span>
          </div>
        )}
      </section>
    </div>
  );
}
