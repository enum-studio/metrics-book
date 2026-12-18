import { aqlLiteral } from "@metrics-book/charts/page-queries";
import { z } from "zod";
import { literalOf } from "./filter-literal.js";

/** A dimension a personal or team alert filters or breaks down by. */
export const alertField = z
  .string()
  .max(200)
  .regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u);
/**
 * What alert_filters_valid refuses in a text value, as a budget split value
 * does: format and private-use characters (bidi controls, zero-width, tags),
 * fillers, braille blank and variation selectors. It renders as nothing, so a
 * value that reads "DK" is "DK". The database's ranges are the authority.
 */
const INVISIBLE =
  /[\p{Cf}\p{Co}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2065\u2800\u3164\uFE00-\uFE0F\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u;
const filterValue = z.union([
  // Characters, not UTF-16 units, as alert_filters_valid counts them.
  z
    .string()
    .min(1)
    .refine(
      (value) => Array.from(value).length <= 200,
      "Use a value of at most 200 characters.",
    )
    .refine(
      (value) =>
        value.isWellFormed() &&
        !/\p{Cc}/u.test(value) &&
        !INVISIBLE.test(value) &&
        aqlLiteral(value) !== null,
      "Use a value with no control, format or invisible characters.",
    )
    // JSON Schema counts characters too, so the contract states the bound.
    .meta({ maxLength: 200 }),
  z.number().min(-1e308).max(1e308),
  z.boolean(),
]);
/**
 * A personal or team alert's filters: "is one of" on each field, the shape of
 * a page figure's `where` without its label. The database checks it again.
 */
export const alertFilters = z
  .array(
    z.strictObject({
      field: alertField,
      values: z
        .array(filterValue)
        .min(1)
        .max(20)
        .refine(
          (values) => new Set(values).size === values.length,
          "Name each value once.",
        ),
    }),
  )
  .max(5)
  .refine(
    (filters) =>
      new Set(filters.map((filter) => filter.field)).size === filters.length,
    "Name each field once; list its values together.",
  );
export type AlertFilter = z.infer<typeof alertFilters>[number];

/** A filter value its field's catalog type cannot take. */
export class AlertFilterValueError extends Error {
  constructor(
    readonly field: string,
    readonly value: string | number | boolean,
    readonly type: string | null,
  ) {
    super(`A value of ${field} is not of type ${type ?? "text"}.`);
  }
}

/**
 * The AQL filter clauses of an alert's filters. Each value is written as its
 * field's catalog type takes it, by the rules a metric's rows use (literalOf):
 * a number or true or false is read as its text, so a text field gets it
 * quoted and a number or true/false field gets it bare. A value its type
 * cannot take throws AlertFilterValueError. Creation and evaluation both
 * write through this, so a rule that was accepted is the rule that runs.
 */
export function filterClauses(
  filters: readonly AlertFilter[],
  types: ReadonlyMap<string, string | null>,
): string[] {
  return filters.map(({ field, values }) => {
    if (!alertField.safeParse(field).success)
      throw new Error("Invalid alert filter field");
    const type = types.get(field) ?? null;
    const literals = values.map((value) => {
      const literal = literalOf(
        typeof value === "string" ? value : String(value),
        type,
      );
      if (literal === null) throw new AlertFilterValueError(field, value, type);
      return literal;
    });
    return literals.length === 1
      ? `${field} == ${literals[0] ?? ""}`
      : `${field} in [${literals.join(", ")}]`;
  });
}
