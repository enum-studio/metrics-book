import { dateTimeFormat } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { brandQuery } from "../shell/brand";
import { inputsOf } from "./blocks/types";
import {
  filtersFor,
  plansWait,
  trendRanges,
  type PageFilters,
} from "./filters";

/** Said where a period has no complete day yet, so nothing is compared. */
export const NOTHING_COMPLETE = "No complete day to compare yet";

/** The last day a number or a change covers: "to 22 Dec". */
export const toDay = (day: string, locale: string) =>
  `to ${dateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`))}`;

/**
 * The day a change runs to, such as "to 22 Dec", where the number beside
 * it holds an unfinished day that the change leaves out (`PageFilters.whole`).
 */
export function changeUntil(
  { whole }: Pick<PageFilters, "whole">,
  locale: string,
): string | undefined {
  return whole === undefined ? undefined : toDay(whole.end, locale);
}

/**
 * Whether only this number or block has nothing to compare, since its own
 * source is behind. Where the whole page has none, the filter bar says it.
 */
export const nothingOfItsOwn = (
  own: Pick<PageFilters, "soFar" | "compare">,
  page: Pick<PageFilters, "soFar">,
) => own.soFar === true && page.soFar !== true && own.compare !== "none";

/**
 * Whether a block other than tiles shows changes and has none to show, since
 * its own source is behind. A trend compares its own steps, so it can have
 * something to compare where the page's period has nothing, and the other way
 * round. A waterfall of complete days says so itself.
 */
export function missesChange(
  name: string,
  inputs: Readonly<Record<string, unknown>>,
  own: PageFilters,
  page: PageFilters,
): boolean {
  if (inputs.period === false) return false;
  if (name === "trend")
    return (
      inputs.compare !== false &&
      trendRanges(inputs, own).comparison === null &&
      trendRanges(inputs, page).comparison !== null
    );
  if (!nothingOfItsOwn(own, page)) return false;
  switch (name) {
    case "table":
      return (
        Array.isArray(inputs.columns) &&
        inputs.columns.some((column) => inputsOf(column).change !== undefined)
      );
    case "map":
      return inputs.compare === true;
    case "waterfall":
      return inputs.compare !== false && inputs.completed_days !== true;
    case "profit_and_loss":
      return inputs.compare !== false;
    default:
      return false;
  }
}

/**
 * What a number or a block set against a plan says of its days: the last one
 * it holds, "to 22 Dec", where the period runs further, or that no day is
 * complete yet, so there is nothing to compare (`PageFilters.asked`).
 */
export const planUntil = (
  { asked, range, soFar }: Pick<PageFilters, "asked" | "range" | "soFar">,
  locale: string,
): string | undefined =>
  asked === undefined
    ? undefined
    : soFar === true
      ? NOTHING_COMPLETE
      : toDay(range.end, locale);

/** Whether a table's plan stands empty, for want of a complete day. */
export const tableWaits = (
  name: string,
  filters: Pick<PageFilters, "asked" | "planned" | "soFar">,
): boolean =>
  name === "table" &&
  (filters.planned ?? []).some((metric) => plansWait(filters, metric));

/**
 * The same under a block that sets a metric against its plan. The app's own
 * tiles say it on each tile, and its own trend names the days it draws.
 */
export function PlanUntil({
  name,
  inputs,
  filters,
}: {
  name: string;
  inputs: Readonly<Record<string, unknown>>;
  filters: PageFilters;
}) {
  // A table keeps the day so far, with its plan's cells empty.
  if (tableWaits(name, filters)) return <PlanLine />;
  const own =
    name === "kpi_tiles"
      ? inputs.draw === undefined
        ? undefined
        : filtersFor(filters, filters.planned ?? [])
      : filters;
  if (own?.asked === undefined) return null;
  // A trend with a window has steps before the period's own days.
  const { start, end } =
    name === "trend" ? trendRanges(inputs, own).range : own.range;
  if (end < start) return <PlanLine />;
  if (name === "trend" && inputs.draw === undefined) return null;
  return <PlanLine end={end} />;
}

/** The line itself, which alone reads how the project writes a date. */
function PlanLine({ end }: { end?: string }) {
  const { data: brand } = useQuery({
    ...brandQuery,
    enabled: end !== undefined,
  });
  if (end !== undefined && brand === undefined) return null;
  return (
    <p data-plan-until={end ?? ""} className="text-meta text-ink-muted">
      {end === undefined || brand === undefined
        ? NOTHING_COMPLETE
        : `Actual and plan ${toDay(end, brand.locale)}`}
    </p>
  );
}

/** The same for a block whose changes stand in many places, such as a table's column. */
export function ChangesUntil({ filters }: { filters: PageFilters }) {
  const { data: brand } = useQuery(brandQuery);
  const until = brand && changeUntil(filters, brand.locale);
  if (until === undefined) return null;
  return (
    <p
      data-change-until={filters.whole?.end}
      className="text-meta text-ink-muted"
    >
      Changes {until}
    </p>
  );
}
