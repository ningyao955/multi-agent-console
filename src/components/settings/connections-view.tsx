"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { useConsole } from "@/lib/console-store";
import { fetchCredentialProbe } from "@/lib/providers";
import { initialConnectionPhase, type ConnectionPhase } from "@/lib/providers/connection-status";
import { KeyPanel, type SharedRow } from "@/components/settings/key-panel";
import {
  fetchExternalWatchdogStatus,
  fetchIntakeLog,
  fetchIntakePolicy,
  fetchIntakeRoutes,
  harnessBaseUrl,
  updateIntakePolicy,
} from "@/lib/harness/client";
import type {
  ExternalWatchdogIncident,
  ExternalWatchdogStatus,
  IntakeLogEntry,
  IntakeMode,
  IntakePolicy,
  IntakeSource,
  LegacyImportResult,
  ThreadRouteEntry,
} from "@/lib/harness/protocol";
import {
  CLEAR_LEGACY_AFTER_IMPORT,
  DESKTOP_REQUIRED,
  EXTERNAL_WATCHDOG_MODERN,
  EXTERNAL_WATCHDOG_NOTE,
  EXTERNAL_WATCHDOG_TITLE,
  HARNESS_DESKTOP_HINT,
  HARNESS_LABEL,
  HARNESS_MODERN,
  HARNESS_STATUS_LABEL,
  IMPORT_LEGACY_BTN,
  IMPORT_LEGACY_DONE,
  INTAKE_DECISION_LABEL,
  INTAKE_MODE_LABEL,
  INTAKE_MODERN,
  INTAKE_SOURCE_LABEL,
  INTAKE_TITLE,
  LOCAL_STORAGE_MODERN,
  LOCAL_STORAGE_TITLE,
  STORAGE_WEB_HINT,
} from "@/lib/ui-terms";

async function loadSuperagentPanelData() {
  const [policy, log, routes, watchdog] = await Promise.all([
    fetchIntakePolicy(),
    fetchIntakeLog(),
    fetchIntakeRoutes(),
    fetchExternalWatchdogStatus(),
  ]);
  return { policy, log, routes, watchdog };
}

