import { type CatalogNames, flagNames } from "./catalog-names.js";
import type { CatalogVisibility } from "./visibility.js";
import type {
  LineageEdge,
  LineageGroup,
  LineageNode,
} from "./catalog-shapes.js";
import type { Queryable } from "./freshness.js";
import {
  lineageColumn,
  lineageEdge,
  nodeAttrs,
  summaryOf,
} from "./catalog-shapes.js";
import {
  anyMasked,
  policyTagNotes,
  policyTagState,
  type TagCaller,
} from "./policy-tags.js";
import { metricText, shortTextFor } from "./metric-text.js";
import { unavailable } from "./query.js";

/**
 * Who may see a node (docs/decisions/catalog.md): it reaches a dataset the
 * caller may describe ($1, from visibleDatasets), or it is a term file, or a
 * template library item. A metric, a dataset or a relationship must also be
 * owned by one of those datasets, not only reach one. `&&` and never `<@`: an
 * empty array is contained in every array. A walk skips `joins` as well as
 * `contains` and `related`, and does not start at a relationship: it says
 * which fields join, not where either comes from, so it answers like a node
 * that is not there. Every statement below that reads catalog_node holds this exact
 * text, which semgrep needs as a literal in each query, so
 * catalog_security_test.ts checks they agree.
 */
export const VISIBLE =
  "((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))";

export type NodeRow = {
  id: string;
  kind: string;
  layer: string;
  name: string;
  label: string | null;
  description: string | null;
  attrs: unknown;
  dataset: string | null;
  template: string | null;
};

/** Most nodes one walk returns; the answer says when there were more. */
export const MAX_WALK_NODES = 500;
const MAX_EXPANDED_NODES = 80;
/** How far up a metric's lineage summary looks. */
const SUMMARY_DEPTH = 20;
/** At most this many marts and this many root columns in a summary. */
export const SUMMARY_LIMIT = 10;
const COLUMN_LIMIT = 500;

