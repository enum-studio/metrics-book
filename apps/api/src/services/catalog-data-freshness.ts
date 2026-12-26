import { z } from "zod";
import type { DataFreshness } from "./catalog-shapes.js";
import type { Queryable } from "./freshness.js";
import type { CatalogVisibility } from "./visibility.js";
import {
  catalogGraph,
  visibilityKey,
  type CatalogGraph,
  type GraphNode,
} from "./catalog-graph.js";

const NODE_LIMIT = 3_000;
const INPUT_LIMIT = 24;
const observation = z.object({
  freshness_run_id: z.uuid().optional(),
  transformed_at: z.iso.datetime().optional(),
  ingested_at: z.iso.datetime().optional(),
  read_at: z.iso.datetime().optional(),
  checked_at: z.iso.datetime().optional(),
  freshness_inputs_incomplete: z.boolean().optional(),
  frozen: z.boolean().optional(),
});

type Observation = {
  id: string;
  kind: string;
  label: string;
  evidence: unknown;
  parents: string[];
  withheld: boolean;
};

// The column-to-table edges treat a referenced field as an input from the
// serving table. Source and resource containers traverse their raw tables in
// the opposite direction from ordinary lineage.
//
// A node is eligible only when every dataset it belongs to is visible,
// unrestricted and not row-scoped. `cleared` judges every membership in one
// hash join over `visible` and keeps a node only when all of its memberships
// pass, grouped by id. A grouped aggregate sorts or spills to disk when it
// outgrows memory, so it stays near n log n whatever Postgres's hash memory;
// a `not in` subplan was hashed only while the planner's estimate of the
// blocked list fit in hash memory, and past it rescanned that list for every
// node. A correlated subquery before that scanned the unindexed `visible`
// once per node. Joining on the grouped ids keeps the planner's estimate of
// `eligible` near its size; an anti join's estimate of one row turned the
// walk below into nested loops.
export const DATA_FRESHNESS_STATEMENT = `with recursive visible as materialized (
    select id,kind,name,label,attrs,datasets
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind in ('metric','dataset','model','dimension','dbt_model','dbt_column',
                    'source','resource','raw_table','raw_column')
       and not (attrs @> '{"hidden": true}'::jsonb)
  ), cleared as materialized (
    select v.id
      from visible v
      cross join unnest(v.datasets) as membership(name)
      left join visible policy on policy.id = 'dataset:' || membership.name
     group by v.id
    having bool_and(membership.name is not null
                    and coalesce(membership.name = any($4::text[]), false)
                    and policy.kind is not distinct from 'dataset'
                    and policy.name is not distinct from membership.name
                    and policy.attrs->'row_scoped' is not distinct from 'false'::jsonb)
  ), eligible as materialized (
    select v.* from visible v
      join cleared using (id)
     where exists (select 1 from visible where attrs->>'freshness_run_id' = $6)
  ), dependencies as materialized (
    select e.child_id as node_id, e.parent_id as input_id
      from catalog_edge e
      join eligible n on n.id = e.child_id
     where (n.kind = 'dbt_model' and e.edge_type = 'depends_on' and e.level = 'table')
        or (n.kind = 'model' and e.edge_type = 'reads' and e.level = 'table')
        or (n.kind = 'dataset' and e.edge_type = 'contains' and e.level = 'table')
        or (n.kind in ('dimension','dbt_column','raw_column') and e.edge_type = 'contains' and e.level = 'column')
        or (n.kind = 'metric' and e.edge_type in ('uses','built_from'))
    union
    select e.parent_id, e.child_id
      from catalog_edge e
      join eligible n on n.id = e.parent_id
     where e.level = 'table'
       and ((n.kind = 'source' and e.edge_type = 'contains')
         or (n.kind = 'resource' and e.edge_type = 'loads'))
  ), upstream(id) as (
    select id from eligible where id = any($3::text[])
    union
    select eligible.id from upstream
      join dependencies d on d.node_id = upstream.id
      join eligible on eligible.id = d.input_id
  ), reached as materialized (
    select id from upstream limit $5
  )
  select n.id, n.kind, coalesce(n.label,n.name) as label,
         jsonb_strip_nulls(jsonb_build_object(
           'freshness_run_id', n.attrs->'freshness_run_id',
           'transformed_at', n.attrs->'transformed_at',
           'ingested_at', n.attrs->'ingested_at',
           'read_at', n.attrs->'read_at',
           'checked_at', n.attrs->'checked_at',
           'freshness_inputs_incomplete', n.attrs->'freshness_inputs_incomplete',
           'frozen', n.attrs->'frozen'
         )) as evidence,
         coalesce(array_agg(reached_input.id order by reached_input.id)
           filter (where reached_input.id is not null), '{}') as parents,
         coalesce(bool_or(d.input_id is not null and reached_input.id is null), false) as withheld
    from reached
    join eligible n on n.id = reached.id
    left join dependencies d on d.node_id = n.id
    left join reached reached_input on reached_input.id = d.input_id
   group by n.id, n.kind, n.label, n.name, n.attrs`;

