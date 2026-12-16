import { aqlLiteral } from "@metrics-book/charts/page-queries";
import { z } from "zod";

/** A dimension a personal or team alert filters or breaks down by. */
export const alertField = z
  .string()
  .max(200)
  .regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u);
const filterValue = z.union([
  // Characters, not UTF-16 units, as alert_filters_valid counts them.
  z
    .string()
    .min(1)
    .refine(
      (value) => [...value].length <= 200,
      "Use a value of at most 200 characters.",
    )
    .refine(
      (value) =>
        value.isWellFormed() &&
        !/\p{Cc}/u.test(value) &&
        aqlLiteral(value) !== null,
      "Use a value with no control characters.",
    ),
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

/** The AQL filter clauses of an alert's filters, every value through aqlLiteral. */
export function filterClauses(filters: readonly AlertFilter[]): string[] {
  return filters.map(({ field, values }) => {
    if (!alertField.safeParse(field).success)
      throw new Error("Invalid alert filter field");
    const literals = values.map((value) => {
      const literal = aqlLiteral(value);
      if (literal === null)
        throw new Error("An alert filter holds a control character.");
      return literal;
    });
    return literals.length === 1
      ? `${field} == ${literals[0] ?? ""}`
      : `${field} in [${literals.join(", ")}]`;
  });
}
