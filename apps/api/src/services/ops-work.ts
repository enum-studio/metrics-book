import type { Pool, PoolClient } from "pg";
import type { CatalogRecordType } from "../access/page-catalog.js";
import type { Authorizer } from "../access/authorize.js";

import type { DatasetCatalog } from "./query.js";
import { recordDatasets, recordReadDecisions } from "./records.js";
import type {
  OpsAction,
  OpsContext,
  OpsItem,
  OpsQuery,
  OpsReport,
  OpsRunReport,
  OpsScalar,
} from "./ops-contracts.js";
import { SINCE_HOURS } from "./ops-input.js";
import { auditTarget } from "./ops-action.js";
import { notFound, ServiceError } from "./query.js";

export type OpsWork = {
  top(context: OpsContext, query: OpsQuery): Promise<OpsReport>;
  run(context: OpsContext, id: string): Promise<OpsRunReport>;
  diff(context: OpsContext, sha: string): Promise<OpsReport>;
};
type Row = { kind: string; name: string; values: Record<string, OpsScalar> };
const invalid = (field: string, value: string, rule: string) =>
  new ServiceError(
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
const scalar = (value: OpsScalar): OpsScalar => {
  if (typeof value !== "string" || !/^-?\d+(\.\d+)?$/.test(value)) return value;
  const number = Number(value);
  return Math.abs(number) <= Number.MAX_SAFE_INTEGER ? number : value;
};
function items(rows: Row[]): OpsItem[] {
  return rows.map((row) => ({
    kind: row.kind,
    name: row.name,
    values: Object.fromEntries(
      Object.entries(row.values).map(([key, value]) => [
        key,
        ["repo_path", "git_sha", "previous_git_sha", "scale"].includes(key)
          ? value
          : scalar(value),
      ]),
    ),
  }));
}
const TOP = `with latest_prune_run as (
  select s.run_id from run_step s join run r on r.id=s.run_id
  where s.kind='prune' and r.trigger <> 'bench' and s.started_at <= $1::timestamptz
  order by s.started_at desc, s.id desc limit 1
), latest_prune as (
  select distinct on (s.detail->>'id') s.id, s.detail
  from run_step s join run r on r.id=s.run_id
  where s.kind='prune' and r.trigger <> 'bench' and s.started_at <= $1::timestamptz
    and s.detail->>'id' is not null and s.run_id in (select run_id from latest_prune_run)
  order by s.detail->>'id', s.started_at desc, s.id desc
), steps as (
  select run_step.*,
    (kind = 'dbt_build' and exists (
      select 1 from run_step children where children.run_id=run_step.run_id and children.kind='dbt_model'))
    or (kind = 'dlt_pipeline' and exists (
      select 1 from run_step children where children.run_id=run_step.run_id and children.kind='dlt_resource'
        and starts_with(children.name, run_step.name || '.'))) as parent
  from run_step join run on run.id = run_step.run_id
  where run.trigger <> 'bench' and run_step.started_at <= $1::timestamptz
    and (run_step.started_at >= $1::timestamptz - $2::interval or run_step.id in (
      select id from latest_prune where jsonb_typeof(detail->'exclusions')='array'
        and jsonb_array_length(detail->'exclusions') > 0
    ))
    and kind in ('dlt_pipeline','dlt_resource','dbt_build','dbt_model','publish','rollback','prepare_serving','lineage','prune')
    and name not like 'source_proof:%'
), measurements as (
  select case when parent then 'parent_measurement' else kind end as kind, name,
    case when parent then null else wall_ms end::numeric as wall_ms, cpu_ms::numeric,
    peak_rss_bytes::numeric, null::numeric as cost_micro_usd,
    detail->>'original_file_path' as repo_path,
    case when kind='prune' then (
      select string_agg(distinct exclusion->>'reason', ', ' order by exclusion->>'reason')
      from jsonb_array_elements(case when jsonb_typeof(detail->'exclusions')='array'
        then detail->'exclusions' else '[]'::jsonb end) exclusion
      where exclusion->>'reason' ~ '^prune_[a-z_]+$'
    ) end as exclusions,
    case when kind='prune' then (
      select string_agg(distinct exclusion->>'object', ', ' order by exclusion->>'object')
      from jsonb_array_elements(case when jsonb_typeof(detail->'exclusions')='array'
        then detail->'exclusions' else '[]'::jsonb end) exclusion
      where exclusion->>'reason' ~ '^prune_[a-z_]+$' and jsonb_typeof(exclusion->'object')='string'
    ) end as objects
  from steps
  union all
  select 'query', coalesce(dataset,'(unknown)'), duration_ms, null, null, null, null, null, null
  from audit_event where action='query' and status='ok' and decision='allow'
    and at >= $1::timestamptz - $2::interval and at <= $1::timestamptz
  union all
  select 'embedding', provider || ':' || model, duration_ms, null, null, cost_micro_usd, null, null, null
  from embedding_usage where at >= $1::timestamptz - $2::interval and at <= $1::timestamptz
), totals as (
  select kind,name,repo_path,sum(wall_ms) as wall_ms,sum(cpu_ms) as cpu_ms,
    max(peak_rss_bytes) as peak_rss_bytes,sum(cost_micro_usd) as cost_micro_usd,count(*) as count,
    string_agg(distinct exclusions, ', ') as exclusions,
    string_agg(distinct objects, ', ') as objects
  from measurements group by 1,2,3
), ranked as (
  select *,row_number() over (partition by (kind='prune') order by
    case $3 when 'wall' then wall_ms when 'cpu' then cpu_ms when 'memory' then peak_rss_bytes end desc nulls last,
    kind,name,repo_path nulls last) as position from totals
)
select kind,name,exists(select 1 from measurements where kind='query') as query_evidence,
  (select count(*) from totals where kind='prune')::int as prune_total,jsonb_build_object('wall_ms',wall_ms::text,'cpu_ms',cpu_ms::text,
  'peak_rss_bytes',peak_rss_bytes::text,'cost_micro_usd',cost_micro_usd::text,'count',count::text,'repo_path',repo_path)
  || case when exclusions is null then '{}'::jsonb else jsonb_build_object('exclusions',exclusions) end
  || case when objects is null then '{}'::jsonb else jsonb_build_object('objects',objects) end as values
from ranked where position <= 100 order by case $3 when 'wall' then wall_ms when 'cpu' then cpu_ms when 'memory' then peak_rss_bytes end desc nulls last,
  kind,name,repo_path nulls last`;
const RUN = `select run_step.kind,run_step.name,jsonb_build_object(
  'wall_ms',run_step.wall_ms::text,'cpu_ms',run_step.cpu_ms::text,'peak_rss_bytes',run_step.peak_rss_bytes::text,
  'cost_micro_usd',null,'count',1,'repo_path',run_step.detail->>'original_file_path',
  'git_sha',run.git_sha,'scale',run.scale::text,'median_wall_ms',baseline.median::text,
  'sample_count',baseline.samples::text,'change_ms',(run_step.wall_ms-baseline.median)::text,
  'change_percent',case when baseline.median > 0 then ((run_step.wall_ms-baseline.median)*100/baseline.median)::text end) as values
from run_step join run on run.id=run_step.run_id
cross join lateral (
  select percentile_cont(0.5) within group (order by history.wall_ms) as median,count(*) as samples
  from run_step history join run history_run on history_run.id=history.run_id
  where history_run.id != run.id and history_run.job=run.job
    and history_run.scale is not distinct from run.scale
    and history_run.status='passed' and history.status='passed'
    and history_run.started_at >= run.started_at - interval '7 days' and history_run.started_at <= run.started_at
    and history.name=run_step.name and history.kind=run_step.kind
) baseline
where run.id=$1 and run_step.kind in ('dlt_resource','dbt_model','publish','prepare_serving','lineage') and run_step.name not like 'source_proof:%'
order by run_step.wall_ms desc,run_step.kind,run_step.name,run_step.id limit 30`;
// A chain asked to load no source records the load as a skipped step.
const SKIPPED_LOAD = `select 'load' as kind,name,jsonb_build_object('status',status) as values
from run_step where run_id=$1 and kind='ops' and name='load' and status='skipped' limit 1`;
const DEPLOYS = `with deployments as (
  select run.id,run.git_sha,coalesce(catalog_sync.finished_at,run.finished_at) as deployed_at
  from run left join catalog_sync on catalog_sync.run_id=run.id and catalog_sync.status='passed'
  where run.status='passed' and (catalog_sync.id is not null or (run.trigger='deploy' and run.job != 'noop'))
), target as (
  select * from deployments where git_sha=$1 and deployed_at is not null order by deployed_at desc,id desc limit 1
)
select target.id,target.git_sha,previous.id as previous_id,previous.git_sha as previous_git_sha
from target left join lateral (
  select * from deployments where git_sha != target.git_sha and deployed_at < target.deployed_at
  order by deployed_at desc,id desc limit 1
) previous on true`;
const DIFF = `with current_steps as (
  select run_step.*,run.job,run.scale from run_step join run on run.id=run_step.run_id
  where run.id=$1 and run_step.kind in ('dlt_resource','dbt_model') and run_step.name not like 'source_proof:%'
), previous_steps as (
  select run_step.*,run.job,run.scale from run_step join run on run.id=run_step.run_id
  where run.id=$2 and run_step.kind in ('dlt_resource','dbt_model') and run_step.name not like 'source_proof:%'
)
select current_steps.kind,current_steps.name,jsonb_build_object(
  'wall_ms',current_steps.wall_ms::text,'cpu_ms',current_steps.cpu_ms::text,'peak_rss_bytes',current_steps.peak_rss_bytes::text,
  'cost_micro_usd',null,'count',1,'repo_path',current_steps.detail->>'original_file_path',
  'git_sha',$3::text,'previous_git_sha',$4::text,'scale',current_steps.scale::text,
  'previous_wall_ms',previous_steps.wall_ms::text,'change_ms',(current_steps.wall_ms::bigint-previous_steps.wall_ms)::text,
  'change_percent',case when previous_steps.wall_ms > 0 then
    ((current_steps.wall_ms::numeric-previous_steps.wall_ms)*100/previous_steps.wall_ms)::text end) as values
from current_steps left join previous_steps on current_steps.kind=previous_steps.kind and current_steps.name=previous_steps.name
  and current_steps.job=previous_steps.job and current_steps.scale is not distinct from previous_steps.scale
order by (current_steps.wall_ms::bigint-previous_steps.wall_ms) desc nulls last,current_steps.kind,current_steps.name,current_steps.id limit 100`;

export function createOpsWork({
  pool,
  act,
  gitSha,
  authorizer,
  catalog,
}: {
  pool: Pool;
  act: OpsAction;
  gitSha: string;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
}): OpsWork {
  const read = <T extends OpsReport>(
    context: OpsContext,
    resourceId: string,
    validate: () => void,
    work: (
      db: PoolClient,
      recordDecision: Parameters<Parameters<OpsAction>[3]>[0],
    ) => Promise<T>,
    resolveResourceId?: () => Promise<string>,
  ) =>
    act(
      context,
      "read",
      resourceId,
      async (recordDecision) => {
        validate();
        const db = await pool.connect();
        let finished = false;
        try {
          await db.query("begin read only isolation level repeatable read");
          await db.query("set local statement_timeout = '5s'");
          const result = await work(db, recordDecision);
          await db.query("commit");
          finished = true;
          return result;
        } finally {
          try {
            if (!finished) await db.query("rollback");
          } finally {
            db.release(!finished);
          }
        }
      },
      undefined,
      resolveResourceId,
    );
  const report = (
    rows: Row[],
    sha = gitSha,
    asOf = new Date().toISOString(),
  ): OpsReport => ({
    as_of: asOf,
    git_sha: sha,
    items: items(rows),
    checks: [],
    next_cursor: null,
  });
  return {
    top: (context, query) => {
      const since = query.get("since")?.[0] ?? "24h";
      const sort = query.get("sort")?.[0] ?? "wall";
      return read(
        context,
        "top",
        () => {
          for (const [key, values] of query) {
            if (!["since", "sort"].includes(key))
              throw invalid("query", key, "Use since once and sort once.");
            if (values.length !== 1)
              throw invalid(key, "(invalid)", "Use since once and sort once.");
          }
          if (!SINCE_HOURS.test(since))
            throw invalid("since", since, "Use 1h through 720h.");
          if (!["wall", "cpu", "memory"].includes(sort))
            throw invalid("sort", sort, "Use wall, cpu or memory.");
        },
        async (db) => {
          const clock = (
            await db.query<{ as_of: Date }>("select now() as as_of")
          ).rows[0];
          if (!clock) throw new Error("database clock returned no row");
          const asOf = clock.as_of.toISOString();
          const rows = (
            await db.query<
              Row & { query_evidence: boolean; prune_total: number }
            >(TOP, [asOf, `${since.slice(0, -1)} hours`, sort])
          ).rows;
          const result = report(rows, gitSha, asOf);
          const queryEvidence =
            rows.length > 0 && rows[0]?.query_evidence === true;
          result.checks.push({
            code: "query_window",
            field: "queries",
            value: queryEvidence ? "recorded" : null,
            rule: "Query windows may be quiet.",
            passed: true,
            suggestion: "Use a wider window to find older queries.",
            evidence: queryEvidence ? "measured" : "no_evidence",
          });
          // The ranked query keeps 100 prune notices; say so when more exist.
          const dropped =
            (rows[0]?.prune_total ?? 0) -
            rows.filter((row) => row.kind === "prune").length;
          if (dropped > 0)
            result.checks.push({
              code: "prune_notices_dropped",
              field: "prune",
              value: dropped,
              rule: "Top lists at most 100 prune notices.",
              passed: false,
              suggestion:
                "Resolve the listed prune notices and read top again for the rest.",
              evidence: "measured",
            });
          return result;
        },
      );
    },
    run: (context, id) => {
      let selectedRun:
        { id: string; git_sha: string; started_at: Date } | undefined;
      return read(
        context,
        id === "last_passed" ? id : (auditTarget(id) ?? "run"),
        () => {
          if (
            id !== "last_passed" &&
            !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
          )
            throw invalid("id", id, "Use a canonical run UUID or last_passed.");
        },
        async (db, recordDecision) => {
          const selected =
            selectedRun ??
            (
              await db.query<{ id: string; git_sha: string; started_at: Date }>(
                "select id,git_sha,started_at from run where id=$1::uuid",
                [id],
              )
            ).rows[0];
          if (!selected) throw notFound("ops_not_found");
          const orphanSteps = await db.query<{
            status: string;
            detail: {
              types: Record<
                string,
                {
                  entity?: string;
                  count?: number;
                  keys?: string[];
                  not_checked?: string;
                  code?: string;
                }
              >;
              error?: { code: string };
            };
          }>(
            "select status,detail from run_step where run_id=$1 and kind='ops' and name='records_orphans' order by id desc limit 1",
            [selected.id],
          );
          const orphans: Row[] = [];
          for (const step of orphanSteps.rows) {
            const byType = new Map<string, string[]>();
            for (const [name, type] of Object.entries(step.detail.types))
              byType.set(
                name,
                await recordDatasets(db, { name, entity: type.entity }),
              );
            const names = Object.keys(step.detail.types);
            const declared = await db.query<
              Pick<CatalogRecordType, "name" | "entity" | "edit">
            >(
              "select name,entity,edit from record_type where name=any($1::text[]) and retired_at is null",
              [names],
            );
            const current = new Map(
              declared.rows.map((type) => [type.name, type]),
            );
            const decision = await recordReadDecisions(
              db,
              authorizer,
              catalog,
              context.principal,
              names.map((name) => {
                const type = current.get(name);
                return {
                  type: type
                    ? { ...type, entity: step.detail.types[name]?.entity }
                    : undefined,
                  datasets: byType.get(name) ?? [],
                };
              }),
            );
            for (const { resource, allowed } of decision.decisions) {
              if (
                resource.kind === "dataset" ||
                resource.kind === "record_type"
              )
                await recordDecision(resource.id, allowed, undefined, {
                  kind: resource.kind,
                  reason: "records_orphans",
                });
            }
            const allowed = new Set(
              names.filter((_, index) => decision.allowed[index]),
            );
            const unrestrictedDatasets = new Set(
              decision.decisions.flatMap(({ resource }) => {
                if (resource.kind !== "dataset") return [];
                const policy = decision.policies.get(resource.id);
                return policy?.matches === true && !policy.protected
                  ? [resource.id]
                  : [];
              }),
            );
            const types = Object.fromEntries(
              Object.entries(step.detail.types).flatMap(([name, result]) => {
                const datasets = byType.get(name) ?? [];
                // An orphan has no live warehouse row to prove its visibility.
                const unrestricted =
                  datasets.length > 0 &&
                  datasets.every((dataset) =>
                    unrestrictedDatasets.has(dataset),
                  );
                if (
                  !unrestricted &&
                  result.not_checked === undefined &&
                  result.code === undefined
                )
                  return [];
                return [
                  [
                    name,
                    {
                      ...(unrestricted && result.count !== undefined
                        ? { count: result.count }
                        : {}),
                      ...(result.not_checked !== undefined
                        ? { not_checked: result.not_checked }
                        : {}),
                      ...(result.code !== undefined
                        ? { code: result.code }
                        : {}),
                      ...(unrestricted && allowed.has(name) && result.keys
                        ? { keys: result.keys }
                        : {}),
                    },
                  ] as const,
                ];
              }),
            );
            orphans.push({
              kind: "records_orphans",
              name: "records_orphans",
              values: {
                status: step.status,
                detail: JSON.stringify({
                  types,
                  ...(step.detail.error
                    ? { error: { code: step.detail.error.code } }
                    : {}),
                }),
              },
            });
          }
          return {
            ...report(
              [
                ...(await db.query<Row>(SKIPPED_LOAD, [selected.id])).rows,
                ...(await db.query<Row>(RUN, [selected.id])).rows,
                ...orphans,
              ],
              selected.git_sha,
            ),
            started_at: selected.started_at.toISOString(),
          };
        },
        id === "last_passed"
          ? async () => {
              selectedRun = (
                await pool.query<{
                  id: string;
                  git_sha: string;
                  started_at: Date;
                }>(
                  "select id,git_sha,started_at from run where job='chain' and status='passed' and trigger<>'bench' order by finished_at desc nulls last,id desc limit 1",
                )
              ).rows[0];
              if (!selectedRun) throw notFound("ops_not_found");
              return selectedRun.id;
            }
          : undefined,
      );
    },
    diff: (context, sha) =>
      read(
        context,
        auditTarget(sha) ?? "diff",
        () => {
          if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha))
            throw invalid("sha", sha, "Use an exact full Git SHA.");
        },
        async (db) => {
          const deployment = (
            await db.query<{
              id: string;
              git_sha: string;
              previous_id: string | null;
              previous_git_sha: string | null;
            }>(DEPLOYS, [sha])
          ).rows[0];
          if (!deployment?.previous_id)
            throw new ServiceError(
              409,
              "ops_no_evidence",
              "No previous deployment is recorded.",
              undefined,
              {
                field: "sha",
                rule: "Two passed deployments with different SHAs are required.",
                suggestion: "Compare after another successful deployment.",
              },
            );
          return report(
            (
              await db.query<Row>(DIFF, [
                deployment.id,
                deployment.previous_id,
                sha,
                deployment.previous_git_sha,
              ])
            ).rows,
            sha,
          );
        },
      ),
  };
}