const temporalKinds = new Set([
  "metric",
  "dataset",
  "model",
  "dimension",
  "dbt_model",
  "dbt_column",
  "source",
  "resource",
  "raw_table",
  "raw_column",
]);
export const hasDataFreshness = (kind: string) => temporalKinds.has(kind);

/**
 * How far an input's data goes, null when nothing says so: when its source was
 * last asked, where that brought no rows, else its last load. The catalog job
 * records the first only where it is the later one
 * (stack/runner/src/metrics_book_runner/catalog/freshness.py).
 */
export const upToDateAt = (input: {
  checked_at?: string | undefined;
  loaded_at: string | null;
}): string | null => input.checked_at ?? input.loaded_at;

/**
 * A frozen input whose load is on record: its age is no fault. Without a date
 * nothing says how far its data goes, so it warns like any other.
 */
export const isSettled = (input: {
  frozen?: true | undefined;
  loaded_at: string | null;
}): boolean => input.frozen === true && input.loaded_at !== null;

/** An unknown time comes first, so a cut list never drops it for a known one. */
function oldestFirst(left: string | null, right: string | null): number {
  return (
    (left === null ? Number.MIN_SAFE_INTEGER : Date.parse(left)) -
    (right === null ? Number.MIN_SAFE_INTEGER : Date.parse(right))
  );
}

/** The order a list is cut in: undated, then oldest, then settled inputs. */
export function byUrgency(
  left: DataFreshness["inputs"][number],
  right: DataFreshness["inputs"][number],
): number {
  return (
    Number(isSettled(left)) - Number(isSettled(right)) ||
    oldestFirst(upToDateAt(left), upToDateAt(right)) ||
    left.node_id.localeCompare(right.node_id)
  );
}

const BUILT_AFTER = `with published as (
  select coalesce(s.detail->>'run_id', s.run_id::text) as run_id, max(s.started_at) as at
    from run_step s join run r on r.id = s.run_id
   where r.trigger <> 'bench' and s.status = 'passed' and s.kind = 'publish'
     and coalesce(s.detail->>'run_id', s.run_id::text) in ($1, $2)
   group by 1
)
select exists (
  select from published served, published recorded
   where served.run_id = $1 and recorded.run_id = $2 and served.at > recorded.at
     and not exists (
       select from run_step s join run r on r.id = s.run_id
        where r.trigger <> 'bench' and s.status = 'passed' and s.kind = 'rollback'
          and s.started_at > recorded.at and s.started_at <= served.at)
) as after`;

/**
 * The run whose recorded dates describe what is served: the served run once
 * the catalog has recorded it, else the run the catalog recorded last if the
 * served one was published after it. A chain between publish and catalog, a
 * records_refresh and a chain whose catalog job failed all leave such dates,
 * and they can only be too old. Null when no recorded date can be trusted: the
 * catalog holds none, a rollback serves an older run than it recorded, or any
 * rollback lies between the two publishes, since a partial build after one may
 * still serve an older run's rows.
 */
export async function recordedRun(
  db: Queryable,
  served: string,
): Promise<string | null> {
  const graph = await catalogGraph(db);
  const recorded = graph.kept(
    "freshness-run",
    () => graph.nodes.find((node) => node.run !== null)?.run ?? null,
  );
  if (recorded === null || recorded === served) return recorded;
  const { rows } = await db.query<{ after: boolean }>(BUILT_AFTER, [
    served,
    recorded,
  ]);
  return rows[0]?.after === true ? recorded : null;
}