export const LINEAGE_STATEMENTS = {
  node: `select id, kind, layer, name, label, description, attrs, dataset, template
      from catalog_node
     where id = any($3::text[]) and kind <> 'relationship'
       and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and not (attrs @> '{"hidden": true}'::jsonb)`,
  // Metric references remain edges in the table projection. Only direct field
  // inputs from each metric can reach its first mart.
  expanded: `with recursive authorized as materialized (
      select id, kind, layer from catalog_node
       where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
         and not (attrs @> '{"hidden": true}'::jsonb) and kind <> 'relationship'
    ), metric_links as materialized (
      select e.child_id, e.parent_id
        from catalog_edge e
        join authorized c on c.id = e.child_id and c.kind = 'metric'
        join authorized p on p.id = e.parent_id and p.kind = 'metric'
       where e.level = 'column' and e.edge_type = 'uses'
         and ($5::boolean or exists (select 1 from authorized where id = $3 and kind = 'metric'))
    ), metric_ancestors(node_id, depth) as (
      select id, 0 from authorized where id = $3 and kind = 'metric' and not $5::boolean
      union
      select e.parent_id, a.depth + 1
        from metric_ancestors a join metric_links e on e.child_id = a.node_id
       where a.depth < $6
    ), visible as materialized (
      select * from authorized
       where kind <> 'metric' or $5::boolean or id in (select node_id from metric_ancestors)
    ), metric_path(metric_id, node_id, depth) as (
      select id, id, 0 from visible where kind = 'metric' and $4 = 'table'
      union
      select p.metric_id, e.parent_id, p.depth + 1
        from metric_path p join visible n on n.id = p.node_id
        join catalog_edge e on e.child_id = n.id and e.level = 'column'
          and e.edge_type <> all('{contains,related,joins,built_from,mentions}'::text[])
        join visible v on v.id = e.parent_id and v.kind <> 'metric'
       where p.depth < 10 and not (n.kind = 'dbt_column' and n.layer = 'mart')
    ), links as materialized (
      select e.child_id, e.parent_id, e.level, e.edge_type
        from catalog_edge e join visible c on c.id = e.child_id join visible p on p.id = e.parent_id
       where e.level = $4 and e.edge_type <> all('{contains,related,joins,built_from,mentions}'::text[])
         and ($4 = 'column' or c.kind <> 'metric')
      union
      select e.child_id, e.parent_id, 'table', 'uses'
        from metric_links e join visible c on c.id = e.child_id join visible p on p.id = e.parent_id
       where $4 = 'table'
      union
      select p.metric_id, t.id, 'table', 'uses'
        from metric_path p join visible n on n.id = p.node_id
        join catalog_edge e on e.child_id = n.id and e.edge_type = 'contains'
        join visible t on t.id = e.parent_id
       where n.kind = 'dbt_column' and n.layer = 'mart' and t.kind = 'dbt_model' and t.layer = 'mart'
    ), parents as (
      select child_id, jsonb_agg(to_jsonb(e) order by parent_id, edge_type) as edges
        from links e group by child_id
    )
    select n.id, coalesce(p.edges, '[]') as parents
      from visible n left join parents p on p.child_id = n.id
     order by n.id`,
  usage: `with visible as materialized (
      select id, kind, name, label, datasets from catalog_node
       where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
         and not (attrs @> '{"hidden": true}'::jsonb)
    )
    select distinct e.parent_id as mart, d.id, d.name, d.label
      from catalog_edge e join visible m on m.id = e.child_id
      join visible d on d.kind = 'dataset' and d.name = any(m.datasets)
     where e.parent_id = any($3::text[]) and e.edge_type = 'reads' and m.kind = 'model'
     order by e.parent_id, d.id`,
  columns: `select n.id, n.kind, n.name, n.description, n.attrs
      from catalog_edge e join catalog_node n on n.id = e.child_id
     where e.parent_id = $3 and e.edge_type = 'contains'
       and kind in ('raw_column', 'dbt_column', 'dimension')
       and not (attrs @> '{"hidden": true}'::jsonb)
       and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
     order by n.name, n.id limit $4`,
  // $1 allowed datasets, $3 start node, $4 directions, $5 level, $6 depth, $7 limit.
  // The depth is a parameter and the walk stops at it; UNION drops a (node,
  // depth, direction) it has seen, so a cycle ends at the depth bound.
  walk: `with recursive walk(node_id, depth, dir) as (
      select id, 0, d.dir
        from catalog_node cross join unnest($4::text[]) as d(dir)
       where id = $3
         and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
         and kind <> 'relationship'
      union
      select case when w.dir = 'up' then e.parent_id else e.child_id end, w.depth + 1, w.dir
        from walk w
        join catalog_edge e
          on e.level = $5
         and e.edge_type <> all('{contains,related,joins,built_from,mentions}'::text[])
         and (case when w.dir = 'up' then e.child_id else e.parent_id end) = w.node_id
       where w.depth < $6
         and (case when w.dir = 'up' then e.parent_id else e.child_id end) in (
           select id from catalog_node
            where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[])))
    )
    select n.id, n.kind, n.layer, n.name, n.label, n.description, n.attrs, n.dataset, n.template,
           r.depth, r.going_up, r.going_down
      from (select node_id, min(depth)::int as depth,
                   bool_or(dir = 'up') as going_up, bool_or(dir = 'down') as going_down
              from walk group by node_id) r
      join catalog_node n on n.id = r.node_id
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
     order by r.depth, n.id
     limit $7`,
  sourceModel: `with projected as materialized (
      select id, kind, attrs from catalog_node
       where (id = $3 or ($4::boolean and id in (
         select parent_id from catalog_edge where child_id = $3
           and edge_type = 'contains'
       )))
         and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
         and not (kind = 'report' and id <> all($2::text[]))
         and not (attrs @> '{"hidden": true}'::jsonb)
         and not exists (
           select 1 from unnest(datasets) as membership(name)
            where name is null or name <> all($1::text[])
         )
    )
    select attrs->>'path' as path from projected
     where kind = 'dbt_model' and id like 'dbt_model:%'
       and (id = $3 or exists (
         select 1 from projected where id = $3 and kind = 'dbt_column'
       ))
     order by id limit 2`,
  // The table a column is in, named by its contains edge: never walked, only read.
  tables: `select e.child_id, p.id as table_id, p.name as table_name
      from catalog_edge e join catalog_node p on p.id = e.parent_id
     where e.child_id = any($3::text[]) and e.edge_type = 'contains'
       and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))`,
  edges: `with shown as (
      select id from catalog_node
       where id = any($3::text[])
         and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
    )
    select e.child_id, e.parent_id, e.level, e.edge_type
      from catalog_edge e
     where e.level = $4 and e.edge_type <> all('{contains,related,joins,built_from,mentions}'::text[])
       and e.child_id in (select id from shown) and e.parent_id in (select id from shown)
     order by e.child_id, e.parent_id, e.edge_type`,
  // Count hidden neighbours, including the metric edges projected into tables.
  // A depth limit still permits the count at its boundary, never the identity.
  hidden: `with neighbours as (
      select e.parent_id as neighbour, e.child_id as reached, e.level, e.edge_type, true as upstream
        from catalog_edge e where e.child_id = any($3::text[])
      union all
      select e.child_id as neighbour, e.parent_id as reached, e.level, e.edge_type, false as upstream
        from catalog_edge e where e.parent_id = any($4::text[])
    )
    select count(distinct x.neighbour)::int as hidden_count
      from neighbours x
      join catalog_node n on n.id = x.neighbour
     where x.edge_type <> all('{contains,related,joins,built_from,mentions}'::text[])
       and (x.level = $5 or
         ($6::boolean and x.level = 'column' and x.edge_type = 'uses'
          and n.kind = 'metric' and x.reached = any($7::text[])
          and (x.upstream or $8::boolean)))
       and not exists (
         select 1 from catalog_node
          where id = x.neighbour
            and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       )`,
  // $3 the metric, $4 depth, $5 per-kind limit.
  summary: `with recursive up(node_id, depth) as (
      select id, 0 from catalog_node
       where id = $3
         and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
      union
      select e.parent_id, u.depth + 1
        from up u
        join catalog_edge e on e.child_id = u.node_id and e.edge_type <> all('{contains,related,joins,built_from,mentions}'::text[])
       where u.depth < $4
         and e.parent_id in (
           select id from catalog_node
            where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[])))
    ), picked as (
      select n.id, n.kind, n.layer, n.name, n.label, n.description, n.attrs, n.dataset, n.template,
             row_number() over (partition by n.kind order by min(u.depth), n.id) as place
        from up u join catalog_node n on n.id = u.node_id
       where (n.kind = 'raw_column' or (n.kind = 'dbt_model' and n.layer = 'mart'))
         and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       group by n.id
    )
    select id, kind, layer, name, label, description, attrs, dataset, template
      from picked where place <= $5 order by kind, place`,
};

