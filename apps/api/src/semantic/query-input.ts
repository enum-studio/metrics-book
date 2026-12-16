import { z } from "zod";

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim() !== "" && value.isWellFormed());
const fieldFilter = z.strictObject({
  field: text(1024),
  operator: text(64),
  values: z.array(z.union([z.string().max(100_000), z.boolean()])).max(1000),
  modifier: text(64).optional(),
  aggregation: text(64).optional(),
});
/**
 * Groups of filters, any of which a row may match, as anfra 0.26.0 takes them.
 * A report's cross-filter is one: a group per picked row. An empty `or` or
 * group is refused, as anfra refuses it.
 */
const orFilter = z.strictObject({
  or: z
    .array(z.strictObject({ filters: z.array(fieldFilter).min(1).max(100) }))
    .min(1)
    .max(1000),
});
export const queryTransforms = z.strictObject({
  filters: z.array(z.union([fieldFilter, orFilter])).max(100),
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
 * Every filter on a field, the ones inside `or` groups included, each with
 * its place in the input. A check that reads filters reads them here, so no
 * group hides a filter from it.
 */
export function fieldFilters(
  input: Pick<QueryTransforms, "filters">,
): { at: string; filter: z.infer<typeof fieldFilter> }[] {
  return input.filters.flatMap((filter, index) => {
    const at = `filters[${String(index)}]`;
    if (!("or" in filter)) return [{ at, filter }];
    return filter.or.flatMap((group, groupIndex) =>
      group.filters.map((each, eachIndex) => ({
        at: `${at}.or[${String(groupIndex)}].filters[${String(eachIndex)}]`,
        filter: each,
      })),
    );
  });
}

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
  for (const { at, filter } of fieldFilters(input)) {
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