const FRESHNESS_KINDS = new Set([
  "metric",
  "dataset",
  "model",
  "dimension",
  "dbt_model",
  "dbt_column",
  "source",
  "resource",
  "raw_table",
  "raw_column",
]);

/** What `eligible` and `dependencies` of DATA_FRESHNESS_STATEMENT hold, for one visibility. */
type FreshnessGraph = {
  eligible: ReadonlyMap<string, GraphNode>;
  inputs: ReadonlyMap<string, readonly string[]>;
};

/** What one node reads by the statement's `dependencies`, whoever may see it. */
function readBy(graph: CatalogGraph, { id, kind }: GraphNode): string[] {
  const inputs = new Set<string>();
  for (const { type, level, parent } of graph.up.get(id) ?? [])
    if (
      (kind === "dbt_model" && type === "depends_on" && level === "table") ||
      (kind === "model" && type === "reads" && level === "table") ||
      (kind === "dataset" && type === "contains" && level === "table") ||
      (["dimension", "dbt_column", "raw_column"].includes(kind) &&
        type === "contains" &&
        level === "column") ||
      (kind === "metric" && ["uses", "built_from"].includes(type))
    )
      inputs.add(parent);
  for (const { type, level, child } of graph.down.get(id) ?? [])
    if (
      level === "table" &&
      ((kind === "source" && type === "contains") ||
        (kind === "resource" && type === "loads"))
    )
      inputs.add(child);
  return [...inputs].sort();
}

/**
 * The raw tables that are not frozen behind one node, whoever may see them,
 * found once per node for as long as the graph is kept.
 */
function liveTables(graph: CatalogGraph, start: string): ReadonlySet<string> {
  const known = graph.kept(
    "freshness-live-tables",
    () => new Map<string, ReadonlySet<string>>(),
  );
  const found = known.get(start);
  if (found !== undefined) return found;
  const live = new Set<string>();
  const visited = new Set([start]);
  // A set hands out what is added while it is walked.
  for (const id of visited) {
    const node = graph.byId.get(id);
    if (node === undefined) continue;
    if (node.kind !== "raw_table")
      for (const input of readBy(graph, node)) visited.add(input);
    else if (node.evidence.frozen !== true) live.add(id);
  }
  known.set(start, live);
  return live;
}

export type MetricDay = { day: string; dataset: string; hidden: boolean };

/**
 * The last complete day of every metric with a loaded source on record, by
 * `dataset.metric`, whoever may see what it reads: the earliest day `dayOf`
 * gives of when `run` last read each of its raw tables. Frozen tables and those
 * with no read on record are left out, and so is a metric with no other.
 *
 * It walks from the tables to what reads them, the earliest day first, so
 * each node is met once.
 */
export async function liveInputDays(
  db: Queryable,
  run: string,
  dayOf: (readAt: string) => string,
): Promise<ReadonlyMap<string, MetricDay>> {
  const graph = await catalogGraph(db);
  const readers = graph.kept("freshness-readers", () => {
    const found = new Map<string, string[]>();
    for (const node of graph.nodes) {
      if (!FRESHNESS_KINDS.has(node.kind) || node.kind === "raw_table")
        continue;
      for (const input of readBy(graph, node)) {
        const list = found.get(input);
        if (list === undefined) found.set(input, [node.id]);
        else list.push(node.id);
      }
    }
    return found;
  });
  const tables = new Map<string, string[]>();
  for (const { id, kind, evidence } of graph.nodes) {
    if (kind !== "raw_table" || evidence.frozen === true) continue;
    const seen = observation.safeParse(evidence);
    if (!seen.success || seen.data.freshness_run_id !== run) continue;
    if (seen.data.read_at === undefined) continue;
    const day = dayOf(seen.data.read_at);
    tables.set(day, [...(tables.get(day) ?? []), id]);
  }
  const days = new Map<string, MetricDay>();
  const met = new Set<string>();
  for (const [day, starts] of [...tables].sort(([one], [other]) =>
    one.localeCompare(other),
  )) {
    const pending = starts.filter((id) => !met.has(id));
    for (const id of pending) met.add(id);
    while (pending.length > 0) {
      const id = pending.pop() as string;
      const node = graph.byId.get(id);
      if (node?.kind === "metric" && node.dataset !== null)
        days.set(id.slice("metric:".length), {
          day,
          dataset: node.dataset,
          hidden: node.hidden,
        });
      for (const reader of readers.get(id) ?? [])
        if (!met.has(reader)) {
          met.add(reader);
          pending.push(reader);
        }
    }
  }
  return days;
}

