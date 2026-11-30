import { Suspense } from "react";
import type { Metadata } from "next";
import { DataPlaceholder, PageTitleSlot } from "@/components/console/data-placeholder";
import { ProjectRoute } from "@/components/projects/project-route";

export const metadata: Metadata = { title: "宗门" };

export default function ProjectPage() {
  return (
    <Suspense
      fallback={
        <div className="page">
          <header className="project-head">
            <h1 className="page-title">
              <PageTitleSlot />
            </h1>
          </header>
          <DataPlaceholder />
        </div>
      }
    >
      <ProjectRoute />
    </Suspense>
  );
}
