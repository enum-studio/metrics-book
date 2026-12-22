import { queryOptions } from "@tanstack/react-query";
import { api, ApiError, read } from "../../../api/client";
import type { operations } from "../../../api/schema";
import { valueText } from "../../../shell/text";
import { daysOf, type Grain } from "./periods";

export type BudgetRecord = NonNullable<
  operations["list_records"]["responses"][200]["content"]["application/json"]
>["records"][number];
/** A record's budget as the exact decimal string the API stored. */
export function budgetValue(record: BudgetRecord): string | undefined {
  const value: unknown = record.fields["value"];
  return typeof value === "string" ? value : undefined;
}

// The write's shapes are the generated ones, so a change to set_budget breaks
// the build here instead of the page.
type RunAction = operations["run_action"];
type Answer = RunAction["responses"][200]["content"]["application/json"];
export type WriteItem = Extract<
  RunAction["requestBody"]["content"]["application/json"],
  { items: unknown }
>["items"][number];
export type Change = NonNullable<Answer["changes"]>[number];
export type WriteAnswer = {
  changes: Change[];
  counts: NonNullable<Answer["counts"]>;
  /** The targets at another grain that the write takes the place of. */
  replaced: NonNullable<Answer["replaced"]>;
};

/**
 * The budget records of a metric whose period overlaps the range, totals and
 * splits: without include_narrower the API leaves out every record narrowed
 * to a market. Records attach to the metric's bare name, not `dataset.metric`.
 */
export const budgetRecordsQuery = (metric: string, from: string, to: string) =>
  queryOptions({
    queryKey: ["budget", "records", metric, from, to],
    queryFn: async () =>
      (
        await read(
          api.GET("/api/v1/records/{type}", {
            params: {
              path: { type: "budget" },
              query: { metric, from, to, include_narrower: "true" },
            },
          }),
        )
      ).records,
    retry: false,
  });

/**
 * One set_budget call: all of the items or none. A dry run writes nothing.
 * With `replace`, the items take the place of targets at another grain.
 */
export async function writeBudget(
  items: readonly WriteItem[],
  dryRun: boolean,
  replace = false,
): Promise<WriteAnswer> {
  const { changes, counts, replaced } = await read(
    api.POST("/api/v1/actions/{name}", {
      params: { path: { name: "set_budget" }, query: { dry_run: dryRun } },
      body: { items: [...items], ...(replace ? { replace } : {}) },
    }),
  );
  if (changes === undefined || counts === undefined)
    throw new Error("set_budget answered without its changes");
  return { changes, counts, replaced: replaced ?? [] };
}

/** A value by the first day of its period, `YYYY-MM-DD`. */
export type Series = ReadonlyMap<string, number>;
export type Actuals = {
  /** The metric over the whole population, by period; in a split, the sum of the members. */
  total: Series;
  /** `plan_<metric>` by period, empty when the plan was not asked for. */
  plan: Series;
  /** In a split, each member's metric by period. */
  members: ReadonlyMap<string, Series>;
  /** In a split, each member's plan by period; empty when the plan has no such breakdown. */
  planMembers: ReadonlyMap<string, Series>;
};

export type ActualsRequest = {
  dataset: string;
  metric: string;
  /** The metric's date field (`values.date`). */
  date: string;
  grain: Grain;
  year: number;
  /** The month whose days are read; only at the day grain. */
  month?: number;
  /** The breakdown field to split by (`values.breakdowns[by]`), or null. */
  member: string | null;
  /**
   * Ask for `plan_<metric>` too: only when the catalog has it and, with a
   * member, only when the plan breaks down by the same dimension.
   */
  plan: boolean;
};

/** A page that is cut short would leave values out, so it is refused. */
function refuseMore(answer: {
  has_more: boolean;
  next_cursor?: string | null;
}) {
  if (answer.has_more || answer.next_cursor)
    throw new ApiError(
      422,
      "budget.actuals_too_many",
      "The period has more values than one page holds. Choose a dimension with fewer values.",
    );
}

const cellNumber = (cell: unknown) =>
  typeof cell === "string" || typeof cell === "number" ? Number(cell) : null;

/**
 * The metric and its plan over the chosen year, or one month of it, at the chosen grain, through
 * the governed query route the pages use, so anfra computes each quarter and
 * year itself. Display numbers only; the budget stays a string.
 */
