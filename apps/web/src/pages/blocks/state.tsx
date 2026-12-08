import { ApiError } from "../../api/client";
import { EmptyState, ErrorState, RefusalState } from "../../shell/states";
import { useClearFilters } from "../use-filters";

export function BlockFailure({ error }: { error: unknown }) {
  return error instanceof ApiError && error.status === 403 ? (
    <RefusalState error={error} />
  ) : (
    <ErrorState error={error} />
  );
}

function ClearFiltersAction({ clear }: { clear: () => void }) {
  return (
    <button type="button" className="mb-button" onClick={clear}>
      Clear filters
    </button>
  );
}

/**
 * A block with nothing to draw. `filtered` says the filters may be why, so
 * while one of the open page's filters is set the title says "No data for
 * these filters", the line under it says what to change, and Clear filters is
 * offered (spec P3). Otherwise `children` says why there is nothing.
 */
export function BlockEmpty({
  children,
  filtered = false,
}: {
  children: string;
  filtered?: boolean;
}) {
  const clear = useClearFilters();
  const offer = filtered && clear !== undefined;
  return (
    <EmptyState
      title={offer ? "No data for these filters" : "Nothing to show"}
      action={offer ? <ClearFiltersAction clear={clear} /> : undefined}
    >
      {offer ? "Try other filter values, or clear the filters." : children}
    </EmptyState>
  );
}

/**
 * Under a value that came back empty, such as a KPI tile with no value: while
 * one of the open page's filters is set, says so and offers Clear filters.
 */
export function FilteredNoData() {
  const clear = useClearFilters();
  if (clear === undefined) return null;
  return (
    <div data-filtered-no-data className="grid justify-items-start gap-1">
      <p className="text-meta text-ink-secondary">No data for these filters</p>
      <ClearFiltersAction clear={clear} />
    </div>
  );
}