export const asNode = (row: NodeRow, depth: number): LineageNode => ({
  kind: "node",
  id: row.id,
  node_kind: row.kind as LineageNode["node_kind"],
  layer: row.layer,
  name: row.name,
  ...(row.dataset === null ? {} : { dataset: row.dataset }),
  label: row.label,
  // The caller cut it to its first sentence, references read as names.
  description: row.description,
  materialization: nodeAttrs.parse(row.attrs).materialization,
  labels: nodeAttrs.parse(row.attrs).labels,
  depth,
  from_template: row.template !== null || row.id.startsWith("template:"),
  table: null,
});

type ColumnRow = Pick<
  NodeRow,
  "id" | "kind" | "name" | "description" | "attrs"
>;
type VisibleText = Awaited<ReturnType<typeof metricText>>;

type Notes = Awaited<ReturnType<typeof policyTagNotes>>;

/**
 * Decides, once for the request, every tag the answer shows: the root's
 * columns and every visible node of the walk.
 */
async function columnNotes(
  db: Queryable,
  columns: ColumnRow[] | undefined,
  caller: TagCaller,
  nodes: readonly Pick<NodeRow, "attrs">[] = [],
) {
  return policyTagNotes(
    db,
    [
      // Only the columns the answer shows.
      ...(columns ?? []).slice(0, COLUMN_LIMIT),
      ...nodes,
    ].flatMap((column) => nodeAttrs.parse(column.attrs).policy_tags),
    caller,
  );
}

/**
 * The tag notes and `masked` of one visible node, left out when it has no
 * tag; a node the lineage check flags still says so, naming only what the
 * reader may see.
 */
function nodeTags(attrsValue: unknown, notes: Notes, names: CatalogNames) {
  const attrs = nodeAttrs.parse(attrsValue);
  if (attrs.policy_tags.length === 0) return policyTagState(attrs, names);
  const shown = notes(attrs.policy_tags, attrs.policy_tags_unfit);
  return {
    policy_tags: shown,
    masked: anyMasked(shown),
    ...policyTagState(attrs, names),
  };
}

