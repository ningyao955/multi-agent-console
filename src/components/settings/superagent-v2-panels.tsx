"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  addMemory,
  deleteMemory,
  fetchBudgetSnapshot,
  fetchCiHealerStatus,
  fetchMemories,
  fetchSandboxStatus,
  resetCiHealerAttempts,
  resetDailyBudget,
  triggerCiHealerPollNow,
  updateBudgetPolicy,
  updateCiHealerConfig,
  updateSandboxConfig,
} from "@/lib/harness/client";
import type {
  BudgetSnapshot,
  CiHealPollResult,
  CiHealerStatus,
  HarnessStatus,
  MemoryEntry,
  MemoryKind,
  SandboxMode,
  SandboxStatus,
} from "@/lib/harness/protocol";
import {
  BUDGET_GUARD_MODERN,
  BUDGET_GUARD_NOTE,
  BUDGET_GUARD_TITLE,
  CI_HEALER_MODERN,
  CI_HEALER_NOTE,
  CI_HEALER_TITLE,
  DESKTOP_REQUIRED,
  MEMORY_KIND_LABEL,
  MEMORY_STORE_MODERN,
  MEMORY_STORE_NOTE,
  MEMORY_STORE_TITLE,
  SANDBOX_MODE_LABEL,
  SANDBOX_MODERN,
  SANDBOX_NOTE,
  SANDBOX_TITLE,
} from "@/lib/ui-terms";

