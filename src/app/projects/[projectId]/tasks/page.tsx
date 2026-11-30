import { Suspense } from "react";
import type { Metadata } from "next";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { TasksRoute } from "@/components/projects/project-route";
import { TASK } from "@/lib/ui-terms";

export const metadata: Metadata = { title: "差事" };

export default function ProjectTasksPage() {
  return (
    <Suspense
      fallback={
        <div className="page">
          <h1 className="page-title">{TASK}</h1>
          <DataPlaceholder />
        </div>
      }
    >
      <TasksRoute />
    </Suspense>
  );
}
