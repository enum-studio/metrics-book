import { checkChanges, type ChangeMark } from "./change-marks.js";
import type { Queryable } from "./freshness.js";
import type { CatalogVisibility } from "./visibility.js";

/**
 * The catalog graph a reader's visibility is decided over, kept in memory
 * while its change mark holds: every node's kind, names, datasets and the few
 * attrs visibility and freshness read, and every edge. A request asks
 * Postgres one question, whether the graph changed, and walks it here.
 *
 * Who may see what is still decided per request: the datasets and reports in
 * a CatalogVisibility come from Cerbos for that request, and the graph only
 * applies them. Answers built from one visibility are kept beside the graph
 * under that exact visibility, so two readers share an answer only when
 * Cerbos gave them the same datasets and reports.
 */
export type GraphNode = {
  id: string;
  kind: string;
  layer: string;
  name: string;
  label: string | null;
  dataset: string | null;
  datasets: readonly string[];
  hidden: boolean;
  /** attrs->>'freshness_run_id', as text. */
  run: string | null;
  /** The freshness keys of attrs, nulls stripped. */
  evidence: Record<string, unknown>;
  /** attrs->'row_scoped' exactly: only JSON false clears a dataset. */
  rowScoped: unknown;
};
export type GraphEdge = {
  child: string;
  parent: string;
  level: string;
  type: string;
};

export const GRAPH_STATEMENT = `select
  coalesce((select json_agg(json_build_array(
      id, kind, layer, name, label, dataset, datasets,
      attrs @> '{"hidden": true}'::jsonb,
      attrs->>'freshness_run_id',
      jsonb_strip_nulls(jsonb_build_object(
        'freshness_run_id', attrs->'freshness_run_id',
        'transformed_at', attrs->'transformed_at',
        'ingested_at', attrs->'ingested_at',
        'freshness_inputs_incomplete', attrs->'freshness_inputs_incomplete')),
      attrs->'row_scoped'))
    from catalog_node), '[]') as nodes,
  coalesce((select json_agg(json_build_array(child_id, parent_id, level, edge_type))
    from catalog_edge), '[]') as edges,
  pg_current_xact_id_if_assigned() is null as kept,
  (select max(xid)::text from change_record where domain = 'catalog') as newest,
  (select horizon::text from change_horizon where domain = 'catalog') as horizon,
  current_database() as database`;

type Row = [
  string,
  string,
  string,
  string,
  string | null,
  string | null,
  string[],
  boolean,
  string | null,
  Record<string, unknown>,
  unknown,
];

/** Answers kept per graph, one per visibility; the oldest goes first. */
const KEPT_ANSWERS = 64;

export class CatalogGraph {
  readonly nodes: readonly GraphNode[];
  readonly byId: ReadonlyMap<string, GraphNode>;
  readonly edges: readonly GraphEdge[];
  /** Edges by child, and by parent. */
  readonly up: ReadonlyMap<string, readonly GraphEdge[]>;
  readonly down: ReadonlyMap<string, readonly GraphEdge[]>;
  private readonly answers = new Map<string, unknown>();

  constructor(nodes: GraphNode[], edges: GraphEdge[]) {
    this.nodes = nodes;
    this.byId = new Map(nodes.map((node) => [node.id, node]));
    this.edges = edges;
    const up = new Map<string, GraphEdge[]>();
    const down = new Map<string, GraphEdge[]>();
    const add = (
      map: Map<string, GraphEdge[]>,
      key: string,
      edge: GraphEdge,
    ) => {
      const list = map.get(key);
      if (list === undefined) map.set(key, [edge]);
      else list.push(edge);
    };
    for (const edge of edges) {
      add(up, edge.child, edge);
      add(down, edge.parent, edge);
    }
    this.up = up;
    this.down = down;
  }

  /** The answer `build` gives for this graph under `key`, built once. */
  kept<T>(key: string, build: () => T): T {
    if (this.answers.has(key)) return this.answers.get(key) as T;
    const answer = build();
    if (this.answers.size >= KEPT_ANSWERS) {
      const oldest = this.answers.keys().next();
      if (!oldest.done) this.answers.delete(oldest.value);
    }
    this.answers.set(key, answer);
    return answer;
  }

  /** The nodes a visibility shows, by the catalog's one visibility rule. */
  visible(allowed: CatalogVisibility): readonly GraphNode[] {
    return this.kept(`visible\u0000${visibilityKey(allowed)}`, () => {
      const datasets = new Set(allowed[0]);
      const reports = new Set(allowed[1]);
      return this.nodes.filter((node) => shows(node, datasets, reports));
    });
  }
}

