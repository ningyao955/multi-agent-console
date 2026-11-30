import { Suspense } from "react";
import type { Metadata } from "next";
import { ApprovalsPlaceholder } from "@/components/approvals/approvals-view";
import { ApprovalsRoute } from "@/components/projects/project-route";

export const metadata: Metadata = { title: "批阅" };

export default function ProjectApprovalsPage() {
  return (
    <Suspense fallback={<ApprovalsPlaceholder />}>
      <ApprovalsRoute />
    </Suspense>
  );
}