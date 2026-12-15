import type { Pool } from "pg";
import { z } from "zod";
import { USAGE_MATRIX_KINDS, type UsageKind } from "../http/guarded-fetch.js";
import type { Budgets } from "../ops/load-budgets.js";
import {
  MonitoringUnavailable,
  type MonitoringClient,
} from "../ops/monitoring-client.js";
import type { OpsAction, OpsContext, OpsQuery } from "./ops-contracts.js";
import { MONITORING_DOWN, type OpsHealth } from "./ops-health.js";
import { ServiceError, unavailable } from "./query.js";

export const usageInput = z.strictObject({
  range: z.enum(["24h", "7d", "31d"]).default("24h"),
});
const point = z.object({
  at: z.iso.datetime(),
  value: z.number().nonnegative().nullable(),
});
const series = z.object({ name: z.string(), points: z.array(point) });
export const usageSchema = z
  .object({
    data_up_to: z.iso.datetime().nullable(),
    range: usageInput.shape.range.unwrap(),
    step_seconds: z.number().int(),
    queries_step_seconds: z.number().int(),
    cpu: z.array(series),
    memory: z.array(series),
    memory_total_bytes: z.number().nonnegative(),
    disk: z.object({
      used: z.array(point),
      size_bytes: z.number().nonnegative(),
      full_on: z.iso.datetime().nullable(),
      days_left: z.number().nonnegative().nullable(),
      /**
       * What the latest disk report measured on the disk: the warehouse,
       * the app database and the images. Only items with a measured size;
       * the rest of `used` is everything else.
       */
      storage: z.array(
        z.object({
          scope: z.enum(["warehouse", "app_database", "images_logical"]),
          bytes: z.number().nonnegative(),
          observed_at: z.iso.datetime().nullable(),
        }),
      ),
    }),
    queries: z.array(point),
    p95_ms: z.array(point),
    budget_p95_ms: z.number().nullable(),
    chain_runs: z.array(
      z.object({ start: z.iso.datetime(), end: z.iso.datetime().nullable() }),
    ),
  })
  .meta({ id: "OpsUsage" });
const sample = z.tuple([
  z.number().positive(),
  z
    .string()
    .regex(/^\d+(?:\.\d*)?(?:[eE][+-]?\d+)?$/)
    .transform(Number)
    .pipe(z.number().nonnegative()),
]);
const answer = z.object({
  status: z.literal("success"),
  data: z.object({
    resultType: z.enum(["matrix", "vector"]),
    result: z
      .array(
        z.object({
          metric: z.object({
            service: z
              .string()
              .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/)
              .optional(),
          }),
          values: z.array(sample).max(745).optional(),
          value: sample.optional(),
        }),
      )
      .max(4096),
  }),
});
export type OpsUsage = ReturnType<typeof createOpsUsage>;