export function ConnectionsView() {
  const {
    state,
    dispatch,
    hydrated,
    harnessDataDir,
    storageMeta,
    legacyImportAvailable,
    importLegacyData,
    ingestIntakeEvent,
    refreshHarness,
  } = useConsole();
  const [phase, setPhase] = useState<ConnectionPhase>(initialConnectionPhase);
  const [shared, setShared] = useState<SharedRow[]>([]);
  const [clearAfter, setClearAfter] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<LegacyImportResult | null>(null);
  const [policy, setPolicy] = useState<IntakePolicy | null>(null);
  const [intakeLog, setIntakeLog] = useState<IntakeLogEntry[]>([]);
  const [routes, setRoutes] = useState<ThreadRouteEntry[]>([]);
  const [watchdogStatus, setWatchdogStatus] = useState<ExternalWatchdogStatus | null>(null);
  const [watchdogIncidents, setWatchdogIncidents] = useState<ExternalWatchdogIncident[]>([]);
  const [refreshingWatchdog, setRefreshingWatchdog] = useState(false);
  const [eventSource, setEventSource] = useState<IntakeSource>("user_paste");
  const [eventThread, setEventThread] = useState("github:issue#1");
  const [eventAuthor, setEventAuthor] = useState("ningyao955");
  const [eventTitle, setEventTitle] = useState("");
  const [eventBody, setEventBody] = useState("");
  const [submittingIntake, setSubmittingIntake] = useState(false);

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

  useEffect(() => {
    if (harnessStatus !== "connected") return;
    let cancelled = false;
    void loadSuperagentPanelData().then((data) => {
      if (cancelled) return;
      if (data.policy) setPolicy(data.policy);
      setIntakeLog(data.log);
      setRoutes(data.routes);
      if (data.watchdog) {
        setWatchdogStatus(data.watchdog.status);
        setWatchdogIncidents(data.watchdog.incidents);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [harnessStatus]);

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

  async function handleIntakeModeChange(nextMode: IntakeMode) {
    const updated = await updateIntakePolicy({ mode: nextMode });
    if (updated) setPolicy(updated);
  }

  async function handleSubmitIntake() {
    const title = eventTitle.trim();
    if (!title || submittingIntake) return;
    setSubmittingIntake(true);
    try {
      const projectId = state.projects[0]?.id ?? "project-demo";
      const result = await ingestIntakeEvent({
        projectId,
        source: eventSource,
        threadKey: eventThread.trim() || `paste:${Date.now()}`,
        author: eventAuthor.trim() || "值班用户",
        title,
        body: eventBody.trim() || title,
      });
      if (result) {
        setEventTitle("");
        setEventBody("");
        const [log, nextRoutes] = await Promise.all([fetchIntakeLog(), fetchIntakeRoutes()]);
        setIntakeLog(log);
        setRoutes(nextRoutes);
      }
    } finally {
      setSubmittingIntake(false);
    }
  }

  async function handleRefreshWatchdog() {
    if (refreshingWatchdog) return;
    setRefreshingWatchdog(true);
    try {
      const data = await fetchExternalWatchdogStatus();
      if (data) {
        setWatchdogStatus(data.status);
        setWatchdogIncidents(data.incidents);
      }
    } finally {
      setRefreshingWatchdog(false);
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

      <section className="project-section" aria-labelledby="intake-title" data-testid="intake-section">
        <h2 id="intake-title" className="t-md">
          {INTAKE_TITLE} <span className="t-xs muted">{INTAKE_MODERN}</span>
        </h2>
        {harnessStatus === "connected" ? (
          <div className="worker-block">
            <div className="inline-actions">
              <label className="t-sm" htmlFor="intake-mode-select">
                接单模式
              </label>
              <select
                id="intake-mode-select"
                data-testid="intake-mode-select"
                className="console-control"
                value={policy?.mode ?? "observe"}
                onChange={(event) => void handleIntakeModeChange(event.target.value as IntakeMode)}
              >
                <option value="observe">{INTAKE_MODE_LABEL.observe}</option>
                <option value="auto">{INTAKE_MODE_LABEL.auto}</option>
              </select>
              <span className="t-xs muted">
                规则版本：{policy?.policyVersion ?? "policy-v1"} · 同话题（threadKey）后续消息直接送入原差事
              </span>
            </div>
            <div className="intake-form-grid">
              <div className="intake-field">
                <label className="t-xs muted" htmlFor="intake-source-select">
                  事件来源
                </label>
                <select
                  id="intake-source-select"
                  data-testid="intake-source-select"
                  className="console-control"
                  value={eventSource}
                  onChange={(event) => setEventSource(event.target.value as IntakeSource)}
                >
                  {(["user_paste", "github_issue", "github_comment", "github_pr"] as const).map((src) => (
                    <option key={src} value={src}>
                      {INTAKE_SOURCE_LABEL[src]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="intake-field">
                <label className="t-xs muted" htmlFor="intake-thread-input">
                  话题标识 (threadKey)
                </label>
                <Input
                  id="intake-thread-input"
                  aria-label="话题标识"
                  placeholder="例如 github:issue#1"
                  value={eventThread}
                  onChange={(event) => setEventThread(event.target.value)}
                />
              </div>
              <div className="intake-field">
                <label className="t-xs muted" htmlFor="intake-author-input">
                  发起人
                </label>
                <Input
                  id="intake-author-input"
                  aria-label="发起人"
                  placeholder="发起人"
                  value={eventAuthor}
                  onChange={(event) => setEventAuthor(event.target.value)}
                />
              </div>
              <div className="intake-field">
                <label className="t-xs muted" htmlFor="intake-title-input">
                  事件标题
                </label>
                <Input
                  id="intake-title-input"
                  aria-label="事件标题"
                  data-testid="intake-title-input"
                  placeholder="事件标题或粘贴的用户消息"
                  value={eventTitle}
                  onChange={(event) => setEventTitle(event.target.value)}
                />
              </div>
              <div className="intake-field">
                <label className="t-xs muted" htmlFor="intake-body-input">
                  补充正文（可选）
                </label>
                <Input
                  id="intake-body-input"
                  aria-label="补充正文"
                  data-testid="intake-body-input"
                  placeholder="上下文或需求细节（留空则沿用标题）"
                  value={eventBody}
                  onChange={(event) => setEventBody(event.target.value)}
                />
              </div>
              <div className="intake-field">
                <Button
                  type="button"
                  variant="outline"
                  data-testid="intake-submit-btn"
                  disabled={!eventTitle.trim() || submittingIntake}
                  onClick={() => void handleSubmitIntake()}
                >
                  {submittingIntake ? "评估中…" : "送入接单评估"}
                </Button>
              </div>
            </div>
            {routes.length > 0 ? (
              <div className="intake-routes-list" data-testid="intake-routes-list">
                <span className="t-xs muted">已绑定话题直通（{routes.length} 条）</span>
                <ul className="trace-list">
                  {routes.slice(-6).reverse().map((route) => (
                    <li key={route.threadKey}>
                      <span className="t-xs mono">{route.threadKey}</span> →{" "}
                      <span className="t-xs mono">{route.taskId}</span>{" "}
                      <span className="t-xs muted">({route.policyVersion})</span>{" "}
                      <Link className="t-xs" href={`/projects/${route.projectId}/tasks`}>
                        查看差事
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {intakeLog.length > 0 ? (
              <ul className="trace-list" data-testid="intake-log-list" style={{ marginTop: 8 }}>
                {[...intakeLog].reverse().slice(0, 8).map((entry) => (
                  <li key={entry.id}>
                    <span className="t-sm">
                      [{INTAKE_DECISION_LABEL[entry.decision]}]
                    </span>{" "}
                    {entry.event.title} · <span className="t-xs muted">{entry.reason}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="t-xs muted" style={{ marginTop: 8 }}>
                暂无接单评估记录。默认处于「观察模式」，仅记录「本来会接」而不擅自开单。
              </p>
            )}
          </div>
        ) : (
          <div className="alert-row">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">连接本机引擎后可切换观察/自动接单模式并查看评估日志。</span>
          </div>
        )}
      </section>

      <section className="project-section" aria-labelledby="ext-watchdog-title" data-testid="external-watchdog-section">
        <h2 id="ext-watchdog-title" className="t-md">
          {EXTERNAL_WATCHDOG_TITLE} <span className="t-xs muted">{EXTERNAL_WATCHDOG_MODERN}</span>
        </h2>
        <div className="alert-row" data-testid="external-watchdog-card">
          <strong>
            {harnessStatus === "connected"
              ? watchdogStatus?.active
                ? `运行中（${watchdogStatus.state}）`
                : "未启用外部监护（独立模式）"
              : DESKTOP_REQUIRED}
          </strong>
          <span className="t-sm muted">{EXTERNAL_WATCHDOG_NOTE}</span>
          {harnessStatus === "connected" && watchdogStatus ? (
            <span className="t-xs mono">
              已重启 {watchdogStatus.restartCount} 次
              {watchdogStatus.lastIncident ? ` · 最近事件：${watchdogStatus.lastIncident.detail}` : ""}
            </span>
          ) : null}
          {watchdogIncidents.length > 0 ? (
            <span className="t-xs muted">累计监护记录 {watchdogIncidents.length} 条</span>
          ) : null}
          {harnessStatus === "connected" ? (
            <Button
              type="button"
              variant="outline"
              data-testid="watchdog-refresh-btn"
              disabled={refreshingWatchdog}
              onClick={() => void handleRefreshWatchdog()}
            >
              {refreshingWatchdog ? "刷新中…" : "刷新状态"}
            </Button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
