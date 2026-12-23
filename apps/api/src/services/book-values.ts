import { rangeFilter, type Range } from "@metrics-book/charts/page-filters";
import type { Logger } from "../log.js";
import type { Principal } from "../access/principal.js";
import type { ExplainRanges } from "./metric-explain.js";
import { numeric } from "./metric-values-data.js";
import type { QueryService } from "./query.js";
import { metricsTogether } from "./shared-lists.js";
import { unstoredQuery } from "./query-unstored.js";
import { ServiceError } from "./service-error.js";

/** A metric's value over the guide period, its comparison and the change between them. */
export type MetricValue = {
  value: string | null;
  comparison: string | null;
  /** The change as a fraction of the comparison; null without both or when it is 0. */
  change: number | null;
};
export const NO_VALUE: MetricValue = {
  value: null,
  comparison: null,
  change: null,
};
/** Past this many dataset reads an answer reads no more values and says so. */
export const MAX_VALUE_DATASETS = 20;
/** Reads in flight for a signed-in caller; an anonymous one reads one at a time. */
const CONCURRENT_READS = 4;
const METRIC_NAME = /^[a-z_][a-z0-9_]*$/u;

const keyOf = (ref: { dataset: string; metric: string }) =>
  `${ref.dataset}.${ref.metric}`;

export function changeOf(
  value: string | null,
  comparison: string | null,
): number | null {
  if (value === null || comparison === null || Number(comparison) === 0)
    return null;
  return (Number(value) - Number(comparison)) / Math.abs(Number(comparison));
}

/**
 * Reads the named metrics' values for the guide period: one query service
 * read per dataset and date per range, every metric of it a measure, so
 * Cerbos decides each read and audit_event records it. A read that is
 * refused or fails gives its metrics null values; a measure masked for the
 * caller reads null; a group refused for a masked measure is read again
 * without it. Metrics that count the same thing by different joins are groups
 * of their own (shared-lists.ts). Past MAX_VALUE_DATASETS groups the rest read
 * nothing.
 */
