"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, Plus, Settings2, Shield, Sparkles, Trash2, Users } from "lucide-react";
import { EmptyState } from "@/components/console/empty-state";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { projectsForFirstPaint } from "@/lib/console-ready";
import { useConsole } from "@/lib/console-store";
import {
  CONFIRM_DELETE_PROJECT,
  DELETE_PROJECT,
  DELETE_PROJECT_HINT,
  LEAD,
  NEW_PROJECT,
  PROJECT,
  PROJECT_MODERN,
  THINK_AGAIN,
  WATCHDOG,
  WORKER,
  displayAgentName,
} from "@/lib/ui-terms";

export function ProjectList() {
  const { state, dispatch, hydrated } = useConsole();
  const router = useRouter();
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const projects = projectsForFirstPaint(hydrated, state.projects);

  return (
    <div className="page starry-home-page">
      <header className="starry-home-head">
        <div className="starry-home-title-group">
          <div className="page-head">
            <h1 className="page-title">{PROJECT}</h1>
            <p className="t-xs muted">{PROJECT_MODERN}</p>
            {hydrated ? (
              <span className="starry-count-pill tabular">
                <Sparkles size={11} aria-hidden="true" />
                <span>{projects.length} 座</span>
              </span>
            ) : null}
          </div>
          <p className="t-sm starry-home-sub">
            择一宗门进入白色协作台议事，或新立宗门配置专属门人与护法巡查。
          </p>
        </div>
        <Link href="/projects/new" className="starry-new-cta">
          <Plus size={15} aria-hidden="true" />
          <span>{NEW_PROJECT}</span>
        </Link>
      </header>

      {!hydrated ? <DataPlaceholder /> : null}
      {hydrated && projects.length === 0 ? (
        <div className="starry-empty-shell">
          <EmptyState
            title="尚未立宗"
            body={`新立一个${PROJECT}，向导会问你由谁任${LEAD}、要不要开${WATCHDOG}。`}
            action={{
              label: NEW_PROJECT,
              onClick: () => router.push("/projects/new"),
            }}
          />
        </div>
      ) : null}
      {hydrated && projects.length > 0 ? (
        <ul className="card-grid starry-card-grid">
          {projects.map((project) => {
            const lead = state.agents.find((agent) => agent.id === project.leadAgentId);
            const enabled = project.monitors.filter((monitor) => monitor.enabled).length;
            const taskCount = state.tasks.filter((task) => task.projectId === project.id).length;
            const pendingCount = state.auths.filter(
              (auth) => auth.projectId === project.id && auth.state === "pending",
            ).length;
            const confirming = confirmDeleteId === project.id;

            return (
              <li key={project.id} className="starry-project-item">
                <article className="starry-project-card" data-confirming={confirming ? "true" : "false"}>
                  <Link href={`/projects/${project.id}/sessions`} className="team-card project-link">
                    <div className="starry-card-top">
                      <strong className="truncate-1 starry-card-name">{project.name}</strong>
                      <span className="starry-enter-pill" aria-hidden="true">
                        <span>入堂</span>
                        <ArrowUpRight size={13} />
                      </span>
                    </div>
                    <span className="t-md clamp-2 starry-card-goal">{project.goal}</span>
                    <div className="starry-card-pills">
                      <span className="identity-seal starry-lead-seal">
                        {LEAD} · {displayAgentName(lead?.name) || "未指定"}
                      </span>
                      <span className="starry-meta-pill">
                        <Users size={12} aria-hidden="true" />
                        <span>
                          {WORKER} {project.workerAgentIds.length} 人
                        </span>
                      </span>
                    </div>
                    <span className="t-sm muted card-meta starry-card-meta">
                      <span className="starry-meta-chip">
                        <Shield size={12} aria-hidden="true" />
                        <span>{project.watchdog.enabled ? `${WATCHDOG}已开` : `${WATCHDOG}已关`}</span>
                      </span>
                      <span>巡查 {enabled} 项</span>
                      {taskCount > 0 ? <span>差事 {taskCount}</span> : null}
                      {pendingCount > 0 ? (
                        <span className="starry-pending-tag">待批 {pendingCount}</span>
                      ) : null}
                    </span>
                  </Link>

                  <footer className="project-card-foot">
                    {confirming ? (
                      <div className="project-delete-confirm-bar" role="alert">
                        <span className="t-xs project-delete-hint">{DELETE_PROJECT_HINT}</span>
                        <div className="project-delete-actions">
                          <button
                            type="button"
                            className="project-delete-confirm-btn"
                            data-testid={`confirm-delete-project-${project.id}`}
                            onClick={() => {
                              dispatch({ type: "delete-project", projectId: project.id });
                              setConfirmDeleteId(null);
                            }}
                          >
                            {CONFIRM_DELETE_PROJECT}
                          </button>
                          <button
                            type="button"
                            className="project-delete-cancel-btn"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            {THINK_AGAIN}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <Link href={`/projects/${project.id}`} className="project-foot-link">
                          <Settings2 size={13} aria-hidden="true" />
                          <span>宗门配置</span>
                        </Link>
                        <button
                          type="button"
                          className="project-delete-btn"
                          data-testid={`delete-project-${project.id}`}
                          onClick={() => setConfirmDeleteId(project.id)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                          <span>{DELETE_PROJECT}</span>
                        </button>
                      </>
                    )}
                  </footer>
                </article>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
