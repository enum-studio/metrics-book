import type { TableColumn } from "@metrics-book/charts/page-queries";
import type { Page } from "../../data";
import type { Action } from "../records/data";
import { inputsOf } from "../types";

/** A real day written `2026-01-31`, the only shape a date field takes. */
const plainDate = (text: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) return false;
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
};

/**
 * What an app action's panel starts with from a row, by `fill` of its table
 * (D5): the text of each field it names a column for, as the row holds it. A
 * masked, withheld or empty value is left out, so its field stands empty, and
 * so is one the field cannot take.
 */
export function rowFill({
  fill,
  action,
  columns,
  row,
  hidden,
}: {
  /** The table's `fill` input. */
  fill: unknown;
  action: Action;
  columns: readonly TableColumn[];
  row: Readonly<Record<string, unknown>>;
  /** Whether this reader gets the column masked or not at all. */
  hidden: (column: TableColumn) => boolean;
}): Readonly<Record<string, string>> {
  const named = inputsOf(inputsOf(fill)[action.name]);
  return Object.fromEntries(
    action.fields.flatMap((field): [string, string][] => {
      const ref = named[field.name];
      const column = columns.find(
        (each) =>
          (each.kind === "dimension" || each.kind === "metric") &&
          each.where === undefined &&
          (each.name === ref ||
            (each.dataset !== undefined &&
              `${each.dataset}.${each.name}` === ref)),
      );
      if (column === undefined || hidden(column)) return [];
      const value = row[column.name];
      if (
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean"
      )
        return [];
      const text = String(value);
      const takes =
        text !== "" &&
        field.type !== "bool" &&
        (field.type !== "number" || Number.isFinite(Number(text))) &&
        (field.type !== "choice" || field.options?.includes(text) === true) &&
        (field.type !== "date" || plainDate(text));
      return takes ? [[field.name, text]] : [];
    }),
  );
}

/** Whether the page knows of a data load after `at`, both as instants. */
export const loadedSince = (freshness: Page["data_freshness"], at: number) =>
  freshness?.inputs.some(
    ({ loaded_at }) => loaded_at !== null && Date.parse(loaded_at) > at,
  ) ?? false;
