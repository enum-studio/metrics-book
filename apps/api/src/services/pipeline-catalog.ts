import { z } from "zod";
import type { Queryable } from "./freshness.js";
import { loadSyncCatalog } from "./sync-project.js";

const sourceNode = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string().nullable(),
  description: z.string().nullable(),
});
const loadRecord = z.object({
  run_id: z.uuid(),
  started_at: z.string(),
  status: z.string(),
  resource: z.string(),
  rows: z.number().nonnegative().nullable(),
});
const pipelineRun = z.object({
  run_id: z.uuid(),
  started_at: z.string(),
  status: z.string(),
  duration_ms: z.number().nonnegative().nullable(),
  loaded_rows: z.number().nullable(),
  resource_count: z.number(),
  steps: z.array(loadRecord),
});
const resourceLoad = z.object({
  resource: z.string(),
  status: z.string(),
  rows: z.number().nullable(),
  finished_at: z.string(),
  last_received_at: z.string().nullable(),
});
const deliveryRecord = z.object({
  request_id: z.uuid(),
  source_run_id: z.string().nullable(),
  started_at: z.string(),
  status: z.string(),
  rows: z.number().nonnegative().nullable(),
  mode: z.string().nullable(),
});
const executionSummary = z.object({
  latest_status: z.string().nullable(),
  last_success_at: z.string().nullable(),
});
const resourceNode = sourceNode.extend({
  tables: z.array(sourceNode),
  write_disposition: z.string().nullable().optional(),
});
const refreshSchedule = z.object({
  job: z.enum(["load", "chain", "transform", "publish"]),
  cron: z.string(),
  timezone: z.literal("UTC"),
  upcoming: z.array(z.string()),
  daily_minutes: z.array(z.number().int().min(0).max(1439)).optional(),
  active_dates: z.array(z.string()).optional(),
  example: z.boolean(),
  /** The cadence in plain words, such as "Every day at 02:00 UTC". */
  summary: z.string().optional(),
  /** The stages a run of this job goes through. */
  stages: z.array(z.enum(["load", "transform", "publish"])).optional(),
  /** Whether the job loads this pipeline. */
  loads_pipelines: z.boolean().optional(),
});
const stageName = z.enum(["load", "transform", "publish"]);
const periodRun = z.object({
  run_id: z.uuid(),
  job: z.string(),
  /** Why the run happened: on its schedule, by hand, on a deploy. */
  trigger: z.string(),
  /** This pipeline's load outcome, or the run's own when it never got to it. */
  status: z.string(),
  /** The whole run's outcome: `failed` too when its runner was stopped. An anonymous caller gets `status`. */
  run_status: z.string(),
  /**
   * How far a failed run got, when its load of this pipeline did not fail:
   * `transform` ended before its models were built, which may be while it still
   * loaded another pipeline, `publish` before they were
   * published, `finish` after that. Null for an anonymous caller.
   */
  broke_at: z.enum(["transform", "publish", "finish"]).nullable(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  duration_ms: z.number().nonnegative().nullable(),
  rows_loaded: z.number().nonnegative(),
  /** False for a run that loaded no source (a chain started with skip_load) or never got to this one. */
  loaded: z.boolean(),
  /** True when only a selection of models was built. */
  partial: z.boolean(),
  stages: z.array(
    z.object({
      stage: stageName,
      status: z.string(),
      started_at: z.string(),
      duration_ms: z.number().nonnegative(),
    }),
  ),
});
const dayCounts = z.object({
  date: z.string(),
  start: z.string(),
  end: z.string(),
  runs: z.number(),
  passed: z.number(),
  failed: z.number(),
  skipped: z.number(),
  planned: z.number(),
  missed: z.number(),
  rows_loaded: z.number(),
});
const sourceActivity = z.object({
  /** Every run of one day, newest first; empty for a period of several days, which reads `days`. */
  runs: z.array(periodRun),
  runs_truncated: z.boolean(),
  days: z.array(dayCounts),
  /** Planned loads from this pipeline's first run on, listed for a period of up to two days. */
  planned: z.array(
    z.object({
      at: z.string(),
      job: z.string(),
      /** No scheduled run reached this pipeline for it, and its grace has passed. */
      missed: z.boolean(),
      /** A scheduled run reached this pipeline for it. */
      ran: z.boolean(),
    }),
  ),
  /** Runs that reached this pipeline, whatever came of it; the counts below cover these. */
  run_count: z.number(),
  /** Runs that reached no pipeline (skip_load, skipped in the queue, failed before loading); not counted. */
  without_load: z.number(),
  passed: z.number(),
  failed: z.number(),
  skipped: z.number(),
  rows_loaded: z.number(),
});
const freshness = z.object({
  /**
   * `failed` when the pipeline's latest load failed, or the newest `load` run
   * ended before it had loaded this one, whatever the schedule says;
   * `loading` when it is behind, or never loaded, and a run is loading it now;
   * `never` also when its loads pass and no row has ever come, such as one that
   * waits for its login; `copy` for a declared one-time copy; `quiet` when its
   * newest load read nothing at all and no rows came for 36 hours. A load that
   * asked and got none is not quiet.
   */
  state: z.enum([
    "fresh",
    "late",
    "loading",
    "never",
    "unscheduled",
    "failed",
    "copy",
    "quiet",
  ]),
  last_success_at: z.string().nullable(),
  age_seconds: z.number().nullable(),
  expected_after: z.string().nullable(),
  grace_seconds: z.number().nullable(),
  failed_run_id: z.uuid().nullable(),
  failed_at: z.string().nullable(),
  loading_since: z.string().nullable(),
  /** When rows last came; only while the state is `quiet`. */
  no_new_rows_since: z.string().optional(),
});
/** The models after the loads, now, whatever period was asked for. */
const modelsState = z.object({
  /**
   * `failed`: the newest run did not build or publish its models. `waiting`:
   * reports show an earlier build, since a rollback ran, models were rebuilt and
   * not published, or only some were rebuilt after a failed run.
   */
  state: z.enum(["current", "failed", "waiting"]),
  /** As for a run: `transform` also when it ended while it still loaded. */
  broke_at: z.enum(["transform", "publish"]).nullable(),
  run_id: z.uuid().nullable(),
  started_at: z.string().nullable(),
});
const period = z.object({
  since: z.string(),
  until: z.string(),
  tz: z.string(),
  generated_at: z.string(),
  /** Null when the counts cover every run. Else the period holds more runs than one read takes, and the counts cover those after this instant. */
  counts_since: z.string().nullable(),
  days: z.array(
    z.object({ date: z.string(), start: z.string(), end: z.string() }),
  ),
});
const source = sourceNode.extend({
  refresh_schedules: z.array(refreshSchedule).optional(),
  activity: sourceActivity.optional(),
  freshness: freshness.optional(),
  resources: z.array(resourceNode),
  owner: z.string().nullable().optional(),
  schedule: z.string().nullable().optional(),
  history: z.array(loadRecord).optional(),
  recent_runs: z.array(pipelineRun).optional(),
  resource_loads: z.array(resourceLoad).optional(),
  history_visible: z.boolean().optional(),
  execution: executionSummary.optional(),
  /** Set for a source the project declares a one-time copy, with the day it was copied where that is declared. */
  one_time_copy: z.object({ copied_on: z.string().nullable() }).optional(),
});
export const sourceCatalog = z.object({
  sources: z.array(source),
  truncated: z.boolean(),
  /** Whether this caller may start a run; false for everyone where the project's limit is 0. Left out for an anonymous caller. */
  can_start_run: z.boolean().optional(),
  period: period.optional(),
  /** Null before the first run; left out for an anonymous caller and one who reads no pipeline's history. */
  models: modelsState.nullable().optional(),
});

type SourceNode = z.infer<typeof sourceNode> &
  Pick<z.infer<typeof source>, "one_time_copy">;
export type SourceCatalog = z.infer<typeof sourceCatalog>;
export type SourceRow = {
  source: SourceNode;
  resource: SourceNode | null;
  raw_table: SourceNode | null;
};
export const SOURCE_LIMIT = 5000;

/** One source as JSON, from a catalog_node called `source`. */
const SOURCE_JSON = `jsonb_build_object('id', source.id, 'name', source.name, 'label', source.label,
                             'description', source.description, 'schedule', source.attrs->>'schedule', 'owner', source.attrs->>'owner')
           || case when source.attrs ? 'refresh_schedules' then jsonb_build_object('refresh_schedules',source.attrs->'refresh_schedules') else '{}'::jsonb end
           || case when source.attrs @> '{"frozen": true}'::jsonb then jsonb_build_object('one_time_copy', jsonb_build_object('copied_on', source.attrs->'copied_on')) else '{}'::jsonb end`;

/**
 * A source the project declares and no row of which was ever loaded. It feeds no
 * dataset yet, so no dataset's access rule can say who may see it: only the sources
 * read uses this, for a signed-in person who may read load history. A source
 * that did load and feeds nothing is not one of these, and stays unlisted.
 */
const NEVER_LOADED = (node: string) =>
  `(${node}.kind = 'source' and ${node}.datasets = '{}' and ${node}.attrs @> '{"loaded": false}'::jsonb)`;

export const NEVER_LOADED_STATEMENT = `select ${SOURCE_JSON} as source, null as resource, null as raw_table
      from catalog_node source
     where ${NEVER_LOADED("source")} and source.id not like 'template:%'
       and not (source.attrs @> '{"hidden": true}'::jsonb)
     order by source.name collate "C", source.id
     limit $1`;

/** The sources whose load history a reader of it may see: those whose datasets, $2, carry no row rule, and those that hold no row yet. */
export const HISTORY_SOURCES = `n.id=any($1::text[])
      and ((cardinality(n.datasets)>0 and n.datasets <@ $2::text[]) or ${NEVER_LOADED("n")})
      and not (n.attrs @> '{"hidden":true}'::jsonb)`;

/** Whether source `n` is an app, whose feeds the feeds job loads and no other. */
export const APP_SOURCE = `n.attrs @> '{"feeds":true}'::jsonb`;

export const SOURCES_STATEMENT = `with recursive visible as materialized (
      select id, kind, name, label, description, attrs from catalog_node
       where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind in ('source', 'resource', 'raw_table') and id not like 'template:%'
       and not (attrs @> '{"hidden": true}'::jsonb)
    ), tables(resource_id, table_id) as (
      select edge.parent_id, edge.child_id
        from catalog_edge edge
        join visible resource on resource.id = edge.parent_id and resource.kind = 'resource'
        join visible raw on raw.id = edge.child_id and raw.kind = 'raw_table'
       where edge.level = 'table' and edge.edge_type = 'loads'
      union
      select tables.resource_id, edge.child_id
        from tables
        join catalog_edge edge on edge.parent_id = tables.table_id
        join visible raw on raw.id = edge.child_id and raw.kind = 'raw_table'
       where edge.level = 'table' and edge.edge_type = 'child_table'
    )
    select ${SOURCE_JSON} as source,
           case when resource.id is not null then
             jsonb_build_object('id', resource.id, 'name', resource.name, 'label', resource.label,
                                'description', resource.description, 'write_disposition', resource.attrs->>'write_disposition') end as resource,
           case when raw.id is not null then
             jsonb_build_object('id', raw.id, 'name', raw.name, 'label', raw.label,
                                'description', raw.description) end as raw_table
      from visible source
      left join (
        catalog_edge edge join visible resource on resource.id = edge.child_id and resource.kind = 'resource'
      ) on edge.parent_id = source.id and edge.level = 'table' and edge.edge_type = 'contains'
      left join tables on tables.resource_id = resource.id
      left join visible raw on raw.id = tables.table_id
     where source.kind = 'source'
     order by source.name collate "C", source.id, resource.name collate "C", resource.id, raw.name collate "C", raw.id
     limit $3`;

/** A description as one reader's short text: shortTextFor in metric-text.ts. */
type ShortText = (text: string | null, id: string) => string;
function displayNode(node: SourceNode, text: ShortText): SourceNode {
  return {
    ...node,
    description: text(node.description, node.id) || null,
  };
}

export function groupSources(
  rows: SourceRow[],
  text: ShortText,
): SourceCatalog {
  const sources = new Map<string, z.infer<typeof source>>();
  const resources = new Map<string, z.infer<typeof resourceNode>>();
  for (const row of rows.slice(0, SOURCE_LIMIT)) {
    let entry = sources.get(row.source.id);
    if (!entry) {
      entry = { ...displayNode(row.source, text), resources: [] };
      sources.set(row.source.id, entry);
    }
    if (!row.resource) continue;
    let resource = resources.get(row.resource.id);
    if (!resource) {
      resource = { ...displayNode(row.resource, text), tables: [] };
      resources.set(row.resource.id, resource);
      entry.resources.push(resource);
    }
    if (row.raw_table) resource.tables.push(displayNode(row.raw_table, text));
  }
  // By the name a reader sees, which a project may give apart from the folder's.
  const shown = (entry: SourceNode) => entry.label ?? entry.name;
  return {
    sources: [...sources.values()].sort((left, right) =>
      shown(left).localeCompare(shown(right), "en"),
    ),
    truncated: rows.length > SOURCE_LIMIT,
  };
}

const syncSummary = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  model: z.string().regex(/^model\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
  trigger: z.enum(["after_publish", "manual"]),
  owner: z.string().max(256).nullable().optional(),
  destination: z.string().max(63).nullable().optional(),
  purpose: z.string().max(240).nullable().optional(),
  /** The sync's labels (labels.yml): they organize, never decide access. */
  labels: z.array(z.string()).optional(),
  primary_key: z.array(z.string()).optional(),
  mappings: z
    .array(z.object({ source: z.string(), target: z.string() }))
    .optional(),
  datasets: z
    .array(z.string().regex(/^(?!\.+$)[\w.-]{1,128}$/))
    .min(1)
    .max(100),
});
export const syncExamples = z.array(syncSummary.strict()).max(100);
export type SyncExamples = z.infer<typeof syncExamples>;

