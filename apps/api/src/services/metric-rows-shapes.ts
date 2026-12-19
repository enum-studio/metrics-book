import { z } from "zod";
import { MASKS } from "./masking.js";

const FIELD = /^[A-Za-z_]\w*\.[A-Za-z_]\w*$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
/** At most this many filters: a page's own, its period and the point clicked. */
const MAX_FILTERS = 50;
const MAX_VALUES = 1000;

const field = z.string().max(256).regex(FIELD, "Name a field as model.field.");

/**
 * One filter on the number. The period, a page's filters, a report's filters
 * and the point a reader clicked are all filters; nothing here is AQL.
 */
export const rowsFilter = z.discriminatedUnion("operator", [
  z.strictObject({
    field,
    operator: z.enum(["is", "is_not"]),
    values: z
      .array(z.union([z.string().max(10_000), z.boolean(), z.number()]))
      .min(1)
      .max(MAX_VALUES),
  }),
  z.strictObject({
    field,
    operator: z.enum(["is_null", "is_not_null"]),
  }),
  z
    .strictObject({
      field,
      operator: z.literal("between"),
      /** The first and the last day, both included. */
      values: z.tuple([z.string().regex(DAY), z.string().regex(DAY)]),
    })
    .refine(({ values: [from, to] }) => from <= to, {
      message: "The first day is not after the last.",
      path: ["values"],
    }),
]);
export type RowsFilter = z.infer<typeof rowsFilter>;

export const rowsInput = z.strictObject({
  filters: z
    .array(rowsFilter)
    .max(MAX_FILTERS)
    .default([])
    .describe(
      "What the number is limited to: {field, operator, values}. between takes a first and a last day.",
    ),
  from: z
    .string()
    .regex(DAY)
    .optional()
    .describe("First day of the period, on the metric's own date."),
  to: z
    .string()
    .regex(DAY)
    .optional()
    .describe("Last day of the period, on the metric's own date."),
  part: z
    .string()
    .max(256)
    .optional()
    .describe(
      "Which part of a ratio or of a number over several models to list, by the name in parts. Defaults to the first.",
    ),
  page_size: z.number().int().min(1).max(1000).default(100),
});
export type RowsInput = z.input<typeof rowsInput>;

/** Why there is no list, or why the list does not come to the number. */
export const ROWS_REASONS = [
  // No list, whoever asks.
  "share_of_total",
  "other_period",
  "running_total",
  "nested_totals",
  "conditional",
  "many_parts",
  "not_modelled",
  "no_key",
  // No list for this reader.
  "definition_hidden",
  "masked_value",
  "masked_key",
  "masked_filter",
  "row_rules",
  // A list that does not come to the number.
  "ignores_filters",
  "rows_repeat",
  "does_not_add_up",
] as const;
export type RowsReason = (typeof ROWS_REASONS)[number];

export const rowsAnswer = z.object({
  metric: z.object({
    id: z.string(),
    name: z.string(),
    label: z.string().nullable(),
    dataset: z.string(),
    format: z.string().nullable(),
  }),
  /** The number at these filters; null when it has no value or was not read. */
  value: z.string().nullable(),
  /** The pieces the number is worked out from. One, its own name, when it is whole. */
  parts: z.array(
    z.object({ name: z.string(), label: z.string(), listed: z.boolean() }),
  ),
  /** The part these rows belong to. */
  part: z.object({
    name: z.string(),
    label: z.string(),
    format: z.string().nullable(),
    value: z.string().nullable(),
    /** How the rows give the part's value. */
    how: z
      .enum([
        "sum",
        "count",
        "distinct",
        "average",
        "median",
        "lowest",
        "highest",
      ])
      .nullable(),
  }),
  /**
   * adds_up: the rows come to the value. summary: the value is their average,
   * median, lowest or highest, checked. capped: more rows than one answer
   * holds. differs: they do not come to it, and reason says why. none: there
   * is no list, and reason says why.
   */
  status: z.enum(["adds_up", "summary", "capped", "differs", "none"]),
  reason: z
    .object({
      code: z.enum(ROWS_REASONS),
      message: z.string(),
      suggestion: z.string().nullable(),
      /** The policy tag that hides the rows, when one does. */
      tag: z
        .object({ name: z.string(), description: z.string().nullable() })
        .nullable(),
    })
    .nullable(),
  /** The day a "latest" number is read on; the rows are held to it. */
  held_to: z.object({ field: z.string(), value: z.string() }).nullable(),
  rows: z
    .object({
      /**
       * How many rows there are, those that add nothing among them; null past
       * the cap when it is not known.
       */
      total: z.number().int().nullable(),
      /** How many of them this answer holds, over all its pages and in the CSV. */
      listed: z.number().int(),
      /**
       * How many were left out because they add nothing: their value is 0 or
       * empty, or for an average, median, lowest or highest it is empty. Rows
       * the number's own query skips, such as those without the field it
       * averages, are never read, so they are in none of the counts.
       */
      left_out: z.number().int(),
      /** What the listed rows add up to; null where they are not added up. */
      sum: z.string().nullable(),
      /** The listed rows' part of the value, past the cap of a sum only. */
      share: z.number().nullable(),
      columns: z.array(
        z.object({
          name: z.string(),
          label: z.string(),
          field: z.string().nullable(),
          type: z.string().nullable(),
          /**
           * The number format its field declares, for showing its values; the
           * records keep the stored ones. Not required: mb reads an api older
           * than this.
           */
          format: z.string().nullable().optional(),
          role: z.enum(["key", "date", "value", "other"]),
          mask: z.enum(MASKS).nullable(),
          /** Whether the list shows it: every other column is in the records and the CSV alone. */
          shown: z.boolean(),
          /**
           * The entity page this column names, such as products/[product], and
           * the column that holds the value its path takes.
           */
          link: z.object({ page: z.string(), key: z.string() }).nullable(),
        }),
      ),
      /**
       * Columns left out for this reader: their mask cannot name a row, they
       * would be joined on a masked field, a row rule does not cover their
       * model, they are a time of day under row rules, or their join was
       * refused. A field marked hidden in the model is not named.
       */
      hidden_columns: z.array(z.string()),
      /**
       * Columns left out because their join would have removed rows from the
       * list: some rows name something the other model does not hold.
       */
      dropped_columns: z.array(z.string()),
      /**
       * Columns whose join may have removed rows, where that could not be
       * checked, such as past the most rows one answer holds.
       */
      unchecked_columns: z.array(z.string()),
      records: z.array(z.array(z.union([z.string(), z.boolean(), z.null()]))),
      result_id: z.string(),
      next_cursor: z.string().nullable(),
      csv_url: z.string(),
      csv_expires_at: z.iso.datetime(),
      /** The query that listed them, to run or to change. */
      aql: z.string(),
    })
    .nullable(),
});
export type RowsAnswer = z.infer<typeof rowsAnswer>;
