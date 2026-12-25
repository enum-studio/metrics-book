import { useContext, useEffect, useId } from "react";
import { ApiError } from "../../api/client";
import {
  ErrorState,
  RefusalState,
  useVacant,
  useSays,
} from "../../shell/states";
import { PageFailures } from "../failures";
import { usePrintMode } from "../print-mode";
import { Narrowed, useClearFilters } from "../use-filters";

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
  const again = typeof retry === "function";
  useEffect(() => {
    if (!collected) return;
    report(block, error, again);
    return () => {
      report(block, undefined);
    };
  }, [collected, report, block, error, again]);
  if (collected) {
    const line = (
      <p
        data-block-unavailable
        data-mb-sealed=""
        className="py-2 text-meta text-ink-muted"
      >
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
          onClick={(event) => {
            if (retry === "reload") {
              window.location.reload();
              return;
            }
            // The button goes with the failure, so the block takes the focus.
            event.currentTarget
              .closest<HTMLElement>("[data-block]")
              ?.focus({ preventScroll: true });
            retry();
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
 * A block with nothing to draw: one quiet line in its place, never a box, so
 * the page's figures stay together. `children` says why there is nothing.
 * Without it the line is about the data: "Nothing in this period", or, where
 * the page's period leaves the block alone (`dated` false), "Nothing to show".
 *
 * `filtered` says the filters may be why, so while one of the page's filters is
 * set the line says "No data for these filters", and offers Clear filters where
 * they can be cleared (spec P3).
 *
 * `nothing` says the whole block read nothing for the page's dates, so a page
 * with a statement may leave its section out (pages/empty-sections.ts), whose
 * closing line then says "in this period": on the screen a block without dates
 * keeps its section. Leave it false where another tab or split may hold
 * something, or where a value is withheld from this reader.
 */
export function BlockEmpty({
  children,
  filtered = false,
  nothing = false,
  dated = true,
}: {
  children?: string;
  filtered?: boolean;
  nothing?: boolean;
  dated?: boolean;
}) {
  useVacant();
  const paper = usePrintMode() !== null;
  useSays(nothing && (dated || paper) ? "empty" : undefined);
  const clear = useClearFilters();
  const narrowed = useContext(Narrowed) || clear !== undefined;
  return (
    <div
      data-empty-state
      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-meta text-ink-muted"
    >
      <p>
        {filtered && narrowed
          ? "No data for these filters"
          : (children ??
            (dated ? "Nothing in this period" : "Nothing to show"))}
      </p>
      {filtered && clear !== undefined && <ClearFiltersAction clear={clear} />}
    </div>
  );
}

/** A map whose answer has rows and none with a place: neither the period nor the filters are why. */
export const NO_PLACES = "No points to show";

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