export function SuperagentV2Panels({
  harnessStatus,
  projects,
}: {
  harnessStatus: HarnessStatus;
  projects: { id: string; name: string }[];
}) {
  const defaultProjectId = projects[0]?.id ?? "project-demo";
  const [selectedProjectId, setSelectedProjectId] = useState(defaultProjectId);
  const effectiveProjectId = projects.some((p) => p.id === selectedProjectId)
    ? selectedProjectId
    : defaultProjectId;

  // Budget & Compaction state
  const [budget, setBudget] = useState<BudgetSnapshot | null>(null);
  const [budgetEnabled, setBudgetEnabled] = useState(true);
  const [turnLimit, setTurnLimit] = useState("120000");
  const [taskLimit, setTaskLimit] = useState("300000");
  const [dailyLimit, setDailyLimit] = useState("1500000");
  const [compactionLimit, setCompactionLimit] = useState("24000");
  const [savingBudget, setSavingBudget] = useState(false);

  // Memory state
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [memKind, setMemKind] = useState<MemoryKind>("rule");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memTags, setMemTags] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);

  // CI Healer state
  const [ciStatus, setCiStatus] = useState<CiHealerStatus | null>(null);
  const [ciEnabled, setCiEnabled] = useState(false);
  const [ciRepos, setCiRepos] = useState("");
  const [ciMaxAttempts, setCiMaxAttempts] = useState("2");
  const [ciBranches, setCiBranches] = useState("");
  const [savingCi, setSavingCi] = useState(false);
  const [pollingCi, setPollingCi] = useState(false);
  const [lastCiPoll, setLastCiPoll] = useState<CiHealPollResult | null>(null);

  // Sandbox state
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus | null>(null);
  const [sandboxMode, setSandboxMode] = useState<SandboxMode>("process_hardened");
  const [dockerImage, setDockerImage] = useState("node:22-alpine");
  const [sandboxAllowNet, setSandboxAllowNet] = useState(false);
  const [sandboxMemMb, setSandboxMemMb] = useState("1024");
  const [savingSandbox, setSavingSandbox] = useState(false);
  const [refreshingDocker, setRefreshingDocker] = useState(false);

  useEffect(() => {
    if (harnessStatus !== "connected") return;
    let cancelled = false;
    void Promise.all([
      fetchBudgetSnapshot(effectiveProjectId),
      fetchMemories(effectiveProjectId),
      fetchCiHealerStatus(),
      fetchSandboxStatus(false),
    ]).then(([bSnap, memList, ci, sb]) => {
      if (cancelled) return;
      if (bSnap) {
        setBudget(bSnap);
        setBudgetEnabled(bSnap.policy.enabled);
        setTurnLimit(String(bSnap.policy.maxTokensPerTurn));
        setTaskLimit(String(bSnap.policy.maxTokensPerTask));
        setDailyLimit(String(bSnap.policy.maxTokensPerDay));
        setCompactionLimit(String(bSnap.policy.compactionThresholdTokens));
      }
      setMemories(memList);
      if (ci) {
        setCiStatus(ci);
        setCiEnabled(ci.config.enabled);
        setCiRepos(ci.config.repos.join(", "));
        setCiMaxAttempts(String(ci.config.maxAutoHealAttempts));
        setCiBranches(ci.config.branchAllowlist.join(", "));
      }
      if (sb) {
        setSandboxStatus(sb);
        setSandboxMode(sb.config.mode);
        setDockerImage(sb.config.dockerImage);
        setSandboxAllowNet(sb.config.allowNetwork);
        setSandboxMemMb(String(sb.config.memoryLimitMb));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [harnessStatus, effectiveProjectId]);

  async function handleSaveBudget() {
    if (savingBudget) return;
    setSavingBudget(true);
    try {
      const updated = await updateBudgetPolicy(effectiveProjectId, {
        enabled: budgetEnabled,
        maxTokensPerTurn: Number(turnLimit) || 120_000,
        maxTokensPerTask: Number(taskLimit) || 300_000,
        maxTokensPerDay: Number(dailyLimit) || 1_500_000,
        compactionThresholdTokens: Number(compactionLimit) || 24_000,
      });
      if (updated) setBudget(updated);
    } finally {
      setSavingBudget(false);
    }
  }

  async function handleResetDailyBudget() {
    const updated = await resetDailyBudget(effectiveProjectId);
    if (updated) setBudget(updated);
  }

  async function handleAddMemory() {
    if (!memTitle.trim() || !memContent.trim() || savingMemory) return;
    setSavingMemory(true);
    try {
      const tags = memTags
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const created = await addMemory(effectiveProjectId, {
        kind: memKind,
        title: memTitle.trim(),
        content: memContent.trim(),
        tags,
        source: "manual",
      });
      if (created) {
        setMemTitle("");
        setMemContent("");
        setMemTags("");
        setMemories(await fetchMemories(effectiveProjectId));
      }
    } finally {
      setSavingMemory(false);
    }
  }

  async function handleDeleteMemory(entryId: string) {
    const ok = await deleteMemory(effectiveProjectId, entryId);
    if (ok) {
      setMemories((prev) => prev.filter((item) => item.id !== entryId));
    }
  }

  async function handleSaveCi() {
    if (savingCi) return;
    setSavingCi(true);
    try {
      const repos = ciRepos
        .split(/[\s,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const branchAllowlist = ciBranches
        .split(/[\s,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const updated = await updateCiHealerConfig({
        enabled: ciEnabled,
        projectId: effectiveProjectId,
        repos,
        maxAutoHealAttempts: Number(ciMaxAttempts) || 2,
        branchAllowlist,
      });
      if (updated) setCiStatus(updated);
    } finally {
      setSavingCi(false);
    }
  }

  async function handlePollCiNow() {
    if (pollingCi) return;
    setPollingCi(true);
    try {
      const res = await triggerCiHealerPollNow();
      if (res) {
        setLastCiPoll(res);
        setCiStatus(res.status);
      }
    } finally {
      setPollingCi(false);
    }
  }

  async function handleResetCiAttempts() {
    const updated = await resetCiHealerAttempts();
    if (updated) setCiStatus(updated);
  }

  async function handleSaveSandbox() {
    if (savingSandbox) return;
    setSavingSandbox(true);
    try {
      const updated = await updateSandboxConfig({
        mode: sandboxMode,
        dockerImage: dockerImage.trim() || "node:22-alpine",
        allowNetwork: sandboxAllowNet,
        memoryLimitMb: Number(sandboxMemMb) || 1024,
      });
      if (updated) setSandboxStatus(updated);
    } finally {
      setSavingSandbox(false);
    }
  }

  async function handleRefreshDocker() {
    if (refreshingDocker) return;
    setRefreshingDocker(true);
    try {
      const status = await fetchSandboxStatus(true);
      if (status) setSandboxStatus(status);
    } finally {
      setRefreshingDocker(false);
    }
  }

  return (
    <>
      <section className="project-section" aria-labelledby="budget-guard-title" data-testid="budget-section">
        <h2 id="budget-guard-title" className="t-md">
          {BUDGET_GUARD_TITLE} <span className="t-xs muted">{BUDGET_GUARD_MODERN}</span>
        </h2>
        {harnessStatus === "connected" ? (
          <div className="worker-block" data-testid="budget-panel">
            <p className="t-sm muted">{BUDGET_GUARD_NOTE}</p>
            {projects.length > 1 ? (
              <div className="inline-actions" style={{ marginTop: 6 }}>
                <label className="t-xs muted" htmlFor="v2-project-select">
                  作用域宗门
                </label>
                <select
                  id="v2-project-select"
                  className="console-control"
                  value={effectiveProjectId}
                  onChange={(event) => setSelectedProjectId(event.target.value)}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <div className="key-grid" style={{ marginTop: 8 }}>
              <div className="field">
                <label className="t-xs muted" htmlFor="budget-turn-limit">
                  单轮硬熔断上限（Tokens）
                </label>
                <Input
                  id="budget-turn-limit"
                  data-testid="budget-turn-limit"
                  type="number"
                  min={1000}
                  value={turnLimit}
                  onChange={(event) => setTurnLimit(event.target.value)}
                />
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="budget-task-limit">
                  单差事硬熔断上限（Tokens）
                </label>
                <Input
                  id="budget-task-limit"
                  type="number"
                  min={1000}
                  value={taskLimit}
                  onChange={(event) => setTaskLimit(event.target.value)}
                />
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="budget-daily-limit">
                  单日宗门总上限（Tokens）
                </label>
                <Input
                  id="budget-daily-limit"
                  type="number"
                  min={1000}
                  value={dailyLimit}
                  onChange={(event) => setDailyLimit(event.target.value)}
                />
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="budget-compaction-limit">
                  上下文自动压缩阈值（Tokens）
                </label>
                <Input
                  id="budget-compaction-limit"
                  type="number"
                  min={2000}
                  value={compactionLimit}
                  onChange={(event) => setCompactionLimit(event.target.value)}
                />
              </div>
            </div>

            <div className="inline-actions" style={{ marginTop: 8 }}>
              <label className="switch-row">
                <input
                  type="checkbox"
                  data-testid="budget-enabled-toggle"
                  checked={budgetEnabled}
                  onChange={(event) => setBudgetEnabled(event.target.checked)}
                />
                <span className="t-sm">启用运行时预算硬熔断</span>
              </label>
              <Button
                type="button"
                variant="outline"
                data-testid="budget-save-btn"
                disabled={savingBudget}
                onClick={() => void handleSaveBudget()}
              >
                {savingBudget ? "保存中…" : "保存预算策略"}
              </Button>
              <Button
                type="button"
                variant="outline"
                data-testid="budget-reset-daily-btn"
                onClick={() => void handleResetDailyBudget()}
              >
                重置今日计数
              </Button>
            </div>

            <p className="t-xs muted" data-testid="budget-status-line" style={{ marginTop: 8 }}>
              今日（{budget?.dateKey ?? "—"}）已耗用 {budget?.dailyTokensUsed ?? 0} tokens · 已自动压缩上下文{" "}
              {budget?.compactionCount ?? 0} 次 · 超长输出归档 {budget?.archivedArtifactsCount ?? 0} 份
            </p>
          </div>
        ) : (
          <div className="alert-row">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">连接本机引擎后可配置运行时硬预算熔断与上下文自动压缩。</span>
          </div>
        )}
      </section>

      <section className="project-section" aria-labelledby="memory-store-title" data-testid="memory-section">
        <h2 id="memory-store-title" className="t-md">
          {MEMORY_STORE_TITLE} <span className="t-xs muted">{MEMORY_STORE_MODERN}</span>
        </h2>
        {harnessStatus === "connected" ? (
          <div className="worker-block" data-testid="memory-panel">
            <p className="t-sm muted">{MEMORY_STORE_NOTE}</p>
            <div className="key-grid" style={{ marginTop: 8 }}>
              <div className="field">
                <label className="t-xs muted" htmlFor="memory-kind-select">
                  记忆类别
                </label>
                <select
                  id="memory-kind-select"
                  className="console-control"
                  value={memKind}
                  onChange={(event) => setMemKind(event.target.value as MemoryKind)}
                >
                  {(Object.keys(MEMORY_KIND_LABEL) as MemoryKind[]).map((k) => (
                    <option key={k} value={k}>
                      {MEMORY_KIND_LABEL[k]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="memory-title-input">
                  标题
                </label>
                <Input
                  id="memory-title-input"
                  data-testid="memory-title-input"
                  placeholder="例如：代码提交禁止直推 main"
                  value={memTitle}
                  onChange={(event) => setMemTitle(event.target.value)}
                />
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="memory-content-input">
                  具体规范或避坑经验
                </label>
                <Input
                  id="memory-content-input"
                  data-testid="memory-content-input"
                  placeholder="例如：所有改动走功能分支 PR，合入前必须通过 npm test 与 lint"
                  value={memContent}
                  onChange={(event) => setMemContent(event.target.value)}
                />
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="memory-tags-input">
                  标签（逗号分隔，可选）
                </label>
                <Input
                  id="memory-tags-input"
                  placeholder="git, pr, test"
                  value={memTags}
                  onChange={(event) => setMemTags(event.target.value)}
                />
              </div>
            </div>
            <div className="inline-actions" style={{ marginTop: 8 }}>
              <Button
                type="button"
                data-testid="memory-add-btn"
                disabled={savingMemory || !memTitle.trim() || !memContent.trim()}
                onClick={() => void handleAddMemory()}
              >
                {savingMemory ? "存入中…" : "记入长期记忆"}
              </Button>
              <span className="t-xs muted">当前共 {memories.length} 条记忆</span>
            </div>

            {memories.length > 0 ? (
              <ul className="trace-list" data-testid="memory-list" style={{ marginTop: 10 }}>
                {memories.map((entry) => (
                  <li key={entry.id} className="alert-row">
                    <span className="t-xs">{MEMORY_KIND_LABEL[entry.kind]}</span>
                    <strong>{entry.title}</strong>
                    <span className="t-sm muted">{entry.content}</span>
                    <span className="t-xs muted tabular">已注入 {entry.useCount} 次</span>
                    <Button
                      type="button"
                      variant="outline"
                      data-testid={`memory-delete-${entry.id}`}
                      onClick={() => void handleDeleteMemory(entry.id)}
                    >
                      删除
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="t-xs muted" style={{ marginTop: 8 }}>
                暂无记忆条目；手动录入或在批阅中驳回/改范围后会自动沉淀于此。
              </p>
            )}
          </div>
        ) : (
          <div className="alert-row">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">连接本机引擎后可管理宗门跨会话长期记忆库。</span>
          </div>
        )}
      </section>

      <section className="project-section" aria-labelledby="ci-healer-title" data-testid="ci-healer-section">
        <h2 id="ci-healer-title" className="t-md">
          {CI_HEALER_TITLE} <span className="t-xs muted">{CI_HEALER_MODERN}</span>
        </h2>
        {harnessStatus === "connected" ? (
          <div className="worker-block" data-testid="ci-healer-panel">
            <p className="t-sm muted">{CI_HEALER_NOTE}</p>
            <div className="key-grid" style={{ marginTop: 8 }}>
              <div className="field">
                <label className="t-xs muted" htmlFor="ci-healer-repos">
                  监听仓库（owner/repo，逗号分隔）
                </label>
                <Input
                  id="ci-healer-repos"
                  data-testid="ci-healer-repos"
                  placeholder="ningyao955/multi-agent-console"
                  value={ciRepos}
                  onChange={(event) => setCiRepos(event.target.value)}
                />
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="ci-healer-max">
                  单分支最大自动自愈轮数（1-5，超限升级人工）
                </label>
                <Input
                  id="ci-healer-max"
                  data-testid="ci-healer-max"
                  type="number"
                  min={1}
                  max={5}
                  value={ciMaxAttempts}
                  onChange={(event) => setCiMaxAttempts(event.target.value)}
                />
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="ci-healer-branches">
                  仅监听分支（留空表示全部）
                </label>
                <Input
                  id="ci-healer-branches"
                  placeholder="main, feat/..."
                  value={ciBranches}
                  onChange={(event) => setCiBranches(event.target.value)}
                />
              </div>
            </div>
            <div className="inline-actions" style={{ marginTop: 8 }}>
              <label className="switch-row">
                <input
                  type="checkbox"
                  data-testid="ci-healer-enabled-toggle"
                  checked={ciEnabled}
                  onChange={(event) => setCiEnabled(event.target.checked)}
                />
                <span className="t-sm">开启 CI 失败后台诊断自愈</span>
              </label>
              <Button
                type="button"
                variant="outline"
                data-testid="ci-healer-save-btn"
                disabled={savingCi}
                onClick={() => void handleSaveCi()}
              >
                {savingCi ? "保存中…" : "保存 CI 自愈配置"}
              </Button>
              <Button
                type="button"
                data-testid="ci-healer-poll-btn"
                disabled={pollingCi}
                onClick={() => void handlePollCiNow()}
              >
                {pollingCi ? "巡检中…" : "立即巡检 CI"}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleResetCiAttempts()}
              >
                重置尝试计数
              </Button>
            </div>
            <p className="t-xs muted" data-testid="ci-healer-status-line" style={{ marginTop: 8 }}>
              状态：{ciStatus?.running ? `后台巡检中（每 ${ciStatus.config.intervalSeconds} 秒）` : "未启动"} · 累计巡检{" "}
              {ciStatus?.totalPolls ?? 0} 次
              {lastCiPoll
                ? ` · 本次发现失败 ${lastCiPoll.failedRunsFound} 次（触发自愈 ${lastCiPoll.healsTriggered} / 升级人工 ${lastCiPoll.escalatedCount}）`
                : ""}
              {ciStatus?.lastError ? ` · 异常：${ciStatus.lastError}` : ""}
            </p>
            {ciStatus && ciStatus.recentAttempts.length > 0 ? (
              <ul className="trace-list" style={{ marginTop: 8 }}>
                {ciStatus.recentAttempts.slice(0, 6).map((item) => (
                  <li key={item.id} className="alert-row">
                    <span className="t-xs mono">
                      {item.repo}@{item.branch} #{item.runId}
                    </span>
                    <span className="t-xs">
                      {item.status === "escalated"
                        ? `已达上限升级人工（${item.attemptNumber}/${item.maxAttempts}）`
                        : `自愈第 ${item.attemptNumber}/${item.maxAttempts} 轮`}
                    </span>
                    <span className="t-xs muted truncate-1">{item.failureSummary}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : (
          <div className="alert-row">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">连接本机引擎后可开启 GitHub Actions CI 自动诊断与限次自愈。</span>
          </div>
        )}
      </section>

      <section className="project-section" aria-labelledby="sandbox-title" data-testid="sandbox-section">
        <h2 id="sandbox-title" className="t-md">
          {SANDBOX_TITLE} <span className="t-xs muted">{SANDBOX_MODERN}</span>
        </h2>
        {harnessStatus === "connected" ? (
          <div className="worker-block" data-testid="sandbox-panel">
            <p className="t-sm muted">{SANDBOX_NOTE}</p>
            <div className="inline-actions" style={{ marginTop: 6 }}>
              <span className="t-sm" data-testid="sandbox-docker-probe">
                本机 Docker：
                <strong>
                  {sandboxStatus?.docker.available
                    ? `可用（v${sandboxStatus.docker.version ?? ""}）`
                    : `未就绪（${sandboxStatus?.docker.reason ?? "未检测到"}）`}
                </strong>
              </span>
              <span className="t-xs muted">
                环境变量白名单：{sandboxStatus?.envAllowlistCount ?? 0} 项（已拦截所有 API Key / Token）
              </span>
              <Button
                type="button"
                variant="outline"
                disabled={refreshingDocker}
                onClick={() => void handleRefreshDocker()}
              >
                {refreshingDocker ? "探测中…" : "重新探测 Docker"}
              </Button>
            </div>

            <div className="key-grid" style={{ marginTop: 8 }}>
              <div className="field">
                <label className="t-xs muted" htmlFor="sandbox-mode-select">
                  执行隔离档位
                </label>
                <select
                  id="sandbox-mode-select"
                  data-testid="sandbox-mode-select"
                  className="console-control"
                  value={sandboxMode}
                  onChange={(event) => setSandboxMode(event.target.value as SandboxMode)}
                >
                  {(Object.keys(SANDBOX_MODE_LABEL) as SandboxMode[]).map((m) => (
                    <option key={m} value={m}>
                      {SANDBOX_MODE_LABEL[m]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="sandbox-docker-image">
                  Docker 镜像（容器档位生效）
                </label>
                <Input
                  id="sandbox-docker-image"
                  value={dockerImage}
                  onChange={(event) => setDockerImage(event.target.value)}
                />
              </div>
              <div className="field">
                <label className="t-xs muted" htmlFor="sandbox-mem-mb">
                  容器内存上限（MB）
                </label>
                <Input
                  id="sandbox-mem-mb"
                  type="number"
                  min={128}
                  max={16384}
                  value={sandboxMemMb}
                  onChange={(event) => setSandboxMemMb(event.target.value)}
                />
              </div>
            </div>

            <div className="inline-actions" style={{ marginTop: 8 }}>
              <label className="switch-row">
                <input
                  type="checkbox"
                  checked={sandboxAllowNet}
                  onChange={(event) => setSandboxAllowNet(event.target.checked)}
                />
                <span className="t-sm">容器内允许访问外网（关闭即强制 --network=none）</span>
              </label>
              <Button
                type="button"
                variant="outline"
                data-testid="sandbox-save-btn"
                disabled={savingSandbox}
                onClick={() => void handleSaveSandbox()}
              >
                {savingSandbox ? "保存中…" : "保存沙箱配置"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="alert-row">
            <strong>{DESKTOP_REQUIRED}</strong>
            <span className="t-sm muted">连接本机引擎后可配置进程硬隔离与 Docker 容器执行沙箱。</span>
          </div>
        )}
      </section>
    </>
  );
}
