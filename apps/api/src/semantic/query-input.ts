import { z } from "zod";

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim() !== "" && value.isWellFormed());
export const queryTransforms = z.strictObject({
  filters: z
    .array(
      z.strictObject({
        field: text(1024),
        operator: text(64),
        values: z
          .array(z.union([z.string().max(100_000), z.boolean()]))
          .max(1000),
        modifier: text(64).optional(),
        aggregation: text(64).optional(),
      }),
    )
    .max(100),
  conditions: z.array(z.strictObject({ expr: text(100_000) })).max(100),
  sorts: z
    .array(
      z.strictObject({ field: text(1024), direction: z.enum(["asc", "desc"]) }),
    )
    .max(100),
  dateDrills: z
    .array(z.strictObject({ field: text(1024), grain: text(64) }))
    .max(100),
});
export type QueryTransforms = z.infer<typeof queryTransforms>;

/**
 * Every string of a query's structured input that anfra may read as AQL: the
 * conditions' expressions and the field, operator, modifier, aggregation and
 * grain names. A filter's `values` are data anfra compares with, not AQL, so
 * they are left out: they may hold any text, quotes and words like "space"
 * included.
 */
export function inputAqlTexts(
  input: QueryTransforms,
): { field: string; text: string }[] {
  const texts: { field: string; text: string }[] = [];
  const add = (field: string, text: string | undefined) => {
    if (text !== undefined) texts.push({ field: `input.${field}`, text });
  };
  for (const [index, filter] of input.filters.entries()) {
    const at = `filters[${String(index)}]`;
    add(`${at}.field`, filter.field);
    add(`${at}.operator`, filter.operator);
    add(`${at}.modifier`, filter.modifier);
    add(`${at}.aggregation`, filter.aggregation);
  }
  for (const [index, condition] of input.conditions.entries())
    add(`conditions[${String(index)}].expr`, condition.expr);
  for (const [index, sort] of input.sorts.entries())
    add(`sorts[${String(index)}].field`, sort.field);
  for (const [index, drill] of input.dateDrills.entries()) {
    add(`dateDrills[${String(index)}].field`, drill.field);
    add(`dateDrills[${String(index)}].grain`, drill.grain);
  }
  return texts;
}
