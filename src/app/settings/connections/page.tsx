import type { Metadata } from "next";
import { ConnectionsView } from "@/components/settings/connections-view";

export const metadata: Metadata = { title: "通联" };

export default function ConnectionsPage() {
  return <ConnectionsView />;
}
