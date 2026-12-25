import type { TableColumn } from "@metrics-book/charts/page-queries";
import type { Action } from "../records/data";
import { inputsOf } from "../types";

/** A real day written `2026-01-31`, the only shape a date field takes. */
const plainDate = (text: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) return false;
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
};

/** A decimal's value as written one way, or null where `text` is no decimal. */
const decimal = (text: string): string | null => {
  const found = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?\s*$/iu.exec(text);
  if (found === null) return null;
  const [, sign = "", whole = "", fraction = "", power = "0"] = found;
  if (whole + fraction === "") return null;
  const digits = (whole + fraction).replace(/^0+/u, "");
  const kept = digits.replace(/0+$/u, "");
  if (kept === "") return "0";
  const exponent =
    Number(power) - fraction.length + digits.length - kept.length;
  return `${sign === "-" ? "-" : ""}${kept}e${String(exponent)}`;
};

/** Whether the number posted for `text` is the one it says, and no rounding of it. */
const exactNumber = (text: string) => {
  const written = decimal(text);
  return written !== null && written === decimal(String(Number(text)));
};

/** The column each field of the action is filled from, by `fill` of its table. */
function filledFrom(
  fill: unknown,
  action: Action,
  columns: readonly TableColumn[],
) {
  const named = inputsOf(inputsOf(fill)[action.name]);
  return (field: string) =>
    columns.find(
      (each) =>
        (each.kind === "dimension" || each.kind === "metric") &&
        each.where === undefined &&
        (each.name === named[field] ||
          (each.dataset !== undefined &&
            `${each.dataset}.${each.name}` === named[field])),
    );
}

/**
 * The number format of the column each number field is filled from, where the table
 * writes that column by one, so the panel writes it the same way.
 */
export function fillFormats({
  fill,
  action,
  columns,
  formats,
}: {
  fill: unknown;
  action: Action;
  columns: readonly TableColumn[];
  /** The formats the table writes its columns by, by column name. */
  formats: Readonly<Record<string, string | null>>;
}): Readonly<Record<string, string>> {
  const from = filledFrom(fill, action, columns);
  return Object.fromEntries(
    action.fields.flatMap(({ name, type }): [string, string][] => {
      const column = from(name);
      const format =
        type === "number" && column?.kind === "metric"
          ? formats[column.name]
          : undefined;
      return format == null ? [] : [[name, format]];
    }),
  );
}

/**
 * What an action's panel starts with from a row, by `fill` of its table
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
  const from = filledFrom(fill, action, columns);
  return Object.fromEntries(
    action.fields.flatMap((field): [string, string][] => {
      const column = from(field.name);
      if (column === undefined || hidden(column)) return [];
      const value = row[column.name];
      if (
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean"
      )
        return [];
      // A whole number past this was rounded when the answer was read, so its
      // text would name another number, or another object.
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) return [];
      const text = String(value);
      const takes =
        text !== "" &&
        field.type !== "bool" &&
        field.type !== "list" &&
        (field.type !== "number" || exactNumber(text)) &&
        (field.type !== "choice" || field.options?.includes(text) === true) &&
        (field.type !== "date" || plainDate(text));
      return takes ? [[field.name, text]] : [];
    }),
  );
}