export function createOpsUsage(deps: {
  pool: Pool;
  act: OpsAction;
  monitoring: MonitoringClient;
  health: OpsHealth;
  budgets: Budgets;
}) {
  const matrixKinds: readonly UsageKind[] = USAGE_MATRIX_KINDS;
  return {
    get: (context: OpsContext, query: OpsQuery) =>
      deps.act(context, "read", "usage", async () => {
        const parsed = usageInput.safeParse(
          Object.fromEntries(
            [...query].map(([key, values]) => [
              key,
              values.length === 1 ? values[0] : values,
            ]),
          ),
        );
        if (!parsed.success)
          throw new ServiceError(
            400,
            "ops_invalid_input",
            "Use only range=24h, 7d or 31d.",
            undefined,
            {
              field: "query",
              value: "invalid",
              rule: "Only one range parameter is accepted.",
              suggestion: "Use ?range=24h.",
            },
          );
        const { range } = parsed.data;
        const observe = async (kind: UsageKind) => {
          let response: unknown;
          try {
            response = await deps.monitoring.readUsage(kind, range);
          } catch (error) {
            if (!(error instanceof MonitoringUnavailable)) throw error;
            // A stack that runs no monitoring is a state, not an outage: its own code, so a client can say so and stop retrying.
            throw error.evidence === "missing"
              ? new ServiceError(
                  503,
                  "ops.monitoring_not_configured",
                  "Server load comes from monitoring, which this stack does not run.",
                  undefined,
                  {
                    field: "monitoring",
                    value: "not_configured",
                    rule: "Server load is read from the stack's monitoring service.",
                    suggestion:
                      "Run the monitoring stack, or read usage by door from /api/v1/usage.",
                    cause: error,
                  },
                )
              : new ServiceError(
                  503,
                  "unavailable",
                  "Monitoring did not answer, so server load cannot be shown.",
                  undefined,
                  {
                    field: "monitoring",
                    value: "unavailable",
                    rule: "Server load is read from the stack's monitoring service.",
                    suggestion: MONITORING_DOWN,
                    cause: error,
                  },
                );
          }
          const { data } = answer.parse(response);
          const matrix = matrixKinds.includes(kind);
          if (data.resultType !== (matrix ? "matrix" : "vector"))
            throw unavailable();
          return data.result
            .map((item) => {
              const samples = matrix
                ? item.values
                : item.value
                  ? [item.value]
                  : undefined;
              if (
                !samples ||
                (matrix ? item.value !== undefined : item.values !== undefined)
              )
                throw unavailable();
              let previous = 0;
              const points = samples.map(([at, value]) => {
                if (at <= previous || at > Date.now() / 1000 + 60)
                  throw unavailable();
                previous = at;
                return { at: new Date(at * 1000).toISOString(), value };
              });
              if (
                (kind === "usage_cpu" || kind === "usage_memory") &&
                !item.metric.service
              )
                throw unavailable();
              return { name: item.metric.service ?? "vm", points };
            })
            .toSorted((left, right) => left.name.localeCompare(right.name));
        };
        const [cpu, memory, total, size, disk, report] = await Promise.all([
          observe("usage_cpu"),
          observe("usage_memory"),
          observe("usage_total"),
          observe("usage_size"),
          observe("usage_disk"),
          deps.health.latestDiskReport(),
        ]);
        const scalar = (items: typeof total) => {
          const value = items[0]?.points[0]?.value;
          if (items.length !== 1 || value === undefined) throw unavailable();
          return value;
        };
        const now = new Date();
        const start = new Date(
          now.getTime() - { "24h": 1, "7d": 7, "31d": 31 }[range] * 86400000,
        );
        const queriesStepSeconds = range === "31d" ? 86400 : 3600;
        const rows = (
          await deps.pool.query<{
            at: Date;
            queries: string;
            p95_ms: number | null;
          }>(
            `with buckets as (select generate_series(date_bin($3::integer*interval '1 second',$1::timestamptz,timestamptz '2000-01-01 00:00:00+00'),date_bin($3::integer*interval '1 second',$2::timestamptz,timestamptz '2000-01-01 00:00:00+00'),$3::integer*interval '1 second') as at)
        select buckets.at,count(audit_event.id)::text as queries,percentile_cont(0.95) within group(order by duration_ms) as p95_ms
        from buckets left join audit_event on audit_event.at >= buckets.at and audit_event.at < buckets.at+$3::integer*interval '1 second'
          and audit_event.at >= $1 and audit_event.at < $2 and action='query' and decision='allow' and status='ok'
        group by buckets.at order by buckets.at`,
            [start, now, queriesStepSeconds],
          )
        ).rows;
        const runs = (
          await deps.pool.query<{ start: Date; end: Date | null }>(
            "select started_at as start,finished_at as end from run where job='chain' and started_at < $2 and (finished_at is null or finished_at >= $1) order by started_at,id",
            [start, now],
          )
        ).rows;
        const successful = (
          await deps.pool.query<{ started_at: Date }>(
            "select started_at from run where job='chain' and trigger<>'bench' and status='passed' and finished_at <= $1 and exists(select 1 from run_step where run_id=run.id) and not exists(select 1 from run_step where run_id=run.id and status<>'passed') order by started_at desc,id desc limit 1",
            [now],
          )
        ).rows[0];
        const filesystem = report?.items.find(
          (item) =>
            item.values.storage_scope === "vm_filesystem" &&
            item.name === "/data",
        )?.values;
        const storage = (
          ["warehouse", "app_database", "images_logical"] as const
        ).flatMap((scope) => {
          const items = (report?.items ?? []).filter(
            (item) =>
              item.values.storage_scope === scope &&
              // Bytes past 2^53 arrive as a digit string.
              (typeof item.values.bytes === "number" ||
                /^\d+$/.test(String(item.values.bytes))),
          );
          const dates = items
            .map((item) => item.values.observed_at)
            .filter((at): at is string => typeof at === "string")
            .toSorted();
          if (items.length === 0) return [];
          return {
            scope,
            bytes: items.reduce(
              (sum, item) => sum + Number(item.values.bytes),
              0,
            ),
            observed_at: dates[0] ?? null,
          };
        });
        const budget = deps.budgets.entries.filter(
          (entry) => entry.measure === "query_p95_ms",
        );
        return usageSchema.parse({
          data_up_to: successful?.started_at.toISOString() ?? null,
          range,
          step_seconds: range === "31d" ? 10800 : 3600,
          queries_step_seconds: queriesStepSeconds,
          cpu,
          memory,
          memory_total_bytes: scalar(total),
          disk: {
            used: disk[0]?.points ?? [],
            size_bytes: scalar(size),
            days_left: filesystem?.days_until_full ?? null,
            full_on: filesystem?.full_on ?? null,
            storage,
          },
          queries: rows.map((row) => ({
            at: row.at.toISOString(),
            value: Number(row.queries),
          })),
          p95_ms: rows.map((row) => ({
            at: row.at.toISOString(),
            value: row.p95_ms,
          })),
          budget_p95_ms: budget.length
            ? Math.min(...budget.map((entry) => entry.maximum))
            : null,
          chain_runs: runs.map((row) => ({
            start: row.start.toISOString(),
            end: row.end?.toISOString() ?? null,
          })),
        });
      }),
  };
}