export const reverseEtlCatalog = z.object({
  syncs: z.array(
    syncSummary.extend({
      example: z.boolean(),
      history: z.array(deliveryRecord).optional(),
      execution: executionSummary.optional(),
    }),
  ),
});
export type ReverseEtlCatalog = z.infer<typeof reverseEtlCatalog>;

// Sample requests belong to the baked demo catalog and never enter the queue.
type SampleDelivery = readonly [
  number,
  string,
  "passed" | "failed",
  number,
  "run" | "resume",
];
const DEMO_DELIVERIES = new Map<string, readonly SampleDelivery[]>([
  [
    "customer_marketing_preferences",
    [
      [1, "2026-11-26T07:34:00.000Z", "passed", 128, "run"],
      [2, "2026-11-25T07:38:00.000Z", "passed", 214, "resume"],
      [3, "2026-11-25T07:35:00.000Z", "failed", 0, "run"],
      [4, "2026-11-24T07:33:00.000Z", "passed", 176, "run"],
    ],
  ],
  [
    "variant_grades",
    [
      [5, "2026-11-26T11:23:00.000Z", "failed", 0, "run"],
      [6, "2026-11-25T13:20:00.000Z", "passed", 2339, "run"],
      [7, "2026-11-24T10:14:00.000Z", "passed", 2339, "run"],
      [8, "2026-11-23T15:45:00.000Z", "passed", 2339, "run"],
    ],
  ],
]);