/** A key that names exactly one visibility. */
export function visibilityKey([datasets, reports]: CatalogVisibility): string {
  return JSON.stringify([[...datasets].sort(), [...reports].sort()]);
}

/**
 * The visibility rule every catalog statement repeats in SQL:
 *
 *   (datasets && $1 or (kind = 'term' and datasets = '{}') or id like 'template:%')
 *   and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1)
 *        or id like 'template:%')
 *   and not (kind = 'report' and id <> all($2))
 *
 * catalog-graph_security_test.ts holds it to the SQL on every fixture node.
 */
export function shows(
  node: Pick<GraphNode, "id" | "kind" | "dataset" | "datasets">,
  datasets: ReadonlySet<string>,
  reports: ReadonlySet<string>,
): boolean {
  const template = node.id.startsWith("template:");
  const reached =
    node.datasets.some((name) => datasets.has(name)) ||
    (node.kind === "term" && node.datasets.length === 0) ||
    template;
  const owned =
    !["metric", "dataset", "relationship"].includes(node.kind) ||
    (node.dataset !== null && datasets.has(node.dataset)) ||
    template;
  return reached && owned && !(node.kind === "report" && !reports.has(node.id));
}

type Loaded = {
  graph: CatalogGraph;
  kept: boolean;
  /** The newest catalog change the graph holds, null once folded away. */
  newest: string | null;
  /** Every change below it was folded away, and the graph holds it. */
  horizon: string | null;
  database: string;
};

async function loadGraph(db: Queryable): Promise<Loaded> {
  const { rows } = await db.query<{
    nodes: Row[];
    edges: [string, string, string, string][];
    kept: boolean;
    newest: string | null;
    horizon: string | null;
    database: string;
  }>(GRAPH_STATEMENT);
  const [row] = rows;
  if (row === undefined) throw new Error("the catalog graph read no row");
  return {
    graph: new CatalogGraph(
      row.nodes.map(
        ([
          id,
          kind,
          layer,
          name,
          label,
          dataset,
          datasets,
          hidden,
          run,
          evidence,
          rowScoped,
        ]) => ({
          id,
          kind,
          layer,
          name,
          label,
          dataset,
          datasets,
          hidden,
          run,
          evidence,
          rowScoped,
        }),
      ),
      row.edges.map(([child, parent, level, type]) => ({
        child,
        parent,
        level,
        type,
      })),
    ),
    kept: row.kept,
    newest: row.newest,
    horizon: row.horizon,
    database: row.database,
  };
}

let held: (Omit<Loaded, "kept"> & { mark: ChangeMark }) | undefined;

/**
 * The catalog graph as `db` sees it. The process keeps one graph, read in a
 * transaction that wrote nothing, and serves it while its change mark holds
 * (docs/decisions/change_marks.md) to a reader of the same database whose
 * snapshot sees every change the graph holds.
 *
 * A transaction that wrote to the catalog sees its own change record, so the
 * mark fails for it and it reads its own graph. A graph read by a transaction
 * that has written anything is never kept, so no other reader is served rows
 * that are not committed. A reader whose snapshot began before the kept
 * graph's newest change reads its own graph and keeps nothing, so no reader
 * is served a catalog newer than the rows its other statements see.
 */
export async function catalogGraph(db: Queryable): Promise<CatalogGraph> {
  const current = held;
  const { mark, unchanged } = await checkChanges(db, "catalog", current?.mark);
  if (current !== undefined && unchanged) {
    const { rows } = await db.query<{ sees: boolean }>(
      // A folded change has no record left to test, so the reader's
      // snapshot must also have begun after every transaction below the
      // horizon ended.
      `select current_database() = $1
          and ($2::xid8 is null or pg_visible_in_snapshot($2::xid8, pg_current_snapshot()))
          and coalesce($3::xid8 <= pg_snapshot_xmin(pg_current_snapshot()), false) as sees`,
      [current.database, current.newest, current.horizon],
    );
    if (rows[0]?.sees === true) return current.graph;
    return (await loadGraph(db)).graph;
  }
  // The mark is taken before the graph is read, in the same transaction:
  // whatever the graph shows, a change it missed makes the mark fail.
  const loaded = await loadGraph(db);
  if (loaded.kept && held === current)
    held = {
      mark,
      graph: loaded.graph,
      newest: loaded.newest,
      horizon: loaded.horizon,
      database: loaded.database,
    };
  return loaded.graph;
}

/** Forget the kept graph; for tests that compare a cold read. */
export function forgetCatalogGraph(): void {
  held = undefined;
}