function rootDetails(
  root: NodeRow,
  columns: ColumnRow[],
  text: VisibleText,
  notes: Notes,
  names: CatalogNames,
) {
  const raw = root.kind === "raw_table";
  const documented = root.kind === "dbt_model" || raw;
  const manifest =
    root.kind === "dbt_model" ? nodeAttrs.parse(root.attrs).manifest : null;
  // The key names columns, so it shows only when the reader sees every one;
  // a column past the listing's cut counts as unseen.
  const seen = new Set(
    columns.slice(0, COLUMN_LIMIT).map((column) => column.name),
  );
  const primaryKey = manifest?.primary_key?.every((name) => seen.has(name))
    ? manifest.primary_key
    : null;
  return {
    ...(documented ? { documentation: text(root.description, root.id) } : {}),
    // The grain is prose a person wrote, so it hides what the reader may not
    // see exactly as the documentation does.
    ...(manifest === null
      ? {}
      : {
          manifest: {
            ...manifest,
            grain:
              manifest.grain === null ? null : text(manifest.grain, root.id),
            primary_key: primaryKey,
          },
        }),
    columns: columns.slice(0, COLUMN_LIMIT).map((column) => {
      const attrs = nodeAttrs.parse(column.attrs);
      return lineageColumn.parse({
        id: column.id,
        name: column.name,
        kind: column.kind,
        ...(documented
          ? {
              description: text(column.description, column.id),
              data_type: text(
                raw ? attrs.dlt_type : attrs.data_type,
                column.id,
              ),
            }
          : {}),
        ...(raw && attrs.primary_key ? { primary_key: true } : {}),
        ...(attrs.policy_tags.length > 0
          ? {
              policy_tags: notes(attrs.policy_tags, attrs.policy_tags_unfit),
              masked: anyMasked(
                notes(attrs.policy_tags, attrs.policy_tags_unfit),
              ),
            }
          : {}),
        ...policyTagState(attrs, names),
      });
    }),
    columns_truncated: columns.length > COLUMN_LIMIT,
  };
}

export type Walked = {
  nodes: LineageNode[];
  edges: LineageEdge[];
  hidden_count: number;
  truncated: boolean;
  root?: LineageNode;
  depth_limited?: boolean;
};

type WalkRow = NodeRow & {
  depth: number;
  going_up: boolean;
  going_down: boolean;
};

async function hiddenCount(
  db: Queryable,
  allowed: CatalogVisibility,
  rows: WalkRow[],
  level: "table" | "column",
  projection?: { include_metrics?: boolean },
) {
  const { rows: counts } = await db.query<{ hidden_count: number }>(
    LINEAGE_STATEMENTS.hidden,
    [
      ...allowed,
      rows.filter((row) => row.going_up).map((row) => row.id),
      rows.filter((row) => row.going_down).map((row) => row.id),
      level,
      projection !== undefined && level === "table",
      rows.filter((row) => row.kind === "metric").map((row) => row.id),
      projection?.include_metrics ?? false,
    ],
  );
  const count = counts[0];
  if (count === undefined)
    throw unavailable(
      new Error("a count of hidden neighbours came back as no row"),
    );
  return count.hidden_count;
}

/**
 * The visible part of the graph around node, or null when node is not visible
 * (or does not exist). It walks only through visible nodes, so a hidden node
 * never joins two visible ones.
 */
