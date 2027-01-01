import { PERIODS } from "@metrics-book/charts/page-filters";
import { z } from "zod";
import { pageDataFreshness } from "./page-freshness.js";
import { APP_READ_KEY_LIMIT } from "./rate-limit.js";

/**
 * What an app sends to one of its declared reads, and what it gets back
 * (docs/specs/2026-12-23-apps-and-their-contracts.md, D7). It sends keys,
 * values for the filters the read declares and a period, and never AQL.
 */

/** The header an app's server sends the person's token in. */
export const APP_PERSON_HEADER = "metrics-book-person";

/** The most keys any setting allows; a deployment's own limit is lower by default. */
export const APP_READ_MAX_KEYS = APP_READ_KEY_LIMIT.max;

/** The periods a read takes, by name, as the filter bar has them. */
export const APP_READ_PERIODS: readonly string[] = PERIODS.map((each) => each);

const stored = z.union([z.string().max(1024), z.number(), z.boolean()]);

export const appReadInput = z.strictObject({
  /** The rows to answer, by the value of the read's `rows` dimension. */
  keys: z.array(stored).min(1).max(APP_READ_MAX_KEYS).optional(),
  /** By a dimension the read lists under `filters`: the rows that hold one of the values. */
  filters: z
    .record(z.string().max(1024), z.array(stored).min(1).max(100))
    .optional(),
  /** A period of the project's filter bar; without it the project's default. */
  period: z
    .string()
    .refine(
      (value) => PERIODS.some((each) => each === value),
      `Use one of ${PERIODS.join(", ")}.`,
    )
    .optional(),
});
export type AppReadInput = z.infer<typeof appReadInput>;

const cell = z.object({
  /** As stored, or as masked. A number is a decimal string; null where there is none. */
  value: z.union([z.string(), z.boolean()]).nullable(),
  /** As a table draws it, except that a date stays YYYY-MM-DD. */
  short: z.string(),
  /** In full, as a table says it on hover. */
  full: z.string(),
});
export type AppReadCell = z.infer<typeof cell>;

const column = z.object({
  /** The key of its values in each row. */
  name: z.string(),
  kind: z.enum(["dimension", "metric"]),
  /** A metric's dataset. */
  dataset: z.string().optional(),
  /** The governed name. */
  label: z.string(),
  short_name: z.string().optional(),
  /** Its first sentence, in this reader's words. */
  description: z.string().optional(),
  format: z.string().nullable(),
  unit: z.string().nullable(),
  /** Which way is better: up, down or neither said. */
  direction: z.string().nullable(),
});
export type AppReadColumn = z.infer<typeof column>;

export const appReadAnswer = z.object({
  read: z.string(),
  /** Whose numbers these are: their rows, their masks. */
  for: z.object({
    kind: z.enum(["person", "service_account"]),
    id: z.string(),
  }),
  /** The days the numbers cover, or null where no metric of the read has a date. */
  period: z
    .object({
      name: z.string(),
      from: z.string(),
      to: z.string(),
      /**
       * There where a period to date holds no complete day yet, so the days are
       * those of the one before it: why, as a sentence for the reader.
       */
      stepped_back: z.string().optional(),
    })
    .nullable(),
  columns: z.array(column),
  /** One object a row, by column name. A read without `rows` has one. */
  rows: z.array(z.record(z.string(), cell)),
  /** Metrics the read lists that are left out for this reader, and why. */
  withheld: z.array(
    z.object({ name: z.string(), code: z.string(), message: z.string() }),
  ),
  /** The columns whose values are masked here, and by which tag. */
  masked: z.array(
    z.object({ name: z.string(), tag: z.string(), mask: z.string() }),
  ),
  /** False where the answer reached the row limit, so there may be more: narrow by keys or filters. */
  complete: z.boolean(),
  /** How fresh the metrics are, as a page says it; null where nothing says. */
  freshness: pageDataFreshness.nullable(),
});
export type AppReadAnswer = z.infer<typeof appReadAnswer>;

/** The metrics of an app's reads, as the web app words them for its page. */
export const appMetricsAnswer = z.object({
  metrics: z.array(
    z.object({
      dataset: z.string(),
      name: z.string(),
      label: z.string(),
      short_name: z.string().optional(),
      /** The sentence our card shows. */
      text: z.string(),
      format: z.string().nullable(),
      unit: z.string().nullable(),
      /** Which way is good: `higher_is_better`, `lower_is_better` or nothing said. */
      direction: z.string().nullable(),
    }),
  ),
});
export type AppMetricsAnswer = z.infer<typeof appMetricsAnswer>;