function demoDeliveryHistory(name: string) {
  const samples = DEMO_DELIVERIES.get(name);
  if (!samples) return {};
  const history = samples.map(([id, started_at, status, rows, mode]) => ({
    request_id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    source_run_id: null,
    started_at,
    status,
    rows,
    mode,
  }));
  const lastSuccess = history.find((record) => record.status === "passed");
  return {
    history,
    execution: {
      latest_status: history[0]?.status ?? null,
      last_success_at: lastSuccess
        ? new Date(Date.parse(lastSuccess.started_at) + 32_000).toISOString()
        : null,
    },
  };
}

export function loadReverseEtlCatalog(
  root: string,
  syncEnabled: boolean,
  examples: SyncExamples,
): ReverseEtlCatalog & { definitionDigest?: string } {
  const syncs: ReverseEtlCatalog["syncs"] = [];
  const catalog = syncEnabled ? loadSyncCatalog(root) : undefined;
  if (catalog) {
    for (const entry of catalog.syncs.values()) {
      syncs.push({
        name: entry.name,
        model: entry.model,
        trigger: entry.trigger,
        owner: entry.owner ?? null,
        purpose: entry.purpose ?? null,
        labels: entry.labels ?? [],
        destination: entry.destination ?? null,
        primary_key: entry.primary_key,
        mappings: entry.mappings,
        datasets: [
          ...new Set(entry.fields.map((field) => field.dataset)),
        ].sort(),
        example: false,
      });
    }
  }
  const names = new Set(syncs.map((entry) => entry.name));
  for (const entry of examples) {
    if (names.has(entry.name))
      throw new Error("Reverse ETL catalog lists a sync twice");
    names.add(entry.name);
    syncs.push({ ...entry, example: true, ...demoDeliveryHistory(entry.name) });
  }
  return {
    definitionDigest: catalog?.definition_digest,
    syncs: syncs.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** Read load steps and whole-pipeline health for the published catalog revision. */
export async function addLoadHistory(
  db: Queryable,
  answer: SourceCatalog,
  unrestricted: string[],
  demo: boolean,
) {
  const sources = new Map(
    answer.sources
      .filter((s) => !demo || s.id === "source:sample_ecommerce")
      .map((s) => [s.id, s]),
  );
  if (!sources.size) return;
  const names = [...sources.values()].flatMap((s) =>
    s.resources.map((r) => s.name + "." + r.name),
  );
  const result = await db.query<{
    id: string;
    records: z.infer<typeof loadRecord>[];
    recent_runs: z.infer<typeof pipelineRun>[];
    resource_loads: z.infer<typeof resourceLoad>[];
    latest_status: string | null;
    last_success_at: string | null;
  }>(
    `with stamp as (select git_sha from catalog_sync where status='passed' order by finished_at desc nulls last,started_at desc limit 1)
    select n.id, coalesce(history.records,'[]'::jsonb) as records,
      latest.status as latest_status, successful.finished_at as last_success_at,
      coalesce(runs.items,'[]'::jsonb) as recent_runs,
      coalesce(resources.items,'[]'::jsonb) as resource_loads
    from catalog_node n left join lateral (
      select jsonb_agg(records.item order by records.started_at desc,records.id desc) as records from (
        select s.started_at,s.id,jsonb_build_object(
        'run_id',s.run_id,'started_at',s.started_at,'status',s.status,
        'resource',case when s.kind='dlt_pipeline' then '' else substr(s.name,length(n.name)+2) end,
        'rows',case when s.kind='dlt_resource' then s.rows end) as item
        from run_step s join run r on r.id=s.run_id join stamp on stamp.git_sha=r.git_sha
        where r.job in ('load','chain','feeds') and ((s.kind='dlt_resource' and starts_with(s.name,n.name||'.') and s.name=any($3::text[])) or (s.kind='dlt_pipeline' and s.name=n.name))
        order by s.started_at desc,s.id desc limit 100
      ) records
    ) history on true
    left join lateral (
      select jsonb_agg(to_jsonb(p) || to_jsonb(detail) order by p.started_at desc, p.run_id) items from (
        select s.run_id,s.started_at,s.status,s.wall_ms duration_ms
        from run_step s join run r on r.id=s.run_id join stamp on stamp.git_sha=r.git_sha
        where r.job in ('load','chain','feeds') and s.kind='dlt_pipeline' and s.name=n.name
          -- A run may load an app's feeds in two goes, or load some and miss others.
          and (r.job<>'feeds' or not exists (select 1 from run_step later where later.run_id=s.run_id
            and later.kind='dlt_pipeline' and later.name=s.name and later.id>s.id))
        order by s.started_at desc,s.id desc limit 25
      ) p cross join lateral (
        select coalesce(max(total),0) resource_count, max(loaded_rows) loaded_rows,
          coalesce(jsonb_agg(item order by failed desc, name),'[]'::jsonb) steps from (
            select count(*) over() total, sum(s.rows) filter(where s.status='passed') over() loaded_rows,
              s.status='failed' failed, s.name,
              jsonb_build_object('run_id',s.run_id,'started_at',s.started_at,'status',s.status,
                'resource',substr(s.name,length(n.name)+2),'rows',s.rows) item
            from run_step s where s.run_id=p.run_id and s.kind='dlt_resource'
              and starts_with(s.name,n.name||'.') and s.name=any($3::text[])
            order by failed desc,s.name,s.id limit 100
          ) bounded
      ) detail
    ) runs on true
    left join lateral (
      select jsonb_agg(to_jsonb(p) order by p.resource) items from (
        select distinct on (s.name) substr(s.name,length(n.name)+2) as resource, s.status,
          s.rows, s.started_at + s.wall_ms * interval '1 millisecond' as finished_at,
          max(s.started_at + s.wall_ms * interval '1 millisecond')
            filter (where s.status='passed' and s.rows>0) over(partition by s.name) as last_received_at
        from run_step s join run r on r.id=s.run_id join stamp on stamp.git_sha=r.git_sha
        where r.job in ('load','chain','feeds') and s.kind='dlt_resource' and starts_with(s.name,n.name||'.')
          and s.name=any($3::text[])
        order by s.name,s.started_at desc,s.id desc
      ) p
    ) resources on true
    left join lateral (
      select s.status
      from run_step s join run r on r.id=s.run_id join stamp on stamp.git_sha=r.git_sha
      where r.job in ('load','chain','feeds') and s.kind='dlt_pipeline' and s.name=n.name
      order by s.started_at desc,s.id desc limit 1
    ) latest on true
    left join lateral (
      select to_char(max(s.started_at + s.wall_ms * interval '1 millisecond') at time zone 'UTC',
                     'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as finished_at
      from run_step s join run r on r.id=s.run_id join stamp on stamp.git_sha=r.git_sha
      where r.job in ('load','chain','feeds') and s.kind='dlt_pipeline' and s.name=n.name and s.status='passed'
    ) successful on true
    where ${HISTORY_SOURCES}`,
    [[...sources.keys()], unrestricted, names],
  );
  for (const row of result.rows) {
    const source = sources.get(row.id);
    if (source) {
      // The private demo host runs on demand. Illustrate the shipped ecommerce
      // project's hourly chain without presenting it as an active schedule.
      if (
        demo &&
        source.id === "source:sample_ecommerce" &&
        source.refresh_schedules?.length === 0
      ) {
        source.refresh_schedules = [
          {
            job: "chain",
            cron: "0 * * * *",
            timezone: "UTC",
            example: true,
            upcoming: [],
            daily_minutes: Array.from({ length: 24 }, (_, hour) => hour * 60),
          },
        ];
      }
      source.history_visible = true;
      source.history = row.records;
      source.recent_runs = row.recent_runs;
      source.resource_loads = row.resource_loads;
      source.execution = {
        latest_status: row.latest_status,
        last_success_at: row.last_success_at,
      };
    }
  }
}

export async function addDeliveryHistory(
  db: Queryable,
  syncs: ReverseEtlCatalog["syncs"],
  digest: string,
) {
  const live = new Map(syncs.filter((s) => !s.example).map((s) => [s.name, s]));
  if (!live.size) return;
  const records = await db.query<
    z.infer<typeof deliveryRecord> & {
      name: string;
      last_success_at: string | null;
    }
  >(
    `select names.name,q.id as request_id,q.args->>'source_run_id' as source_run_id,
        to_char(q.requested_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as started_at,
        coalesce(r.status,'queued') as status,
        case when jsonb_typeof(s.detail->'acknowledged_rows')='number' then (s.detail->>'acknowledged_rows')::double precision end as rows,
        case
          when q.args->>'mode'='discard' and q.args->>'dry_run'='true' then 'discard_preview'
          when q.args->>'dry_run'='true' then 'preview'
          else coalesce(q.args->>'mode','send')
        end as mode,
        successful.finished_at as last_success_at
       from unnest($1::text[]) names(name) cross join lateral (
         select id,args,requested_at,run_id from job_request
         where job='sync' and args->>'sync_name'=names.name and args->>'definition_digest'=$2
         order by requested_at desc,id desc limit 25
       ) q left join run r on r.id=q.run_id
       left join lateral (
         select to_char(max(run.finished_at) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as finished_at
         from job_request request join run on run.id=request.run_id
         where request.job='sync' and request.args->>'sync_name'=names.name
           and request.args->>'definition_digest'=$2 and run.status='passed'
           and coalesce(request.args->>'mode','send') in ('run','resume','send')
           and request.args->>'dry_run' is distinct from 'true'
       ) successful on true
       left join lateral (select detail from run_step where run_id=r.id and kind='sync_send' order by id desc limit 1) s on true
       order by names.name,q.requested_at desc,q.id desc`,
    [[...live.keys()], digest],
  );
  for (const { name, last_success_at, ...record } of records.rows) {
    const sync = live.get(name);
    if (!sync) continue;
    sync.execution ??= { latest_status: record.status, last_success_at };
    sync.history?.push(record);
  }
}
