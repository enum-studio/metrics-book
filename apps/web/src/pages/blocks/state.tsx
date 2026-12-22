import { useContext, useEffect, useId } from "react";
import { ApiError } from "../../api/client";
import {
  EmptyState,
  ErrorState,
  RefusalState,
  useVacant,
  useSays,
} from "../../shell/states";
import { PageFailures } from "../failures";
import { useClearFilters } from "../use-filters";

/**
 * A block that could not draw. On a page, the page says what went wrong once
 * above its sections, and the block keeps its place with a quiet line; a
 * refusal stays with its block, since it names what this reader may not see.
 * Elsewhere the block says what went wrong itself. `retry` offers to draw it
 * again, or to reload the page where only that helps.
 */
export function BlockFailure({
  error,
  retry,
}: {
  error: unknown;
  retry?: (() => void) | "reload";
}) {
  useVacant();
  const report = useContext(PageFailures);
  const block = useId();
  const refused = error instanceof ApiError && error.status === 403;
  const collected = report !== undefined && !refused;
  useEffect(() => {
    if (!collected) return;
    report(block, error);
    return () => {
      report(block, undefined);
    };
  }, [collected, report, block, error]);
  if (collected) {
    const line = (
      <p data-block-unavailable className="py-2 text-meta text-ink-muted">
        Not available right now
      </p>
    );
    return retry === undefined ? (
      line
    ) : (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {line}
        <button
          type="button"
          className="mb-button"
          onClick={() => {
            if (retry === "reload") window.location.reload();
            else retry();
          }}
        >
          {retry === "reload" ? "Reload the page" : "Try again"}
        </button>
      </div>
    );
  }
  return refused ? (
    <RefusalState error={error} />
  ) : (
    <ErrorState error={error} retry={retry === "reload" ? undefined : retry} />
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
 *
 * `nothing` says the whole block read nothing for the page's dates, so a page
 * with a statement may leave its section out (pages/empty-sections.ts). Leave
 * it false where another tab or split may hold something, or where a value is
 * withheld from this reader.
 */
export function BlockEmpty({
  children,
  filtered = false,
  nothing = false,
}: {
  children: string;
  filtered?: boolean;
  nothing?: boolean;
}) {
  useSays(nothing ? "empty" : undefined);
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
