import { LOADING } from "@/lib/ui-terms";

/** Data-area placeholder. Nav and the page header stay up while this is showing. */
export function DataPlaceholder() {
  return (
    <div className="data-placeholder" role="status">
      <span className="load-slot" />
      <span className="load-slot short" />
      <span className="load-slot" />
      <p className="t-sm muted">{LOADING}</p>
    </div>
  );
}

export function PageTitleSlot() {
  return <span className="page-title-slot" aria-hidden="true" />;
}