export async function walk(
  db: Queryable,
  allowed: CatalogVisibility,
  request: {
    node: string;
    direction: "up" | "down" | "both";
    level: "table" | "column";
    depth: number;
  },
  caller: TagCaller,
): Promise<Walked | null> {
  if (request.level === "table") {
    const root = await visibleRoot(db, allowed, request.node);
    if (root?.kind === "metric") {
      const { nodes, edges, hidden_count, truncated } = await projectedWalk(
        db,
        allowed,
        root,
        { ...request, include_metrics: true },
        MAX_WALK_NODES,
        caller,
      );
      return { nodes, edges, hidden_count, truncated };
    }
  }
  const directions =
    request.direction === "both" ? ["up", "down"] : [request.direction];
  const { rows: found } = await db.query<WalkRow>(LINEAGE_STATEMENTS.walk, [
    ...allowed,
    request.node,
    directions,
    request.level,
    request.depth,
    MAX_WALK_NODES + 1,
  ]);
  if (found.length === 0) return null;
  const rows = found.slice(0, MAX_WALK_NODES);
  const ids = rows.map((row) => row.id);
  // One after another: a connection runs one statement at a time.
  const tables = await db.query<{
    child_id: string;
    table_id: string;
    table_name: string;
  }>(LINEAGE_STATEMENTS.tables, [...allowed, ids]);
  const edges = await db.query<LineageEdge>(LINEAGE_STATEMENTS.edges, [
    ...allowed,
    ids,
    request.level,
  ]);
  const tableOf = new Map(
    tables.rows.map((row) => [
      row.child_id,
      { id: row.table_id, name: row.table_name },
    ]),
  );
  const root = rows.find((row) => row.id === request.node);
  const columns =
    root !== undefined &&
    ["dbt_model", "model", "raw_table"].includes(root.kind)
      ? (
          await db.query<ColumnRow>(LINEAGE_STATEMENTS.columns, [
            ...allowed,
            request.node,
            COLUMN_LIMIT + 1,
          ])
        ).rows
      : undefined;
  const text = await metricText(db, allowed);
  const short = await shortTextFor(db, allowed);
  const notes = await columnNotes(db, columns, caller, rows);
  const names = await flagNames(db, allowed, [...rows, ...(columns ?? [])]);
  return {
    nodes: rows.map((row) => ({
      ...asNode(
        {
          ...row,
          description: short(
            summaryOf(row, nodeAttrs.parse(row.attrs)),
            row.id,
          ),
        },
        row.depth,
      ),
      table: row.kind === "dataset" ? null : (tableOf.get(row.id) ?? null),
      ...nodeTags(row.attrs, notes, names),
      ...(row.id === request.node && columns !== undefined
        ? rootDetails(row, columns, text, notes, names)
        : {}),
    })),
    edges: edges.rows,
    hidden_count: await hiddenCount(db, allowed, rows, request.level),
    truncated: found.length > MAX_WALK_NODES,
  };
}

type ProjectionRequest = {
  node: string;
  direction: "up" | "down" | "both";
  level: "table" | "column";
  depth: number;
  include_metrics?: boolean;
  up_depth?: number;
  down_depth?: number;
};

async function visibleRoot(
  db: Queryable,
  allowed: CatalogVisibility,
  id: string,
) {
  const { rows } = await db.query<NodeRow>(LINEAGE_STATEMENTS.node, [
    ...allowed,
    [id],
  ]);
  return rows[0];
}

/** The screen's raw subgraph, under the enclosing request's decision and audit. */
export async function expandedWalk(
  db: Queryable,
  allowed: CatalogVisibility,
  request: ProjectionRequest,
  caller: TagCaller,
): Promise<(Walked & { root: LineageNode; depth_limited: boolean }) | null> {
  const row = await visibleRoot(db, allowed, request.node);
  return row === undefined
    ? null
    : projectedWalk(db, allowed, row, request, MAX_EXPANDED_NODES, caller);
}

