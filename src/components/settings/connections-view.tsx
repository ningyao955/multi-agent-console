"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { useConsole } from "@/lib/console-store";
import { fetchCredentialProbe } from "@/lib/providers";
import { initialConnectionPhase, type ConnectionPhase } from "@/lib/providers/connection-status";
import { KeyPanel, type SharedRow } from "@/components/settings/key-panel";
import {
  DESKTOP_REQUIRED,
  HARNESS_DESKTOP_HINT,
  HARNESS_LABEL,
  HARNESS_MODERN,
  HARNESS_STATUS_LABEL,
} from "@/lib/ui-terms";

export function ConnectionsView() {
  const { state, dispatch, hydrated, refreshHarness } = useConsole();
  const [phase, setPhase] = useState<ConnectionPhase>(initialConnectionPhase);
  const [shared, setShared] = useState<SharedRow[]>([]);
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

  return (
    <div className="page wizard">
      <h1 className="page-title">通联</h1>
      <KeyPanel shared={shared} reachable={phase !== "unreachable"} />
      <section className="project-section" aria-labelledby="harness-title">
        <h2 id="harness-title" className="t-md">
          {HARNESS_LABEL} <span className="t-xs muted">{HARNESS_MODERN}</span>
        </h2>
        <div className="alert-row" data-testid="harness-status-card">
          <strong>127.0.0.1:3141</strong>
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
    </div>
  );
}
