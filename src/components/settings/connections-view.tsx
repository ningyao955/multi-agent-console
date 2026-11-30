"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { useConsole } from "@/lib/console-store";
import { planInstallCli, planUninstallCli } from "@/lib/provider-plans";
import { credentialViews, fetchCredentialProbe, type CredentialView } from "@/lib/providers";
import { initialConnectionPhase, type ConnectionPhase } from "@/lib/providers/connection-status";
import { KeyPanel, type SharedRow } from "@/components/settings/key-panel";

export function ConnectionsView() {
  const { state, dispatch, hydrated } = useConsole();
  const [phase, setPhase] = useState<ConnectionPhase>(initialConnectionPhase);
  const [rows, setRows] = useState<CredentialView[]>(() =>
    credentialViews().filter((item) => item.channel === "cli"),
  );
  const [shared, setShared] = useState<SharedRow[]>([]);
  const cli = rows.filter((item) => item.channel === "cli");

  useEffect(() => {
    let cancelled = false;
    void fetchCredentialProbe().then((probe) => {
      if (cancelled) return;
      dispatch({ type: "apply-credential-probe", probe });
      setRows(credentialViews());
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
      <section className="project-section" aria-labelledby="cli-title">
        <h2 id="cli-title" className="t-md">
          本机 CLI
        </h2>
        <ul className="alert-list">
          {cli.map((item) => (
            <li key={item.credentialRef} className="alert-row">
              <strong>{item.providerLabel}</strong>
              <span className="t-sm">{item.installed ? "已安装" : "未安装"}</span>
              <span className="t-sm muted">{item.hint}</span>
              {item.installed ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    const plan = planUninstallCli(item.provider, state.agents, new Date().toISOString());
                    dispatch({ type: "apply-availability", ...plan });
                    setRows(credentialViews());
                  }}
                >
                  演练：卸掉
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    const plan = planInstallCli(item.provider, state.agents, new Date().toISOString());
                    dispatch({ type: "apply-availability", ...plan });
                    setRows(credentialViews());
                  }}
                >
                  演练：安装
                </Button>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
