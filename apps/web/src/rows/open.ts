import { createContext, useContext } from "react";
import type { operations } from "../api/schema";
import type { MetricRef } from "../pages/data";
import type { PageFilters, Range } from "../pages/filters";
import { HintsDrawn } from "../pages/hint";
import { PreviewIdentity } from "../pages/preview-context";
import { scopedInput, type Parameter } from "../pages/blocks/types";

type RowsBody = NonNullable<
  operations["list_metric_rows"]["requestBody"]
>["content"]["application/json"];
export type RowsFilter = NonNullable<RowsBody["filters"]>[number];
export type RowsAnswer =
  operations["list_metric_rows"]["responses"][200]["content"]["application/json"];

/** One number a reader clicked: its metric and everything it is limited to. */
export type RowsTarget = {
  dataset: string;
  metric: string;
  /** What the number is called where it was clicked. */
  label: string;
  /** The days the number covers; none for a number without a period. */
  range?: Range;
  /** The field the days are on, when it is not the metric's own date. */
  date?: string;
  filters: RowsFilter[];
};

export type OpenRows = (target: RowsTarget, from: HTMLElement | null) => void;
export const RowsContext = createContext<OpenRows | undefined>(undefined);

/**
 * Opens the rows behind a number, or undefined where a number has none to
 * open: on an export, a printed page, a slide and a preview, as a page's (?)
 * buttons (hint.tsx), and while an admin views as another person, which the
 * api refuses (host.tsx). Nothing is read before it is called.
 */
export function useRowsOpener(): OpenRows | undefined {
  const open = useContext(RowsContext);
  const drawn = useContext(HintsDrawn);
  const previewed = useContext(PreviewIdentity) !== undefined;
  return drawn && !previewed ? open : undefined;
}

/** A value of a row or column heading as the filter that finds it; null when it cannot be one. */
export function groupFilter(field: string, value: unknown): RowsFilter | null {
  if (!/^[A-Za-z_]\w*\.[A-Za-z_]\w*$/u.test(field)) return null;
  if (value === null || value === undefined)
    return { field, operator: "is_null" };
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? { field, operator: "is", values: [value] }
    : null;
}

/** A page's figure as the number to open: the page's filters, its entity, its own limits and the groups it was read for. */
export function pageTarget(
  ref: Pick<MetricRef, "dataset" | "metric" | "where">,
  {
    label,
    filters,
    parameter,
    range = filters.range,
    date,
    groups = [],
  }: {
    label: string;
    filters: PageFilters;
    parameter: Parameter;
    /** Null for a number the page reads without its period. */
    range?: Range | null;
    date?: string | null;
    groups?: readonly RowsFilter[];
  },
): RowsTarget {
  return {
    dataset: ref.dataset,
    metric: ref.metric,
    label,
    ...(range !== null && { range }),
    ...(date != null && { date }),
    filters: [
      ...scopedInput(filters.input, parameter).filters.map(
        ({ field, values }): RowsFilter => ({ field, operator: "is", values }),
      ),
      ...(ref.where ?? []).map(({ field, values }): RowsFilter => ({
        field,
        operator: "is",
        values: [...values],
      })),
      ...groups,
    ],
  };
}

const DAY = 86_400_000;
/** The days of one step of a chart, kept inside the range the chart reads. */
export function stepRange(
  step: string,
  grain: "day" | "week" | "month",
  within: Range,
): Range {
  // An answer may write a day with its midnight.
  const start = step.slice(0, 10);
  const first = new Date(`${start}T00:00:00Z`);
  const last =
    grain === "month"
      ? new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0))
      : new Date(first.getTime() + (grain === "week" ? 6 : 0) * DAY);
  const end = last.toISOString().slice(0, 10);
  return {
    start: start < within.start ? within.start : start,
    end: end > within.end ? within.end : end,
  };
}
