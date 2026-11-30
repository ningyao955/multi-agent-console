import { displayRole } from "@/lib/ui-terms";

export function RoleChip({ role }: { role: string }) {
  return <span className="role-chip" title={role}>{displayRole(role)}</span>;
}