/**
 * Whether a live raw table that is not in `shown` feeds any of `withheld`. It
 * looks past what the reader may see, so only its yes or no may leave here:
 * never an id, a count or a date.
 */
function readsLiveInput(
  graph: CatalogGraph,
  withheld: ReadonlySet<string>,
  shown: ReadonlyMap<string, unknown>,
): boolean {
  for (const id of withheld)
    for (const table of liveTables(graph, id))
      if (!shown.has(table)) return true;
  return false;
}

function freshnessGraph(
  graph: CatalogGraph,
  allowed: CatalogVisibility,
  unrestricted: readonly string[],
  publication: string | null,
  hiddenMetrics: boolean,
): FreshnessGraph {
  const visible = new Map(
    graph
      .visible(allowed)
      .filter(
        (node) =>
          FRESHNESS_KINDS.has(node.kind) &&
          (!node.hidden || (hiddenMetrics && node.kind === "metric")),
      )
      .map((node) => [node.id, node]),
  );
  const eligible = new Map<string, GraphNode>();
  const published =
    publication === null ||
    [...visible.values()].some((node) => node.run === publication);
  if (published) {
    const open = new Set(unrestricted);
    for (const node of visible.values()) {
      // A node with no dataset has no membership row, so no group clears it.
      if (node.datasets.length === 0) continue;
      const cleared = node.datasets.every((name) => {
        const policy = visible.get(`dataset:${name}`);
        return (
          open.has(name) &&
          policy?.kind === "dataset" &&
          policy.name === name &&
          policy.rowScoped === false
        );
      });
      if (cleared) eligible.set(node.id, node);
    }
  }
  const inputs = new Map<string, readonly string[]>();
  for (const node of eligible.values()) {
    const read = readBy(graph, node);
    if (read.length > 0) inputs.set(node.id, read);
  }
  return { eligible, inputs };
}

/**
 * The rows DATA_FRESHNESS_STATEMENT answers, walked on the kept graph.
 * catalog-graph_security_test.ts holds the two to the same rows.
 * `hiddenMetrics` also reads the metrics the catalog does not list, under the
 * same visibility: for an answer that names inputs and never a metric. With a
 * null `publication` the walk asks for no evidence of any run, so the inputs
 * of a catalog that recorded no date are still found, under the same access.
 */
export function freshnessRows(
  graph: CatalogGraph,
  allowed: CatalogVisibility,
  roots: readonly string[],
  unrestricted: readonly string[],
  limit: number,
  publication: string | null,
  hiddenMetrics = false,
): Observation[] {
  const { eligible, inputs } = graph.kept(
    `freshness\u0000${visibilityKey(allowed)}\u0000${JSON.stringify([...unrestricted].sort())}\u0000${String(publication)}\u0000${String(hiddenMetrics)}`,
    () =>
      freshnessGraph(graph, allowed, unrestricted, publication, hiddenMetrics),
  );
  // The statement's limit counts the roots too.
  const reached = new Set<string>();
  const pending: string[] = [];
  for (const id of roots)
    if (eligible.has(id) && !reached.has(id) && reached.size < limit) {
      reached.add(id);
      pending.push(id);
    }
  while (pending.length && reached.size < limit) {
    const id = pending.pop() as string;
    for (const input of inputs.get(id) ?? [])
      if (eligible.has(input) && !reached.has(input)) {
        reached.add(input);
        pending.push(input);
        if (reached.size >= limit) break;
      }
  }
  return [...reached].map((id) => {
    const node = eligible.get(id) as GraphNode;
    const own = inputs.get(id) ?? [];
    return {
      id,
      kind: node.kind,
      label: node.label ?? node.name,
      evidence: node.evidence,
      parents: own.filter((input) => reached.has(input)),
      withheld: own.some((input) => !reached.has(input)),
    };
  });
}

