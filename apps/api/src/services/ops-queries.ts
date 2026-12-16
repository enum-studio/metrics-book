import type { Pool } from "pg";
import type { AuditLog } from "../audit/audit-log.js";
import { clearerThan } from "./clear-evidence.js";
import { publishedRowPolicies } from "./row-scope.js";
import { SINCE_HOURS } from "./ops-input.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type {
  OpsAction,
  OpsContext,
  OpsItem,
  OpsQuery,
  OpsReport,
  OpsScalar,
} from "./ops-contracts.js";
import { type DatasetCatalog, ServiceError } from "./query.js";

export type OpsQueriesReport = OpsReport & {
  window: { count: number; p95_ms: number | null };
};
export type OpsQueries = {
  queries(context: OpsContext, query: OpsQuery): Promise<OpsQueriesReport>;
};
type Aggregate = {
  kind: string;
  name: string;
  count: string;
  failed_count: string;
  wall_ms: string | null;
  p50_ms: number | null;
  p95_ms: number | null;
};
type Candidate = {
  request_id: string;
  dataset: string;
  sql_hash: string;
  duration_ms: number | null;
  warm: boolean;
  warm_up_ms: number | null;
};
const GROUPS = `with samples as (
  select distinct on (request_id) request_id,dataset,metrics,principal_kind,via,status,duration_ms
  from audit_event
  where action='query' and decision='allow' and status is not null and status != 'decided'
    and (status='ok' or duration_ms is not null)
    and at >= $1::timestamptz-$2::interval and at <= $1::timestamptz
  order by request_id,at desc,id desc
), dimensions as (
  select 'window' as kind,'queries' as name,status,duration_ms from samples
  union all
  select 'dataset',coalesce(dataset,'(unknown)'),status,duration_ms from samples
  union all
  select 'metric',coalesce(dataset,'(unknown)') || '.' || metric,status,duration_ms
  from samples cross join lateral (select distinct unnest(metrics) as metric) expanded where metric is not null
  union all
  select 'caller',principal_kind || ':' || via,status,duration_ms from samples
), aggregates as (
  select kind,name,count(*) filter (where status='ok')::text as count,
    count(*) filter (where status != 'ok')::text as failed_count,
    sum(duration_ms::numeric) filter (where status='ok')::text as wall_ms,
    percentile_cont(0.5) within group (order by duration_ms) filter (where status='ok') as p50_ms,
    percentile_cont(0.95) within group (order by duration_ms) filter (where status='ok') as p95_ms
  from dimensions group by kind,name
)
select * from aggregates where kind='window' or not $3::boolean or p95_ms>800
order by (kind='window') desc,p95_ms desc nulls last,kind,name collate "C" limit 101`;
// The answer warm-up (answer-warm-up.ts) runs every page's SQL after a publish
// and waits behind readers, so its SQL fills only the places readers leave and
// never stands for a statement a reader ran too. A reader's run may be a kept
// answer, so a row also carries, and ranks by, the warm-up's slowest run.
const CANDIDATES = `with samples as (
  select distinct on (request_id) request_id,dataset,sql_hash,duration_ms,at,id,
    (principal_kind='service_account' and principal_id like 'answer\\_warm\\_up\\_%') as warm
  from audit_event where action='query' and decision='allow' and status='ok' and dataset is not null
    and at >= $1::timestamptz-$2::interval and at <= $1::timestamptz
  order by request_id,at desc,id desc
), hashes as (
  select dataset,sql_hash,warm,percentile_cont(0.95) within group (order by duration_ms) as p95_ms
  from samples where sql_hash is not null group by dataset,sql_hash,warm
), kept as (
  select dataset,sql_hash from hashes group by dataset,sql_hash having not $3::boolean or max(p95_ms)>800
), warmed as (
  select dataset,sql_hash,max(duration_ms) as warm_up_ms from samples where warm group by dataset,sql_hash
), representatives as (
  select distinct on (samples.dataset,samples.sql_hash) samples.* from samples join kept using (dataset,sql_hash)
  order by samples.dataset,samples.sql_hash,samples.warm,duration_ms desc nulls last,at desc,id desc
)
select request_id,dataset,sql_hash,duration_ms,warm,warm_up_ms from representatives left join warmed using (dataset,sql_hash)
order by warm,greatest(duration_ms,warm_up_ms) desc nulls last,request_id limit 10`;
const SQL = `select request_id,sql,git_sha from query_execution where request_id=any($1::uuid[])
  and at > clock_timestamp()-interval '30 days' and at <= clock_timestamp()`;

