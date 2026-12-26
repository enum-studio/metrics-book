import type { Pool } from "pg";
import { databasePool } from "./deadlined-pool.js";
import type { ProjectAccess } from "../access/project-access.js";
import {
  createAuthFailureObserver,
  type ResponseObserver,
} from "../http/request-log.js";
import type { EventLoopDelay } from "../ops/event-loop-delay.js";
import { WAITS_FOR_ITS_CHAIN } from "./models-state.js";
import type { OpsBudgets } from "./ops-budgets.js";
import {
  warehouseIsMetered,
  type ResourceWarehouse,
} from "./warehouse-resource-metadata.js";
import type { OpsAction, OpsContext, OpsScalar } from "./ops-contracts.js";

export type OpsMetrics = {
  render(context: OpsContext): Promise<string>;
  observe: ResponseObserver;
};
type Sample = { value: string | null };
const QUEUE = `select coalesce(greatest(0,extract(epoch from ($1::timestamptz-min(requested_at)))),0)::text as value
  from job_request where taken_at is null and completed_at is null
    and not ${WAITS_FOR_ITS_CHAIN}`;
const STEP_KINDS = [
  "dlt_pipeline",
  "dlt_resource",
  "dbt_build",
  "dbt_model",
  "publish",
  "rollback",
  "prepare_serving",
  "lineage",
  "embed",
];
const EVENTS = ["deny", "key_created", "admin_action"] as const;

const QUERIES = `with samples as (
  select audit_event.dataset,array_agg(duration_ms::numeric order by duration_ms) as durations,
    count(duration_ms) as count
  from audit_event
  where action='query' and decision='allow' and status='ok' and duration_ms is not null
    and exists(select 1 from catalog_node where kind='dataset' and name=audit_event.dataset)
    and at >= $1::timestamptz-interval '24 hours' and at < $1::timestamptz
  group by audit_event.dataset
), positions as (
  select dataset,durations,quantile,(count-1)*quantile as position
  from samples cross join (values (0.5::numeric),(0.95::numeric)) quantiles(quantile)
)
select dataset,quantile::text,
  (durations[floor(position)::int+1]+(position-floor(position))*
   (durations[ceil(position)::int+1]-durations[floor(position)::int+1]))::text as value
from positions order by dataset,quantile`;
const AUDIT = `select
  count(distinct request_id) filter (where decision='deny')::text as deny,
  count(distinct request_id) filter (where decision='allow'
    and action in ('add_service_account_key','create_service_account_api_key'))::text as key_created,
  count(distinct request_id) filter (where decision='allow')::text as admin_action
from audit_event
where not (resource_kind='ops' and resource_id='metrics' and action='read')
  and ((decision='deny' and (status='forbidden' or reason='policy')) or
    (decision='allow' and status='ok' and resource_kind='admin' and action in
      ('add_service_account_key','create_service_account_api_key','revoke_service_account_key','revoke_service_account_api_key','revoke_connection')))`;
const EXPIRY = `with declarations as (
  select * from unnest($1::text[],$2::integer[]) as declared(account,days)
), credentials as (
  select declarations.account,least(expires_at,created_at+days*interval '1 day') as expires
  from service_account_api_key join declarations using(account) where revoked_at is null
  union all
  select declarations.account,created_at+days*interval '1 day'
  from service_account_key join declarations on client_id='sa:'||declarations.account where revoked_at is null
)
select account,extract(epoch from coalesce(min(expires) filter (where expires > $3::timestamptz),max(expires)))::text as value
from credentials group by account order by account`;

/** Scrapes cannot queue ahead of token revocation checks. */
export function createOpsMetricsPool(connectionString: string): Pool {
  return databasePool({
    connectionString,
    max: 2,
    statement_timeout: 5000,
    query_timeout: 6000,
    connectionTimeoutMillis: 2000,
  });
}