export async function readBookValues(
  queries: Pick<
    QueryService,
    "queryDataset" | "queryPageDataset" | "measureGroups"
  >,
  principal: Principal,
  refs: readonly { dataset: string; metric: string }[],
  dates: Readonly<Record<string, string | null>>,
  ranges: ExplainRanges,
  requestId: string | undefined,
  logger?: Logger,
  /** The response's own signal: a reader who went away stops the reads. */
  responseSignal?: AbortSignal,
): Promise<{ values: Map<string, MetricValue>; truncated: boolean }> {
  const groups = new Map<
    string,
    { dataset: string; date: string; metrics: string[] }
  >();
  for (const ref of refs) {
    const date = dates[keyOf(ref)] ?? null;
    if (date === null || !METRIC_NAME.test(ref.metric)) continue;
    const key = `${ref.dataset}\u0000${date}`;
    const group = groups.get(key) ?? {
      dataset: ref.dataset,
      date,
      metrics: [],
    };
    if (!group.metrics.includes(ref.metric)) group.metrics.push(ref.metric);
    groups.set(key, group);
  }
  const all = (
    await Promise.all(
      [...groups.values()].map(async (group, at) =>
        // A group past the cap reads nothing, so it needs no lookup.
        at < MAX_VALUE_DATASETS
          ? (
              await metricsTogether(
                queries.measureGroups?.bind(queries),
                group.dataset,
                group.metrics,
                [group.date],
                responseSignal,
              )
            ).map((metrics) => ({ ...group, metrics }))
          : [group],
      ),
    )
  ).flat();
  const read = all.slice(0, MAX_VALUE_DATASETS);
  // The demo allowance and the person's query allowance refuse once they
  // run out: stop asking, answer nulls, and write no more refusals.
  let refused = false;
  const periods = ranges.comparison === null ? 1 : 2;
  // Retries after a masking refusal share the cap on reads: an answer never
  // reads more than MAX_VALUE_DATASETS groups by its periods.
  let retries = (MAX_VALUE_DATASETS - read.length) * periods;
  const takeRetry = () => {
    if (retries <= 0 || refused) return false;
    retries -= 1;
    return true;
  };
  const fail = (error: unknown) => {
    const code = error instanceof ServiceError ? error.code : "unexpected";
    if (code.startsWith("demo_") || code.startsWith("rate_limit"))
      refused = true;
    // The code and request only, never a value.
    logger?.warn("A book value read failed", { code, requestId });
  };
  /** One query service read of these metrics; throws what the service refuses. */
  async function readMetrics(
    group: (typeof read)[number],
    metrics: readonly string[],
    range: Range,
  ): Promise<(string | null)[]> {
    const measures = metrics
      .map((metric, index) => `m${String(index)}: ${metric}`)
      .join(", ");
    // The query service adds a page export's pinned periods itself.
    const answer = await unstoredQuery(queries)(
      principal,
      {
        dataset: group.dataset,
        aql: `explore { measures { ${measures} } filters { ${rangeFilter(group.date, range)} } }`,
        limit: 2,
        page_size: 2,
      },
      {
        ...(requestId !== undefined && { requestId }),
        ...(responseSignal !== undefined && { responseSignal }),
      },
    );
    const masked = new Set(
      (answer.masked_fields ?? []).map((entry) => entry.field),
    );
    const record = answer.result.records[0];
    return metrics.map((_, index) => {
      const field = `m${String(index)}`;
      if (masked.has(field) || record === undefined) return null;
      try {
        return numeric(record[answer.result.fields.indexOf(field)]);
      } catch {
        return null;
      }
    });
  }
  const isMasking = (error: unknown): error is ServiceError =>
    error instanceof ServiceError &&
    (error.code === "masked_field_denied" || error.code === "masked_field_use");
  /**
   * A metric masked for the caller refused the whole group: read the rest
   * without the field the refusal names, or one metric at a time when it
   * names none. The denied metric stays null.
   */
  async function recover(
    group: (typeof read)[number],
    range: Range,
    error: ServiceError,
  ): Promise<(string | null)[]> {
    const out = group.metrics.map(() => null as string | null);
    if (group.metrics.length < 2) return out;
    const single = async (index: number) => {
      if (!takeRetry()) return;
      try {
        const got = await readMetrics(
          group,
          [group.metrics[index] ?? ""],
          range,
        );
        out[index] = got[0] ?? null;
      } catch (alone) {
        if (!isMasking(alone)) fail(alone);
      }
    };
    const named = /^m(\d+)$/u.exec(error.field ?? "")?.[1];
    const denied = named === undefined ? -1 : Number(named);
    const indexes = group.metrics.map((_, index) => index);
    if (denied < 0 || denied >= group.metrics.length) {
      for (const index of indexes) await single(index);
      return out;
    }
    const rest = indexes.filter((index) => index !== denied);
    if (!takeRetry()) return out;
    try {
      const got = await readMetrics(
        group,
        rest.map((index) => group.metrics[index] ?? ""),
        range,
      );
      rest.forEach((index, at) => (out[index] = got[at] ?? null));
    } catch (again) {
      if (!isMasking(again)) fail(again);
      // Another metric is masked too: read what is left one at a time.
      else for (const index of rest) await single(index);
    }
    return out;
  }
  async function measure(
    group: (typeof read)[number],
    range: Range,
  ): Promise<(string | null)[]> {
    if (refused) return group.metrics.map(() => null);
    try {
      return await readMetrics(group, group.metrics, range);
    } catch (error) {
      if (isMasking(error)) return recover(group, range, error);
      fail(error);
      return group.metrics.map(() => null);
    }
  }
  type Task = {
    group: (typeof read)[number];
    range: Range;
    into: (string | null)[][];
  };
  const reads = read.map((group) => ({
    group,
    value: [] as (string | null)[][],
    comparison: [] as (string | null)[][],
  }));
  const tasks: Task[] = reads.flatMap((entry) => [
    { group: entry.group, range: ranges.current, into: entry.value },
    ...(ranges.comparison === null
      ? []
      : [
          {
            group: entry.group,
            range: ranges.comparison,
            into: entry.comparison,
          },
        ]),
  ]);
  let next = 0;
  const worker = async () => {
    for (let task = tasks[next++]; task; task = tasks[next++])
      task.into.push(await measure(task.group, task.range));
  };
  // One anonymous query runs per request (enterAnonymousQuery).
  const width = principal.kind === "anonymous" ? 1 : CONCURRENT_READS;
  await Promise.all(Array.from({ length: width }, worker));
  const values = new Map<string, MetricValue>();
  for (const entry of reads)
    entry.group.metrics.forEach((metric, index) => {
      const value = entry.value[0]?.[index] ?? null;
      const comparison = entry.comparison[0]?.[index] ?? null;
      values.set(keyOf({ dataset: entry.group.dataset, metric }), {
        value,
        comparison,
        change: changeOf(value, comparison),
      });
    });
  return { values, truncated: all.length > read.length };
}
