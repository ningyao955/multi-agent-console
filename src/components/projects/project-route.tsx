"use client";

import { useParams } from "next/navigation";
import { Suspense } from "react";
import { ApprovalsPlaceholder, ApprovalsView } from "@/components/approvals/approvals-view";
import { ProjectHome } from "@/components/projects/project-home";
import { SessionsView } from "@/components/sessions/sessions-view";
import { TasksView } from "@/components/tasks/tasks-view";

function projectIdFrom(params: ReturnType<typeof useParams>) {
  const value = params.projectId;
  return Array.isArray(value) ? value[0] : value;
}

export function ProjectRoute() {
  const projectId = projectIdFrom(useParams());
  if (!projectId) return <p className="t-md muted">正在载入项目…</p>;
  return <ProjectHome projectId={projectId} />;
}

export function TasksRoute() {
  const projectId = projectIdFrom(useParams());
  if (!projectId) return <p className="t-md muted">正在载入任务…</p>;
  return <TasksView projectId={projectId} />;
}

export function SessionsRoute() {
  const projectId = projectIdFrom(useParams());
  if (!projectId) return <p className="t-md muted">正在载入会话…</p>;
  return <SessionsView projectId={projectId} />;
}

export function ApprovalsRoute() {
  const projectId = projectIdFrom(useParams());
  if (!projectId) return <p className="t-md muted">正在载入授权…</p>;
  return (
    <Suspense fallback={<ApprovalsPlaceholder />}>
      <ApprovalsView projectId={projectId} />
    </Suspense>
  );
}
