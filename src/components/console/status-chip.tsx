import { STATUS_LABEL } from "@/lib/domain";
import type { TaskStatus } from "@/lib/domain";
import { RESULT, RESULT_MODERN, STATUS_MODERN } from "@/lib/ui-terms";

const CHIP_COLOR: Record<TaskStatus, { chip: string; ink?: string }> = {
  draft: { chip: "var(--status-draft)" },
  active: { chip: "var(--status-active)" },
  pending_auth: { chip: "var(--status-pending-auth)" },
  blocked: { chip: "var(--status-blocked)" },
  pending_review: { chip: "var(--status-pending-review)" },
  done: { chip: "var(--status-done)" },
};

export function StatusChip({ status }: { status: TaskStatus }) {
  const color = CHIP_COLOR[status];
  return (
    <span
      className="status-chip"
      data-status={status}
      title={STATUS_MODERN[status]}
      style={{ ["--chip" as string]: color.chip }}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}

export function ResultChip({
  state,
}: {
  state: "approved" | "rejected" | "scope_changed";
}) {
  const map = {
    approved: { label: RESULT.approved, modern: RESULT_MODERN.approved, chip: "var(--status-done)" },
    rejected: { label: RESULT.rejected, modern: RESULT_MODERN.rejected, chip: "var(--status-rejected)" },
    scope_changed: { label: RESULT.scope_changed, modern: RESULT_MODERN.scope_changed, chip: "var(--status-scope)" },
  } as const;
  const item = map[state];
  return (
    <span className="status-chip" title={item.modern} style={{ ["--chip" as string]: item.chip }}>
      {item.label}
    </span>
  );
}
