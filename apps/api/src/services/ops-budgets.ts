import type { Pool, PoolClient } from "pg";
import type { Budget, Budgets } from "../ops/load-budgets.js";
import type {
  OpsAction,
  OpsCheck,
  OpsContext,
  OpsReport,
} from "./ops-contracts.js";

export type BudgetObservation = OpsCheck & {
  maximum: number | null;
  unit: "ms" | "bytes" | "micro_usd";
  evidence_count: number;
  window_start: string;
  window_end: string;
  /** It judges the last transform of the deployed version. */
  of_transform?: boolean;
};
export type OpsBudgets = {
  check(context: OpsContext): Promise<OpsReport>;
  /** Internal telemetry input. The caller must authenticate and authorize its route. */
  measure(now: Date): Promise<BudgetObservation[]>;
};
type Measurement = { value: string | null; count: string };
type Transform = {
  status: string;
  finished_at: Date | null;
  age: string;
  wall_ms: number | null;
  step_status: string | null;
};
const DAY = 86400000;
const UNITS = {
  transform_wall_ms: "ms",
  query_p95_ms: "ms",
  step_peak_rss_bytes: "bytes",
  embedding_month_micro_usd: "micro_usd",
} as const;
// A chain asked to load no source builds new marts from old rows, so its age
// counts from the last load that passed before it.
const TRANSFORM = `select run.status,run.finished_at,
  (extract(epoch from ($1::timestamptz-coalesce(loaded.at,run.finished_at,run.started_at)))*1000)::text as age,
  build.wall_ms,build.status as step_status
from run left join lateral (
  select wall_ms,status from run_step where run_id=run.id and kind='dbt_build'
    and started_at < $1::timestamptz order by started_at desc,id desc limit 1
) build on true left join lateral (
  select max(load.started_at+load.wall_ms*interval '1 millisecond') as at
  from run_step skipped join run_step load on load.id<skipped.id
  join run loading on loading.id=load.run_id and loading.trigger != 'bench'
  where skipped.run_id=run.id and skipped.name='load' and skipped.kind='ops'
    and skipped.status='skipped' and load.kind='dlt_pipeline' and load.status='passed'
) loaded on true
where run.git_sha=$2 and run.trigger != 'bench' and run.started_at < $1::timestamptz
  and (run.job in ('transform','chain') or build.status is not null)
  and (build.status is not null or run.status = 'running')
order by run.started_at desc,run.id desc limit 1`;
const RSS = `with recent as (
  select run.id from run where run.trigger != 'bench' and run.finished_at is not null
    and run.finished_at >= $1::timestamptz and run.finished_at < $2::timestamptz
    and run.status in ('passed','failed','skipped')
    and exists(select 1 from run_step where run_id=run.id and ($3='*' or name=$3))
  order by run.finished_at desc,run.started_at desc,run.id desc limit 10
)
select max(peak_rss_bytes)::text as value,count(peak_rss_bytes)::text as count
from run_step join recent on recent.id=run_step.run_id where ($3='*' or name=$3)`;
// Numeric interpolation preserves fractional milliseconds without float aggregates.
// The answer warm-up's reads (answer-warm-up.ts) are not readers' latency.
const QUERIES = `with samples as (
  select array_agg(duration_ms::numeric order by duration_ms) as durations,
    count(duration_ms) as count,(count(duration_ms)-1)*0.95::numeric as position
  from audit_event where action='query' and status='ok' and decision='allow' and dataset=$3
    and principal_id not like 'answer\\_warm\\_up\\_%'
    and at >= $1::timestamptz and at < $2::timestamptz and duration_ms is not null
)
select (durations[floor(position)::int+1]+(position-floor(position))*
  (durations[ceil(position)::int+1]-durations[floor(position)::int+1]))::text as value,
  count::text from samples`;
const EMBEDDINGS = `select coalesce(sum(cost_micro_usd::numeric),0)::text as value,count(*)::text as count
from embedding_usage where at >= $1::timestamptz
  and at < $2::timestamptz + interval '1 millisecond'`;

function observation(
  field: string,
  maximum: number,
  unit: BudgetObservation["unit"],
  measurement: Measurement,
  evidence: OpsCheck["evidence"],
  start: Date,
  end: Date,
): BudgetObservation {
  const number = measurement.value === null ? null : Number(measurement.value);
  const value =
    number === null || Math.abs(number) <= Number.MAX_SAFE_INTEGER
      ? number
      : measurement.value;
  const within =
    typeof value === "string"
      ? BigInt(value) <= BigInt(maximum)
      : value !== null && value <= maximum;
  return {
    code: "budget_limit",
    field,
    value,
    rule: `Must be <= ${String(maximum)} ${unit}.`,
    passed: evidence === "no_evidence" || (evidence === "measured" && within),
    suggestion:
      "Inspect the recorded work and change the budget in git if appropriate.",
    evidence,
    maximum,
    unit,
    evidence_count: Number(measurement.count),
    window_start: start.toISOString(),
    window_end: end.toISOString(),
  };
}

