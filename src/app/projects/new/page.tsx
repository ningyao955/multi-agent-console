import type { Metadata } from "next";
import { ProjectWizard } from "@/components/projects/project-wizard";

export const metadata: Metadata = { title: "新立宗门" };

export default function NewProjectPage() {
  return <ProjectWizard />;
}