function invalid(field: string, value: string, rule: string): ServiceError {
  return new ServiceError(
    400,
    "ops_invalid_input",
    "Use a supported ops input.",
    undefined,
    {
      field,
      value: value.slice(0, 120),
      rule,
      suggestion: rule,
    },
  );
}
function integer(value: string | null): OpsScalar {
  if (value === null) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

export function createOpsQueries({
  pool,
  act,
  audit,
  authorizer,
  catalog,
  gitSha,
}: {
  pool: Pool;
  act: OpsAction;
  audit: AuditLog;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  gitSha: string;
}): OpsQueries {
  return {
    queries: (context, query) =>
      act(context, "read", "queries", async () => {
        for (const [key, values] of query) {
          if (!["since", "slow"].includes(key))
            throw invalid(key, key, "Use since and slow only.");
          if (values.length !== 1)
            throw invalid(key, "(invalid)", "Use each parameter once.");
        }
        const since = query.get("since")?.[0] ?? "24h";
        const slow = query.get("slow")?.[0] ?? "false";
        if (!SINCE_HOURS.test(since))
          throw invalid("since", since, "Use 1h through 720h.");
        if (!["true", "false"].includes(slow))
          throw invalid("slow", slow, "Use true or false.");
        const asOf = new Date().toISOString();
        const parameters = [
          asOf,
          `${since.slice(0, -1)} hours`,
          slow === "true",
        ];
        const db = await pool.connect();
        let finished = false;
        let groups: Aggregate[];
        let candidates: Candidate[];
        try {
          await db.query("begin read only isolation level repeatable read");
          await db.query("set local statement_timeout = '5s'");
          groups = (await db.query<Aggregate>(GROUPS, parameters)).rows;
          candidates = (await db.query<Candidate>(CANDIDATES, parameters)).rows;
          await db.query("commit");
          finished = true;
        } finally {
          try {
            if (!finished) await db.query("rollback");
          } finally {
            db.release(!finished);
          }
        }
        // A policy round trip must hold neither a transaction nor a connection.
        const resources: AccessResource[] = [];
        for (const dataset of new Set(
          candidates.map((candidate) => candidate.dataset),
        )) {
          const attributes = await catalog.attributes(dataset);
          if (attributes !== null)
            resources.push({ kind: "dataset", id: dataset, attr: attributes });
        }
        const decisions = await authorizer.authorize(
          context.principal,
          "query",
          resources,
        );
        const allowed = new Set(
          resources
            .filter((_, index) => decisions[index] === true)
            .map((resource) => resource.id),
        );
        const policies = await publishedRowPolicies(pool, catalog, [
          ...allowed,
        ]);
        const readable = candidates
          .filter(
            (candidate) =>
              allowed.has(candidate.dataset) &&
              policies.get(candidate.dataset)?.protected === false,
          )
          .map((candidate) => candidate.request_id);
        const clearer = await clearerThan(
          pool,
          authorizer,
          context.principal,
          readable,
        );
        const requestIds = readable.filter((id) => !clearer.has(id));
        const compiled =
          requestIds.length === 0
            ? []
            : (
                await pool.query<{
                  request_id: string;
                  sql: string;
                  git_sha: string;
                }>(SQL, [requestIds])
              ).rows;
        const sqlItems: OpsItem[] = [];
        for (const candidate of candidates) {
          const trace = compiled.find(
            (row) => row.request_id === candidate.request_id,
          );
          if (trace !== undefined)
            await audit.record({
              ...context,
              action: "read_query_sql",
              dataset: candidate.dataset,
              resource: { kind: "query_execution", id: candidate.request_id },
              decision: "allow",
              status: "ok",
            });
          // A hash of compiled literals also permits offline guesses of their values.
          sqlItems.push({
            kind: "sql",
            name:
              trace === undefined ? candidate.request_id : candidate.sql_hash,
            values: {
              dataset: candidate.dataset,
              duration_ms: candidate.duration_ms,
              warm_up_ms: candidate.warm_up_ms,
              warm_up_only: candidate.warm,
              query_request_id: candidate.request_id,
              sql_hash: trace === undefined ? null : candidate.sql_hash,
              compiled_sql: trace?.sql ?? null,
              sql_redacted: trace === undefined,
              git_sha: trace?.git_sha ?? null,
            },
          });
        }
        const window = groups.find((row) => row.kind === "window");
        const measured = window !== undefined;
        const items: OpsItem[] = groups
          .filter((row) => row.kind !== "window")
          .slice(0, 100 - sqlItems.length)
          .map((row) => ({
            kind: row.kind,
            name: row.name,
            values: {
              count: integer(row.count),
              failed_count: integer(row.failed_count),
              wall_ms: integer(row.wall_ms),
              p50_ms: row.p50_ms,
              p95_ms: row.p95_ms,
            },
          }));
        items.push(...sqlItems);
        return {
          window: {
            count: Number(window?.count ?? "0"),
            p95_ms: window?.p95_ms ?? null,
          },
          as_of: asOf,
          git_sha: gitSha,
          items,
          next_cursor: null,
          checks: [
            {
              code: "query_window",
              field: "queries",
              value: integer(window?.count ?? null),
              rule: "Query windows may be quiet. Metric counts overlap and are not query totals.",
              passed: true,
              suggestion: "Use a wider window to find older queries.",
              evidence: measured ? "measured" : "no_evidence",
            },
          ],
        };
      }),
  };
}
