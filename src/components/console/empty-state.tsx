import { Button } from "@/components/ui/button";

export function EmptyState({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: { label: string; onClick: () => void; variant?: "default" | "outline" };
}) {
  return (
    <div className="empty">
      <h2 className="t-xl">{title}</h2>
      <p className="t-md">{body}</p>
      {action ? (
        <Button type="button" variant={action.variant ?? "default"} onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}