export function createOpsBudgets({
  pool,
  act,
  budgets,
  gitSha,
}: {
  pool: Pool;
  act: OpsAction;
  budgets: Budgets;
  gitSha: string;
}): OpsBudgets {
  const entries = budgets.entries.toSorted((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const measureLimit = async (
    db: PoolClient,
    budget: Budget,
    now: Date,
    transform: Transform | undefined,
    transformEvidence: OpsCheck["evidence"],
  ) => {
    const start = new Date(
      now.getTime() - DAY * (budget.measure === "step_peak_rss_bytes" ? 7 : 1),
    );
    let measurement: Measurement | undefined;
    let evidence: OpsCheck["evidence"] = "measured";
    switch (budget.measure) {
      case "transform_wall_ms":
        measurement = {
          value: transform?.wall_ms?.toString() ?? null,
          count:
            transform?.wall_ms === null || transform === undefined ? "0" : "1",
        };
        evidence = transformEvidence;
        break;
      case "step_peak_rss_bytes":
        [measurement] = (
          await db.query<Measurement>(RSS, [start, now, budget.selector])
        ).rows;
        evidence = measurement?.value === null ? "missing" : "measured";
        break;
      case "query_p95_ms":
        [measurement] = (
          await db.query<Measurement>(QUERIES, [start, now, budget.selector])
        ).rows;
        evidence = measurement?.value === null ? "no_evidence" : "measured";
        break;
      case "embedding_month_micro_usd":
        start.setTime(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        [measurement] = (
          await db.query<Measurement>(EMBEDDINGS, [start, now])
        ).rows;
        break;
    }
    if (!measurement) throw new Error("budget aggregate returned no row");
    return {
      ...observation(
        budget.name,
        budget.maximum,
        UNITS[budget.measure],
        measurement,
        evidence,
        start,
        now,
      ),
      of_transform: budget.measure === "transform_wall_ms",
    };
  };
  const measure = async (now: Date): Promise<BudgetObservation[]> => {
    const db = await pool.connect();
    let finished = false;
    try {
      await db.query("begin read only isolation level repeatable read");
      await db.query("set local statement_timeout = '5s'");
      const transform = (await db.query<Transform>(TRANSFORM, [now, gitSha]))
        .rows[0];
      const evidence: OpsCheck["evidence"] = !transform
        ? "missing"
        : transform.status === "failed" ||
            (transform.step_status !== null &&
              transform.step_status !== "passed")
          ? "failed"
          : transform.status !== "passed" || transform.finished_at === null
            ? "stale"
            : transform.wall_ms === null
              ? "missing"
              : Number(transform.age) > DAY
                ? "stale"
                : "measured";
      const observations: BudgetObservation[] = [];
      for (const budget of entries)
        observations.push(
          await measureLimit(db, budget, now, transform, evidence),
        );
      const freshness = observation(
        "transform_freshness",
        DAY,
        "ms",
        { value: transform?.age ?? null, count: transform ? "1" : "0" },
        evidence,
        new Date(now.getTime() - DAY),
        now,
      );
      freshness.code = "transform_freshness";
      freshness.of_transform = true;
      freshness.suggestion =
        "Run a chain that loads the sources, on the current Git SHA, within 24 hours.";
      observations.push(freshness);
      await db.query("commit");
      finished = true;
      return observations;
    } finally {
      try {
        if (!finished) await db.query("rollback");
      } finally {
        db.release(!finished);
      }
    }
  };
  return {
    measure,
    check: (context) =>
      act(context, "read", "budgets", async () => {
        const now = new Date();
        const observations = await measure(now);
        return {
          as_of: now.toISOString(),
          git_sha: gitSha,
          next_cursor: null,
          items:
            entries.length === 0
              ? [
                  {
                    kind: "budgets",
                    name: "configuration",
                    values: { message: "No limits configured." },
                  },
                ]
              : observations.slice(0, entries.length).map((entry) => ({
                  kind: "budget",
                  name: entry.field,
                  values: {
                    value: entry.value,
                    maximum: entry.maximum,
                    unit: entry.unit,
                    evidence: entry.evidence,
                    evidence_count: entry.evidence_count,
                    window_start: entry.window_start,
                    window_end: entry.window_end,
                  },
                })),
          checks: observations.map((entry) => ({
            code: entry.code,
            field: entry.field,
            value: entry.value,
            rule: entry.rule,
            passed: entry.passed,
            suggestion: entry.suggestion,
            evidence: entry.evidence,
          })),
        };
      }),
  };
}
