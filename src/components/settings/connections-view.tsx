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
import { SuperagentV2Panels } from "@/components/settings/superagent-v2-panels";
import {
  deleteHarnessKey,
  deleteTaskWorkspace,
  fetchExternalWatchdogStatus,
  fetchGitHubPollerStatus,
  fetchIntakeLog,
  fetchIntakePolicy,
  fetchIntakeRoutes,
  fetchTaskWorkspaces,
  harnessBaseUrl,
  saveHarnessKey,
  triggerGitHubPollNow,
  updateGitHubPollerConfig,
  updateIntakePolicy,
} from "@/lib/harness/client";
import type {
  ExternalWatchdogIncident,
  ExternalWatchdogStatus,
  GitHubPollRunResult,
  GitHubPollerStatus,
  IntakeLogEntry,
  IntakeMode,
  IntakePolicy,
  IntakeSource,
  LegacyImportResult,
  TaskWorkspaceInfo,
  ThreadRouteEntry,
} from "@/lib/harness/protocol";
import {
  getDesktopUpdaterBridge,
  type DesktopUpdateState,
} from "@/lib/harness/updater";
import {
  APP_UPDATE_CHECK_BTN,
  APP_UPDATE_MODERN,
  APP_UPDATE_NOTE,
  APP_UPDATE_NOW_BTN,
  APP_UPDATE_OPEN_PAGE_BTN,
  APP_UPDATE_RESTART_BTN,
  APP_UPDATE_TITLE,
  CLEAR_LEGACY_AFTER_IMPORT,
  DESKTOP_REQUIRED,
  EXTERNAL_WATCHDOG_MODERN,
  EXTERNAL_WATCHDOG_NOTE,
  EXTERNAL_WATCHDOG_TITLE,
  GITHUB_POLLER_MODERN,
  GITHUB_POLLER_NOTE,
  GITHUB_POLLER_TITLE,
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
  WORKTREE_MODERN,
  WORKTREE_NOTE,
  WORKTREE_TITLE,
} from "@/lib/ui-terms";

