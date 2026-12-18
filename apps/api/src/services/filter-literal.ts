import { z } from "zod";
import { aqlLiteral } from "@metrics-book/charts/page-queries";

const calendarDay = z.iso.date();

/**
 * A filter value as the AQL literal its field's type takes, or null when the
 * value is not one of that type. A metric's rows and a personal or team alert
 * write their filters with it, so both take the same values.
 */
export function literalOf(
  value: string | number | boolean,
  type: string | null,
): string | null {
  if (typeof value !== "string") return String(value);
  if (type === "date")
    return /^\d{4}-\d{2}-\d{2}(?:[T ]00:00:00(?:\.0+)?Z?)?$/u.test(value) &&
      calendarDay.safeParse(value.slice(0, 10)).success
      ? `@${value.slice(0, 10)}`
      : null;
  if (type === "number") return /^-?\d+(?:\.\d+)?$/u.test(value) ? value : null;
  if (type === "truefalse")
    return value === "true" || value === "false" ? value : null;
  // A moment has no literal this can write exactly.
  if (type === "datetime") return null;
  return aqlLiteral(value);
}
