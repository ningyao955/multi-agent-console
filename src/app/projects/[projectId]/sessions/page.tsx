import { Suspense } from "react";
import type { Metadata } from "next";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { SessionsRoute } from "@/components/projects/project-route";
import { SESSION } from "@/lib/ui-terms";

export const metadata: Metadata = { title: "议事" };

export default function ProjectSessionsPage() {
  return (
    <Suspense
      fallback={
        <div className="page">
          <h1 className="page-title">{SESSION}</h1>
          <DataPlaceholder />
        </div>
      }
    >
      <SessionsRoute />
    </Suspense>
  );
}