/**
 * What each root reads and when it was loaded, by the dates `run` recorded
 * (recordedRun). An input with no such date is still listed, with a null
 * `loaded_at`: a missing record is said, and never looks like a fresh input.
 */
export async function readDataFreshness(
  db: Queryable,
  allowed: CatalogVisibility,
  roots: string[],
  unrestricted: string[],
  run: string | null,
  hiddenMetrics = false,
): Promise<Map<string, DataFreshness>> {
  const result = new Map<string, DataFreshness>();
  if (!roots.length || !unrestricted.length) return result;
  const graph = await catalogGraph(db);
  const rows = freshnessRows(
    graph,
    allowed,
    roots,
    unrestricted,
    NODE_LIMIT + 1,
    null,
    hiddenMetrics,
  );
  if (rows.length > NODE_LIMIT) return result;
  const nodes = new Map(
    rows.map((row) => {
      const parsed = observation.safeParse(row.evidence);
      const evidence =
        parsed.success && run !== null && parsed.data.freshness_run_id === run
          ? parsed.data
          : undefined;
      return [
        row.id,
        {
          ...row,
          evidence,
          incomplete: parsed.data?.freshness_inputs_incomplete === true,
          frozen: parsed.data?.frozen === true,
        },
      ];
    }),
  );
  for (const id of roots) {
    if (!nodes.has(id)) continue;
    const inputs = new Map<string, DataFreshness["inputs"][number]>();
    const transforms: string[] = [];
    const visited = new Set<string>();
    const withheld = new Set<string>();
    let unknownInputs = false;
    let unknownTransform = false;
    const pending = [{ nodeId: id, seekTransform: true }];
    while (pending.length) {
      const step = pending.pop();
      if (step === undefined) break;
      const node = nodes.get(step.nodeId);
      if (node === undefined) continue;
      const transform = step.seekTransform && node.kind === "dbt_model";
      const visit = `${step.seekTransform ? "transform" : "source"}:${node.id}`;
      if (visited.has(visit)) continue;
      visited.add(visit);
      if (transform) {
        if (node.evidence?.transformed_at)
          transforms.push(node.evidence.transformed_at);
        else unknownTransform = true;
      }
      if (node.kind === "raw_table") {
        inputs.set(node.id, {
          node_id: node.id,
          label: node.label,
          loaded_at: node.evidence?.ingested_at ?? null,
          source_updated_at: null,
          ...(node.evidence?.checked_at !== undefined && {
            checked_at: node.evidence.checked_at,
          }),
          ...(node.frozen && { frozen: true }),
        });
      } else if (
        node.withheld ||
        node.incomplete ||
        // The catalog job marks a model whose inputs it could not find, so one
        // with neither the mark nor a parent reads only seeds.
        (!node.parents.length && node.kind !== "dbt_model")
      ) {
        unknownInputs = true;
      }
      if (node.withheld)
        for (const input of readBy(graph, graph.byId.get(node.id) as GraphNode))
          if (!nodes.has(input)) withheld.add(input);
      if (
        step.seekTransform &&
        !transform &&
        (node.withheld || !node.parents.length)
      )
        unknownTransform = true;
      for (const parent of node.parents) {
        pending.push({
          nodeId: parent,
          seekTransform: step.seekTransform && !transform,
        });
      }
    }
    const ordered = [...inputs.values()].sort(byUrgency);
    const transformedAt = unknownTransform
      ? null
      : (transforms.sort(oldestFirst)[0] ?? null);
    const live = readsLiveInput(graph, withheld, inputs);
    if (transformedAt === null && ordered.length === 0 && !live) continue;
    result.set(id, {
      transformed_at: transformedAt,
      inputs: ordered.slice(0, INPUT_LIMIT),
      complete:
        !unknownInputs &&
        ordered.length <= INPUT_LIMIT &&
        ordered.every((input) => upToDateAt(input) !== null),
      ...(live && { live_input_withheld: true }),
    });
  }
  return result;
}