export const actualsQuery = (request: ActualsRequest) =>
  queryOptions({
    queryKey: ["budget", "actuals", request],
    retry: false,
    queryFn: async (): Promise<Actuals> => {
      const { dataset, metric, date, grain, year, month, member, plan } =
        request;
      const days = month === undefined ? [] : daysOf(year, month);
      const first = days[0]?.from ?? `${String(year)}-01-01`;
      const last = days.at(-1)?.to ?? `${String(year)}-12-31`;
      const aql = `explore { dimensions { period: ${date} | ${grain}()${
        member === null ? "" : `, member: ${member}`
      } } measures { actual: ${metric}${
        plan ? `, plan: plan_${metric}` : ""
      } } filters { ${date} >= @${first}, ${date} <= @${last} } sorts { period asc } }`;
      const answer = await read(
        api.POST("/api/v1/query", {
          body: { dataset, aql, limit: 1000, page_size: 1000 },
        }),
      );
      refuseMore(answer);
      const { fields, records } = answer.result;
      const period = fields.indexOf("period");
      const who = fields.indexOf("member");
      const actual = fields.indexOf("actual");
      const planned = fields.indexOf("plan");
      const total = new Map<string, number>();
      const planSeries = new Map<string, number>();
      const members = new Map<string, Map<string, number>>();
      const planMembers = new Map<string, Map<string, number>>();
      for (const row of records) {
        const start = valueText(row[period]).slice(0, 10);
        const value = cellNumber(row[actual]);
        if (value !== null) {
          if (member === null) total.set(start, value);
          else {
            const name = valueText(row[who]);
            const series = members.get(name) ?? new Map<string, number>();
            series.set(start, value);
            members.set(name, series);
            total.set(start, (total.get(start) ?? 0) + value);
          }
        }
        const target = planned < 0 ? null : cellNumber(row[planned]);
        if (target !== null) {
          planSeries.set(start, (planSeries.get(start) ?? 0) + target);
          if (member !== null) {
            const name = valueText(row[who]);
            const series = planMembers.get(name) ?? new Map<string, number>();
            series.set(start, target);
            planMembers.set(name, series);
          }
        }
      }
      return { total, plan: planSeries, members, planMembers };
    },
  });

/**
 * The values of a split the metric has had between two days. A period that has
 * not begun has none of its own, and each of them can still take a target.
 */
export const valuesQuery = (request: {
  dataset: string;
  metric: string;
  date: string;
  member: string;
  from: string;
  to: string;
}) =>
  queryOptions({
    queryKey: ["budget", "values", request],
    retry: false,
    queryFn: async (): Promise<string[]> => {
      const { dataset, metric, date, member, from, to } = request;
      const aql = `explore { dimensions { member: ${member} } measures { actual: ${metric} } filters { ${date} >= @${from}, ${date} <= @${to} } sorts { member asc } }`;
      const answer = await read(
        api.POST("/api/v1/query", {
          body: { dataset, aql, limit: 1000, page_size: 1000 },
        }),
      );
      refuseMore(answer);
      const { result } = answer;
      const who = result.fields.indexOf("member");
      // Rows that name no value have nothing to set a target for.
      return result.records.flatMap((row) =>
        row[who] === null || row[who] === "" ? [] : [valueText(row[who])],
      );
    },
  });

/**
 * The start of the latest month each value of a split has an actual in, up to
 * and with `to`; under "" when there is no split. A zero is no evidence that
 * the metric went on: a calendar gives one to every month, also those ahead.
 */
export const latestQuery = (request: {
  dataset: string;
  metric: string;
  date: string;
  member: string | null;
  from: string;
  to: string;
}) =>
  queryOptions({
    queryKey: ["budget", "latest", request],
    retry: false,
    queryFn: async (): Promise<ReadonlyMap<string, string>> => {
      const { dataset, metric, date, member, from, to } = request;
      const aql = `explore { dimensions { period: ${date} | month()${
        member === null ? "" : `, member: ${member}`
      } } measures { actual: ${metric} } filters { ${date} >= @${from}, ${date} <= @${to} } sorts { period desc } }`;
      // The newest months come first. A value a cut answer leaves out reads as
      // one that did not go on, which holds a comparison back and never makes one.
      const { result } = await read(
        api.POST("/api/v1/query", {
          body: { dataset, aql, limit: 1000, page_size: 1000 },
        }),
      );
      const { fields, records } = result;
      const period = fields.indexOf("period");
      const who = fields.indexOf("member");
      const actual = fields.indexOf("actual");
      const latest = new Map<string, string>();
      for (const row of records) {
        if ((cellNumber(row[actual]) ?? 0) === 0) continue;
        const name = member === null ? "" : valueText(row[who]);
        const start = valueText(row[period]).slice(0, 10);
        if (start > (latest.get(name) ?? "")) latest.set(name, start);
      }
      return latest;
    },
  });
