"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { EmptyState } from "@/components/console/empty-state";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { projectsForFirstPaint } from "@/lib/console-ready";
import { useConsole } from "@/lib/console-store";
import { LEAD, NEW_PROJECT, PROJECT, PROJECT_MODERN, WATCHDOG, WORKER, displayAgentName } from "@/lib/ui-terms";

export function ProjectList() {
  const { state, hydrated } = useConsole();
  const router = useRouter();
  const projects = projectsForFirstPaint(hydrated, state.projects);

  return (
    <div className="page">
      <header className="page-head">
        <h1 className="page-title">{PROJECT}</h1>
        <p className="t-xs muted">{PROJECT_MODERN}</p>
      </header>
      {!hydrated ? <DataPlaceholder /> : null}
      {hydrated && projects.length === 0 ? (
        <EmptyState
          title="尚未立宗"
          body={`新立一个${PROJECT}，向导会问你由谁任${LEAD}、要不要开${WATCHDOG}。`}
          action={{
            label: NEW_PROJECT,
            onClick: () => router.push("/projects/new"),
          }}
        />
      ) : null}
      {hydrated && projects.length > 0 ? (
        <ul className="card-grid">
          {projects.map((project) => {
            const lead = state.agents.find((agent) => agent.id === project.leadAgentId);
            const enabled = project.monitors.filter((monitor) => monitor.enabled).length;
            return (
              <li key={project.id}>
                <Link href={`/projects/${project.id}/sessions`} className="team-card project-link">
                  <strong className="truncate-1">{project.name}</strong>
                  <span className="t-md clamp-2">{project.goal}</span>
                  <span className="identity-seal">{LEAD} · {displayAgentName(lead?.name) || "未指定"}</span>
                  <span className="t-sm muted">{WORKER} {project.workerAgentIds.length} 人</span>
                  <span className="t-sm muted card-meta">
                    <span>{project.watchdog.enabled ? `${WATCHDOG}已开` : `${WATCHDOG}已关`}</span>
                    <span>巡查 {enabled} 项</span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
