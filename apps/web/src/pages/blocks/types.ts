import { appliesWhen, figureOf } from "@metrics-book/charts/page-queries";
import type { ComponentType } from "react";
import type { Theme } from "../../shell/theme";
import type { MetricRef, Page } from "../data";
import type { PageFilters, QueryInput } from "../filters";
import { tileLinkOf } from "./tile-link";

export type Parameter = Page["parameter"];
export type Width = "full" | "half" | "third" | "two_thirds";

/** What every block receives: its inputs from the page file, the filters, the entity the page is for, its size and the theme. */
export type BlockProps = {
  inputs: Readonly<Record<string, unknown>>;
  areas?: Page["areas"];
  recordTypes?: Page["record_types"];
  hasNaming?: boolean;
  metricSearch?: { value: string; change: (value: string) => void };
  /** Where the block sits on the page, by section and block position, for keys that must be its own. */
  place?: { section: number; block: number };
  filters: PageFilters;
  /** The page shows a filter bar, so its filters, not a guide's period, govern the values. */
  filtered?: boolean;
  parameter: Parameter;
  width: Width;
  theme: Theme;
  actions?: readonly string[];
};
export type Block = ComponentType<BlockProps>;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const inputsOf = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};

export const WIDTHS = ["full", "half", "third", "two_thirds"] as const;
export const widthOf = (inputs: unknown): Width =>
  (isRecord(inputs) && WIDTHS.find((width) => width === inputs.width)) ||
  "full";

export function metricRef(value: unknown): MetricRef | undefined {
  if (!isRecord(value)) return undefined;
  const { dataset } = value;
  const figure = figureOf(value);
  if (figure === null || typeof dataset !== "string") return undefined;
  const { metric, where, label } = figure;
  const link = tileLinkOf(value.link);
  const applies = appliesWhen(value);
  return {
    metric,
    dataset,
    ...(where && { where }),
    ...(label !== undefined && { heading: label }),
    ...(link && { link }),
    ...(applies && { applies }),
  };
}
export const metricRefs = (value: unknown): MetricRef[] =>
  Array.isArray(value)
    ? value.flatMap((each: unknown) => metricRef(each) ?? [])
    : [];

/** The dimension filters, and the entity the page is for as one more, as the query service's input. */
export function scopedInput(
  input: QueryInput,
  parameter: Parameter,
): QueryInput {
  if (parameter === null) return input;
  return {
    ...input,
    filters: [
      ...input.filters,
      {
        field: parameter.dimension,
        operator: "is",
        values: [parameter.value],
      },
    ],
  };
}