async function projectedWalk(
  db: Queryable,
  allowed: CatalogVisibility,
  row: NodeRow,
  request: ProjectionRequest,
  nodeLimit: number,
  caller: TagCaller,
): Promise<Walked & { root: LineageNode; depth_limited: boolean }> {
  const columns = ["dbt_model", "model", "raw_table"].includes(row.kind)
    ? (
        await db.query<ColumnRow>(LINEAGE_STATEMENTS.columns, [
          ...allowed,
          row.id,
          COLUMN_LIMIT + 1,
        ])
      ).rows
    : undefined;
  const starts =
    request.level === "column" && columns !== undefined
      ? columns.map((column) => column.id)
      : [row.id];
  const directions =
    request.direction === "both" ? ["up", "down"] : [request.direction];
  // A walk that cannot leave the root (a model's documentation, columns or
  // SQL) reaches no edge, so it answers the same without reading the whole
  // visible graph, which the statement below does whatever the depth.
  const rootOnly =
    starts.length === 1 &&
    starts[0] === row.id &&
    directions.every(
      (dir) =>
        ((dir === "up" ? request.up_depth : request.down_depth) ??
          request.depth) === 0,
    );
  const { rows: graph } = rootOnly
    ? { rows: [] }
    : await db.query<{ id: string; parents: unknown[] }>(
        LINEAGE_STATEMENTS.expanded,
        [
          ...allowed,
          row.id,
          request.level,
          request.include_metrics ?? false,
          request.direction === "down"
            ? 0
            : (request.up_depth ?? request.depth),
        ],
      );
  const parents = new Map<string, LineageEdge[]>(),
    children = new Map<string, LineageEdge[]>();
  for (const node of graph) {
    const incoming = node.parents.map((edge) => lineageEdge.parse(edge));
    parents.set(node.id, incoming);
    for (const edge of incoming) {
      const outgoing = children.get(edge.parent_id);
      if (outgoing === undefined) children.set(edge.parent_id, [edge]);
      else outgoing.push(edge);
    }
  }
  const reached = new Map<
    string,
    { depth: number; going_up: boolean; going_down: boolean }
  >();
  const seen = { up: new Set<string>(), down: new Set<string>() };
  const queue: { id: string; depth: number; dir: "up" | "down" }[] = [];
  let truncated = false;
  const visit = (id: string, depth: number, dir: "up" | "down") => {
    if (seen[dir].has(id)) return true;
    const previous = reached.get(id);
    if (previous === undefined && reached.size === nodeLimit) {
      truncated = true;
      return false;
    }
    reached.set(id, {
      depth: Math.min(previous?.depth ?? depth, depth),
      going_up: dir === "up" || previous?.going_up === true,
      going_down: dir === "down" || previous?.going_down === true,
    });
    seen[dir].add(id);
    queue.push({ id, depth, dir });
    return true;
  };
  // Discovery, rather than a final SQL LIMIT, stops work at the first excess node.
  walk: {
    for (const id of starts)
      for (const dir of directions) {
        if ((dir === "up" || dir === "down") && !visit(id, 0, dir)) break walk;
      }
    for (const entry of queue) {
      const limit =
        (entry.dir === "up" ? request.up_depth : request.down_depth) ??
        request.depth;
      if (entry.depth >= limit) continue;
      const edges =
        (entry.dir === "up" ? parents : children).get(entry.id) ?? [];
      for (const edge of edges) {
        const next = entry.dir === "up" ? edge.parent_id : edge.child_id;
        if (!visit(next, entry.depth + 1, entry.dir)) break walk;
      }
    }
  }
  const ids = [...reached.keys()],
    kept = new Set(ids);
  const { rows: selected } = await db.query<NodeRow>(LINEAGE_STATEMENTS.node, [
    ...allowed,
    ids,
  ]);
  // The node statement has no order of its own, so the answer keeps the
  // walk statement's: depth, then id, never where Postgres keeps each row.
  const rows = selected
    .map((node) => {
      const steps = reached.get(node.id);
      if (steps === undefined)
        throw new Error("A selected node was not reached");
      return { ...node, ...steps };
    })
    .sort(
      (a, b) => a.depth - b.depth || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  const tables = await db.query<{
    child_id: string;
    table_id: string;
    table_name: string;
  }>(LINEAGE_STATEMENTS.tables, [...allowed, ids]);
  const usage = await db.query<{
    mart: string;
    id: string;
    name: string;
    label: string | null;
  }>(LINEAGE_STATEMENTS.usage, [...allowed, ids]);
  const text = await metricText(db, allowed);
  const short = await shortTextFor(db, allowed);
  const notes = await columnNotes(db, columns, caller, rows);
  const names = await flagNames(db, allowed, [
    row,
    ...rows,
    ...(columns ?? []),
  ]);
  const nodeOf = (node: NodeRow, depth: number): LineageNode => ({
    ...nodeTags(node.attrs, notes, names),
    ...asNode(
      {
        ...node,
        description: short(
          summaryOf(node, nodeAttrs.parse(node.attrs)),
          node.id,
        ),
      },
      depth,
    ),
    dataset: node.dataset,
    table:
      node.kind === "dataset"
        ? null
        : (tables.rows
            .filter((table) => table.child_id === node.id)
            .map((table) => ({
              id: table.table_id,
              name: table.table_name,
            }))[0] ?? null),
    datasets: usage.rows
      .filter((use) => use.mart === node.id)
      .map(({ id, name, label }) => ({ id, name, label })),
  });
  return {
    root: {
      ...nodeOf(row, 0),
      ...(columns === undefined
        ? {}
        : rootDetails(row, columns, text, notes, names)),
    },
    nodes: rows.map((node) => nodeOf(node, node.depth)),
    edges: ids
      .flatMap((id) => parents.get(id) ?? [])
      .filter((edge) => kept.has(edge.parent_id)),
    hidden_count: await hiddenCount(db, allowed, rows, request.level, request),
    truncated,
    depth_limited:
      request.depth === 10 && rows.some((node) => node.depth >= 10),
  };
}

/**
 * Shows each run of nodes with exactly one parent and one child among the
 * nodes given as one group, upstream end first. Degrees count only the nodes
 * and edges passed in, which are the visible ones, so what is hidden changes
 * no group. A metric-rooted trace keeps its named metrics separate. The root
 * is never grouped, and a run needs two members.
 */
export function collapse(
  nodes: LineageNode[],
  edges: LineageEdge[],
  start: string,
): { nodes: (LineageNode | LineageGroup)[]; edges: LineageEdge[] } {
  const known = new Set(nodes.map((node) => node.id));
  const inside = edges.filter(
    (edge) => known.has(edge.child_id) && known.has(edge.parent_id),
  );
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const edge of inside) {
    parents.set(edge.child_id, [
      ...(parents.get(edge.child_id) ?? []),
      edge.parent_id,
    ]);
    children.set(edge.parent_id, [
      ...(children.get(edge.parent_id) ?? []),
      edge.child_id,
    ]);
  }
  const onlyOne = (map: Map<string, string[]>, id: string) => {
    const found = map.get(id);
    return found?.length === 1 ? found[0] : undefined;
  };
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const metricRoot = byId.get(start)?.node_kind === "metric";
  const isLink = (id: string) =>
    id !== start &&
    !(metricRoot && byId.get(id)?.node_kind === "metric") &&
    onlyOne(parents, id) !== undefined &&
    onlyOne(children, id) !== undefined;

  // A run starts at a link whose parent is not one; a cycle of links has no
  // start and stays as it is.
  const groupOf = new Map<string, LineageGroup>();
  for (const node of nodes) {
    const parent = onlyOne(parents, node.id);
    if (!isLink(node.id) || (parent !== undefined && isLink(parent))) continue;
    const members: LineageNode[] = [];
    for (
      let next: string | undefined = node.id;
      next !== undefined && isLink(next);
      next = onlyOne(children, next)
    )
      members.push(byId.get(next) as LineageNode);
    const first = members[0];
    const last = members.at(-1);
    if (first === undefined || last === undefined || members.length < 2)
      continue;
    const group: LineageGroup = {
      kind: "group",
      id: `group:${first.id}`,
      members,
      first: first.id,
      last: last.id,
    };
    for (const member of members) groupOf.set(member.id, group);
  }

  const shown: (LineageNode | LineageGroup)[] = [];
  const placed = new Set<LineageGroup>();
  for (const node of nodes) {
    const group = groupOf.get(node.id);
    if (group === undefined) shown.push(node);
    else if (!placed.has(group)) {
      placed.add(group);
      shown.push(group);
    }
  }
  const idOf = (id: string) => groupOf.get(id)?.id ?? id;
  const kept = new Map<string, LineageEdge>();
  for (const edge of inside) {
    const child_id = idOf(edge.child_id);
    const parent_id = idOf(edge.parent_id);
    if (child_id !== parent_id)
      kept.set(`${child_id}>${parent_id}:${edge.edge_type}`, {
        ...edge,
        child_id,
        parent_id,
      });
  }
  return { nodes: shown, edges: [...kept.values()] };
}

/**
 * The marts a metric reads and the raw columns it comes from, at most
 * SUMMARY_LIMIT of each, nearest first.
 */
export async function lineageSummary(
  db: Queryable,
  allowed: CatalogVisibility,
  metric: string,
): Promise<{ marts: NodeRow[]; root_columns: NodeRow[]; truncated: boolean }> {
  const { rows } = await db.query<NodeRow>(LINEAGE_STATEMENTS.summary, [
    ...allowed,
    metric,
    SUMMARY_DEPTH,
    SUMMARY_LIMIT + 1,
  ]);
  const marts = rows.filter((row) => row.kind === "dbt_model");
  const roots = rows.filter((row) => row.kind === "raw_column");
  return {
    marts: marts.slice(0, SUMMARY_LIMIT),
    root_columns: roots.slice(0, SUMMARY_LIMIT),
    truncated: marts.length > SUMMARY_LIMIT || roots.length > SUMMARY_LIMIT,
  };
}