async function loadSuperagentPanelData() {
  const [policy, log, routes, watchdog, poller, workspaces] = await Promise.all([
    fetchIntakePolicy(),
    fetchIntakeLog(),
    fetchIntakeRoutes(),
    fetchExternalWatchdogStatus(),
    fetchGitHubPollerStatus(),
    fetchTaskWorkspaces(),
  ]);
  return { policy, log, routes, watchdog, poller, workspaces };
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
  const [clearAfter, setClearAfter] = useState(true);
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
  const [pollerStatus, setPollerStatus] = useState<GitHubPollerStatus | null>(null);
  const [pollerEnabled, setPollerEnabled] = useState(false);
  const [pollerRepos, setPollerRepos] = useState("");
  const [pollerInterval, setPollerInterval] = useState("120");
  const [pollerIssues, setPollerIssues] = useState(true);
  const [pollerPrs, setPollerPrs] = useState(true);
  const [pollerComments, setPollerComments] = useState(true);
  const [githubTokenInput, setGithubTokenInput] = useState("");
  const [githubTokenError, setGithubTokenError] = useState<string | null>(null);
  const [savingPoller, setSavingPoller] = useState(false);
  const [pollingNow, setPollingNow] = useState(false);
  const [lastPollSummary, setLastPollSummary] = useState<GitHubPollRunResult | null>(null);
  const [workspaces, setWorkspaces] = useState<TaskWorkspaceInfo[]>([]);
  const [refreshingWorkspaces, setRefreshingWorkspaces] = useState(false);
  const [updateState, setUpdateState] = useState<DesktopUpdateState | null>(null);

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
      if (data.poller) {
        setPollerStatus(data.poller);
        setPollerEnabled(data.poller.config.enabled);
        setPollerRepos(data.poller.config.repos.join(", "));
        setPollerInterval(String(data.poller.config.intervalSeconds));
        setPollerIssues(data.poller.config.includeIssues);
        setPollerPrs(data.poller.config.includePullRequests);
        setPollerComments(data.poller.config.includeComments);
      }
      setWorkspaces(data.workspaces);
    });
    return () => {
      cancelled = true;
    };
  }, [harnessStatus]);

  useEffect(() => {
    const bridge = getDesktopUpdaterBridge();
    if (!bridge) return;
    let cancelled = false;
    void bridge.getState().then((initial) => {
      if (!cancelled) setUpdateState(initial);
    });
    const unsubscribe = bridge.onStateChange((next) => {
      if (!cancelled) setUpdateState(next);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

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

  async function handleSavePoller() {
    if (savingPoller) return;
    setSavingPoller(true);
    try {
      const repos = pollerRepos
        .split(/[\s,，]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      const projectId = state.projects[0]?.id ?? "project-demo";
      const updated = await updateGitHubPollerConfig({
        enabled: pollerEnabled,
        projectId,
        repos,
        intervalSeconds: Number(pollerInterval) || 120,
        includeIssues: pollerIssues,
        includePullRequests: pollerPrs,
        includeComments: pollerComments,
      });
      if (updated) {
        setPollerStatus(updated);
        setPollerRepos(updated.config.repos.join(", "));
        setPollerInterval(String(updated.config.intervalSeconds));
      }
    } finally {
      setSavingPoller(false);
    }
  }

  async function handleSaveGitHubToken() {
    const trimmed = githubTokenInput.trim();
    if (!trimmed) return;
    setGithubTokenError(null);
    const saved = await saveHarnessKey("github", trimmed);
    if (saved?.present) {
      setGithubTokenInput("");
      const nextStatus = await fetchGitHubPollerStatus();
      if (nextStatus) setPollerStatus(nextStatus);
    } else {
      setGithubTokenError(saved?.error ?? "本机密钥加密保存失败，已拒绝明文落盘。");
    }
  }

  async function handleClearGitHubToken() {
    const ok = await deleteHarnessKey("github");
    if (ok) {
      const nextStatus = await fetchGitHubPollerStatus();
      if (nextStatus) setPollerStatus(nextStatus);
    }
  }

  async function handlePollNow() {
    if (pollingNow) return;
    setPollingNow(true);
    try {
      const run = await triggerGitHubPollNow();
      if (run) {
        setLastPollSummary(run);
        setPollerStatus(run.status);
        const [log, nextRoutes] = await Promise.all([fetchIntakeLog(), fetchIntakeRoutes()]);
        setIntakeLog(log);
        setRoutes(nextRoutes);
      }
    } finally {
      setPollingNow(false);
    }
  }

  async function handleRefreshWorkspaces() {
    if (refreshingWorkspaces) return;
    setRefreshingWorkspaces(true);
    try {
      setWorkspaces(await fetchTaskWorkspaces());
    } finally {
      setRefreshingWorkspaces(false);
    }
  }

  async function handleDeleteWorkspace(taskId: string) {
    const ok = await deleteTaskWorkspace(taskId);
    if (ok) {
      setWorkspaces((prev) => prev.filter((item) => item.taskId !== taskId));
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
                    data-testid="clear-legacy-checkbox"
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

      <section className="project-section" aria-labelledby="gh-poller-title" data-testid="github-poller-section">
        <h2 id="gh-poller-title" className="t-md">
          {GITHUB_POLLER_TITLE} <span className="t-xs muted">{GITHUB_POLLER_MODERN}</span>
        </h2>
        {harnessStatus === "connected" ? (
          <div className="worker-block" data-testid="github-poller-card">
            <p className="t-sm muted">{GITHUB_POLLER_NOTE}</p>
            <div className="intake-form-grid">
              <div className="intake-field">
                <label className="t-xs muted" htmlFor="poller-repos-input">
                  监控仓库（owner/repo，逗号分隔）
                </label>
                <Input
                  id="poller-repos-input"
                  data-testid="poller-repos-input"
                  placeholder="例如 ningyao955/multi-agent-console"
                  value={pollerRepos}
                  onChange={(event) => setPollerRepos(event.target.value)}
                />
              </div>
              <div className="intake-field">
                <label className="t-xs muted" htmlFor="poller-interval-input">
                  轮询间隔（秒，最低 30）
                </label>
                <Input
                  id="poller-interval-input"
                  data-testid="poller-interval-input"
                  type="number"
                  min={30}
                  max={3600}
                  value={pollerInterval}
                  onChange={(event) => setPollerInterval(event.target.value)}
                />
              </div>
              <div className="intake-field">
                <label className="t-xs muted" htmlFor="poller-token-input">
                  GitHub Token（可选，私有库或提高限额）
                </label>
                <div className="inline-actions">
                  <Input
                    id="poller-token-input"
                    data-testid="poller-token-input"
                    type="password"
                    placeholder={
                      pollerStatus?.tokenPresent
                        ? `已存 ${pollerStatus.tokenTail ? `····${pollerStatus.tokenTail}` : "Token"}（留空保持不变）`
                        : "粘贴 ghp_… 或 github_pat_…"
                    }
                    value={githubTokenInput}
                    onChange={(event) => setGithubTokenInput(event.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="poller-token-save"
                    disabled={!githubTokenInput.trim()}
                    onClick={() => void handleSaveGitHubToken()}
                  >
                    存入 Token
                  </Button>
                  {pollerStatus?.tokenPresent ? (
                    <Button
                      type="button"
                      variant="outline"
                      data-testid="poller-token-clear"
                      onClick={() => void handleClearGitHubToken()}
                    >
                      清除
                    </Button>
                  ) : null}
                </div>
                {githubTokenError ? (
                  <p className="t-xs" role="alert" data-testid="poller-token-error">
                    {githubTokenError}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="inline-actions" style={{ marginTop: 8 }}>
              <label className="switch-row">
                <input
                  type="checkbox"
                  data-testid="poller-enabled-toggle"
                  checked={pollerEnabled}
                  onChange={(event) => setPollerEnabled(event.target.checked)}
                />
                <span className="t-sm">开启后台自动轮询</span>
              </label>
              <label className="switch-row">
                <input
                  type="checkbox"
                  checked={pollerIssues}
                  onChange={(event) => setPollerIssues(event.target.checked)}
                />
                <span className="t-xs">Issues</span>
              </label>
              <label className="switch-row">
                <input
                  type="checkbox"
                  checked={pollerPrs}
                  onChange={(event) => setPollerPrs(event.target.checked)}
                />
                <span className="t-xs">PR</span>
              </label>
              <label className="switch-row">
                <input
                  type="checkbox"
                  checked={pollerComments}
                  onChange={(event) => setPollerComments(event.target.checked)}
                />
                <span className="t-xs">评论跟进</span>
              </label>
              <Button
                type="button"
                variant="outline"
                data-testid="poller-save-btn"
                disabled={savingPoller}
                onClick={() => void handleSavePoller()}
              >
                {savingPoller ? "保存中…" : "保存轮询配置"}
              </Button>
              <Button
                type="button"
                data-testid="poller-run-now-btn"
                disabled={pollingNow}
                onClick={() => void handlePollNow()}
              >
                {pollingNow ? "拉取中…" : "立即轮询一次"}
              </Button>
            </div>

            <p className="t-xs muted" data-testid="poller-status-line" style={{ marginTop: 8 }}>
              状态：{pollerStatus?.running ? `后台运行中（每 ${pollerStatus.config.intervalSeconds} 秒）` : "未启动"}
              {" · "}累计轮询 {pollerStatus?.totalPolls ?? 0} 次 · 已送入接单 {pollerStatus?.processedCount ?? 0} 条
              {pollerStatus?.tokenPresent
                ? ` · Token ${pollerStatus.tokenTail ? `····${pollerStatus.tokenTail}` : "已存"}`
                : " · 未填 Token（公开仓库可用）"}
              {lastPollSummary
                ? ` · 本次处理 ${lastPollSummary.processedItems} 条（接单 ${lastPollSummary.acceptedCount} / 观察 ${lastPollSummary.observedCount} / 直通 ${lastPollSummary.followupCount}）`
                : ""}
              {pollerStatus?.lastError ? ` · 最近异常：${pollerStatus.lastError}` : ""}
            </p>
          </div>
        ) : (
          <div className="alert-row">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">连接本机引擎后可启用 GitHub Issue / PR 后台自动轮询。</span>
          </div>
        )}
      </section>

      <section className="project-section" aria-labelledby="worktree-title" data-testid="worktree-section">
        <h2 id="worktree-title" className="t-md">
          {WORKTREE_TITLE} <span className="t-xs muted">{WORKTREE_MODERN}</span>
        </h2>
        {harnessStatus === "connected" ? (
          <div className="worker-block" data-testid="worktree-list-card">
            <div className="inline-actions">
              <span className="t-sm muted">{WORKTREE_NOTE}</span>
              <Button
                type="button"
                variant="outline"
                data-testid="worktree-refresh-btn"
                disabled={refreshingWorkspaces}
                onClick={() => void handleRefreshWorkspaces()}
              >
                {refreshingWorkspaces ? "刷新中…" : "刷新列表"}
              </Button>
            </div>
            {workspaces.length === 0 ? (
              <p className="t-xs muted" style={{ marginTop: 8 }}>
                暂无活动中的隔离工作区；有差事在本机引擎启动后会自动生成对应分支或目录。
              </p>
            ) : (
              <ul className="trace-list" data-testid="worktree-items-list" style={{ marginTop: 8 }}>
                {workspaces.map((ws) => (
                  <li key={ws.taskId} className="alert-row">
                    <span className="t-xs mono">{ws.taskId}</span>
                    <span className="t-xs">
                      {ws.mode === "git_worktree" ? `git worktree · ${ws.branchName ?? ""}` : "独立目录"}
                    </span>
                    <span className="t-xs muted mono truncate-1">{ws.workspaceDir}</span>
                    <Button
                      type="button"
                      variant="outline"
                      data-testid={`worktree-delete-${ws.taskId}`}
                      onClick={() => void handleDeleteWorkspace(ws.taskId)}
                    >
                      清理
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div className="alert-row">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">连接本机引擎后可查看和清理每笔差事的独立 Git Worktree 分支工作区。</span>
          </div>
        )}
      </section>

      <SuperagentV2Panels
        harnessStatus={harnessStatus}
        projects={state.projects.map((p) => ({ id: p.id, name: p.name }))}
      />

      <section className="project-section" aria-labelledby="app-update-title" data-testid="app-update-section">
        <h2 id="app-update-title" className="t-md">
          {APP_UPDATE_TITLE} <span className="t-xs muted">{APP_UPDATE_MODERN}</span>
        </h2>
        {updateState ? (
          <div className="alert-row" data-testid="app-update-card">
            <strong className="mono">v{updateState.currentVersion}</strong>
            <span className="t-sm" data-testid="app-update-status">
              {updateState.phase === "checking"
                ? "正在检查新版本…"
                : updateState.phase === "available"
                  ? `发现新版本 v${updateState.latestVersion ?? ""}`
                  : updateState.phase === "downloading"
                    ? `正在下载新版本 v${updateState.latestVersion ?? ""}（${Math.round(updateState.downloadPercent ?? 0)}%）`
                    : updateState.phase === "downloaded"
                      ? `新版本 v${updateState.latestVersion ?? ""} 已下载完成，重启即可更新`
                      : updateState.phase === "up_to_date"
                        ? "当前已是最新版本"
                        : updateState.phase === "error"
                          ? `检查更新失败：${updateState.error ?? "网络异常"}`
                          : "已就绪（启动时自动检查更新）"}
            </span>
            <span className="t-sm muted">{APP_UPDATE_NOTE}</span>
            <div className="inline-actions">
              <Button
                type="button"
                variant="outline"
                data-testid="check-updates-btn"
                disabled={updateState.phase === "checking" || updateState.phase === "downloading"}
                onClick={() => {
                  const bridge = getDesktopUpdaterBridge();
                  if (bridge) void bridge.checkNow();
                }}
              >
                {updateState.phase === "checking" ? "检查中…" : APP_UPDATE_CHECK_BTN}
              </Button>
              {updateState.phase === "available" ? (
                <Button
                  type="button"
                  data-testid="connections-update-now-btn"
                  onClick={() => {
                    const bridge = getDesktopUpdaterBridge();
                    if (!bridge) return;
                    if (updateState.canAutoInstall) void bridge.download();
                    else void bridge.openReleasePage();
                  }}
                >
                  {updateState.canAutoInstall ? APP_UPDATE_NOW_BTN : APP_UPDATE_OPEN_PAGE_BTN}
                </Button>
              ) : null}
              {updateState.phase === "downloaded" ? (
                <Button
                  type="button"
                  data-testid="connections-restart-update-btn"
                  onClick={() => {
                    void getDesktopUpdaterBridge()?.installNow();
                  }}
                >
                  {APP_UPDATE_RESTART_BTN}
                </Button>
              ) : null}
              {updateState.phase === "error" ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    void getDesktopUpdaterBridge()?.openReleasePage();
                  }}
                >
                  {APP_UPDATE_OPEN_PAGE_BTN}
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="alert-row" data-testid="app-update-web-card">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">
              桌面版支持启动自动检测新版本与一键重启升级；网页版刷新浏览器即自动使用最新版本。
            </span>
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