function numeric(value: OpsScalar): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value);
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) &&
    Number.isFinite(Number(text))
    ? text
    : null;
}
const quote = (value: string) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"')}"`;

export function createOpsMetrics({
  pool,
  act,
  budgets,
  access,
  eventLoop,
  warehouse,
  anfraDown,
  anfraOutOfMemory,
}: {
  pool: Pool;
  act: OpsAction;
  budgets: OpsBudgets;
  access: ProjectAccess;
  eventLoop: EventLoopDelay;
  warehouse?: ResourceWarehouse;
  /** How many anfra processes do not answer; nothing while unknown. */
  anfraDown?: () => number | undefined;
  /** Queries anfra had no memory for, since the api started. */
  anfraOutOfMemory?: () => { retried: number; refused: number };
}): OpsMetrics {
  const observer = createAuthFailureObserver();
  const accounts = [...access.serviceAccounts.values()].toSorted(
    (left, right) => left.name.localeCompare(right.name),
  );
  return {
    observe: observer.observe,
    render: (context) =>
      act(context, "read", "metrics", async () => {
        const now = new Date();
        const observations = await budgets.measure(now);
        const lines: string[] = [];
        const types = new Set<string>();
        const sample = (
          name: string,
          value: OpsScalar,
          labels: Record<string, string> = {},
        ) => {
          const text = numeric(value);
          if (text === null) return;
          if (!types.has(name)) {
            lines.push(
              `# TYPE metrics_book_${name} ${name.endsWith("_total") ? "counter" : "gauge"}`,
            );
            types.add(name);
          }
          const entries = Object.entries(labels);
          const suffix = entries.length
            ? `{${entries.map(([key, label]) => `${key}=${quote(label)}`).join(",")}}`
            : "";
          lines.push(`metrics_book_${name}${suffix} ${text}`);
        };
        for (const entry of observations) {
          const labels = { name: entry.field };
          sample("budget_value", entry.value, labels);
          sample("budget_limit", entry.maximum, labels);
          sample("budget_evidence", 1, { ...labels, state: entry.evidence });
          // Prometheus parses gauges as floats; the evaluator owns the exact integer decision.
          sample("budget_failed", entry.passed ? 0 : 1, labels);
        }
        const db = await pool.connect();
        let finished = false;
        try {
          await db.query("begin read only isolation level repeatable read");
          if (warehouse !== undefined && warehouseIsMetered(warehouse)) {
            const warnings = await db.query<{ scope: string; warned: boolean }>(
              `select v.scope, v.warned
                from warehouse_resource_policy p left join warehouse_resource_usage u
                  on u.warehouse=p.warehouse and u.day=($1::timestamptz at time zone 'UTC')::date
                cross join lateral (values
                  ('overall',coalesce(u.overall_warned,false)),
                  ('profiling',coalesce(u.profiling_warned,false))
                ) v(scope,warned)
                where p.warehouse=$2 and p.configured
                order by v.scope`,
              [now, warehouse],
            );
            for (const { scope, warned } of warnings.rows)
              sample("warehouse_resource_soft_limit", warned ? 1 : 0, {
                warehouse,
                scope,
              });
          }
          const queue = await db.query<Sample>(QUEUE, [now]);
          const oldest = queue.rows[0];
          if (!oldest) throw new Error("queue aggregate returned no row");
          sample("queue_oldest_seconds", oldest.value);
          const queries = await db.query<
            Sample & { dataset: string; quantile: string }
          >(QUERIES, [now]);
          for (const row of queries.rows)
            sample("query_duration_ms", row.value, {
              dataset: row.dataset,
              quantile: row.quantile,
            });
          const steps = await db.query<Sample & { kind: string }>(
            `select kind,max(peak_rss_bytes)::text as value
          from run_step join run on run.id=run_step.run_id
          where kind=any($2::text[]) and run.trigger != 'bench'
            and run.finished_at >= $1::timestamptz-interval '7 days' and run.finished_at < $1::timestamptz
          group by kind order by kind`,
            [now, STEP_KINDS],
          );
          for (const row of steps.rows)
            sample("step_peak_rss_bytes", row.value, { kind: row.kind });
          const spend = await db.query<Sample>(
            `select coalesce(sum(cost_micro_usd::numeric),0)::text as value
          from embedding_usage where at >= date_trunc('month',$1::timestamptz at time zone 'UTC') at time zone 'UTC'
            and at < $1::timestamptz + interval '1 millisecond'`,
            [now],
          );
          const monthly = spend.rows[0];
          if (!monthly) throw new Error("spend aggregate returned no row");
          sample("embedding_month_micro_usd", monthly.value);
          // What Ask AI calls cost this month; a call with no known cost
          // counts as the amount held for it.
          const asked = await db.query<Sample>(
            `select coalesce(sum(coalesce(cost_micro_usd,hold_micro_usd)::numeric),0)::text as value
          from ask_in_search_use where at >= date_trunc('month',$1::timestamptz at time zone 'UTC') at time zone 'UTC'
            and at < $1::timestamptz + interval '1 millisecond'`,
            [now],
          );
          const asks = asked.rows[0];
          if (!asks) throw new Error("ask spend aggregate returned no row");
          sample("ask_month_micro_usd", asks.value);
          const events = (
            await db.query<Record<(typeof EVENTS)[number], string>>({
              name: "ops_audit_totals",
              text: AUDIT,
            })
          ).rows[0];
          if (!events) throw new Error("audit aggregate returned no row");
          for (const event of EVENTS)
            sample("audit_events_total", events[event], { event });
          const expiry = await db.query<Sample & { account: string }>(EXPIRY, [
            accounts.map((entry) => entry.name),
            accounts.map((entry) => entry.max_key_age_days),
            now,
          ]);
          for (const row of expiry.rows)
            sample("credential_expiry_timestamp_seconds", row.value, {
              account: row.account,
            });
          await db.query("commit");
          finished = true;
        } finally {
          try {
            if (!finished) await db.query("rollback");
          } finally {
            db.release(!finished);
          }
        }
        for (const { route, count } of observer.snapshot())
          sample("auth_failures_total", count, { route });
        sample("anfra_processes_down", anfraDown?.() ?? null);
        for (const [outcome, count] of Object.entries(
          anfraOutOfMemory?.() ?? {},
        ))
          sample("anfra_out_of_memory_total", count, { outcome });
        const delay = eventLoop.last();
        if (delay !== undefined) {
          sample("event_loop_delay_ms", delay.p99Ms, { quantile: "0.99" });
          sample("event_loop_delay_ms", delay.maxMs, { quantile: "1" });
          sample(
            "event_loop_delay_window_end_timestamp_seconds",
            delay.endSeconds,
          );
        }
        return `${lines.join("\n")}\n`;
      }),
  };
}
