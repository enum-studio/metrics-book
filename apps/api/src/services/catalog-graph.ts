import type pg from "pg";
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
  /** Catalog aliases used for reader-scoped search and exact lookup. */
  aliases?: string[];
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
        'read_at', attrs->'read_at',
        'checked_at', attrs->'checked_at',
        'freshness_inputs_incomplete', attrs->'freshness_inputs_incomplete',
        'frozen', attrs->'frozen')),
      attrs->'row_scoped', attrs->'aliases'))
    from catalog_node), '[]') as nodes,
  coalesce((select json_agg(json_build_array(child_id, parent_id, level, edge_type))
    from catalog_edge), '[]') as edges,
  pg_current_xact_id_if_assigned() is null as kept,
  pg_current_snapshot()::text as snapshot,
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
  unknown,
];

/**
 * Answers kept per graph, one per visibility; the oldest goes first. At the
 * larger project's shape one visibility's answers weigh a few MiB, so this
 * bounds them to tens of MiB; projects have a handful of role sets.
 */
const KEPT_ANSWERS = 16;

/**
 * Statement answers kept per graph, keyed by statement and parameters, so by
 * visibility too; the oldest goes first. A caller chooses some parameters, an
 * offset or a name, so the rows are bounded by their size as JSON as well as
 * by count, and an answer larger than the whole budget is not kept.
 */
const KEPT_STATEMENTS = 2048;
// JSON bytes; the parsed rows weigh a few times that on the heap.
const KEPT_STATEMENT_BYTES = 16 * 2 ** 20;

type KeptRows = { rows: readonly pg.QueryResultRow[]; rowCount: number | null };

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const each of Object.values(value)) deepFreeze(each);
  }
  return value;
}

export class CatalogGraph {
  readonly nodes: readonly GraphNode[];
  readonly byId: ReadonlyMap<string, GraphNode>;
  readonly edges: readonly GraphEdge[];
  /** Edges by child, and by parent. */
  readonly up: ReadonlyMap<string, readonly GraphEdge[]>;
  readonly down: ReadonlyMap<string, readonly GraphEdge[]>;
  private readonly answers = new Map<string, unknown>();
  private readonly statements = new Map<
    string,
    { reading: Promise<KeptRows>; bytes: number }
  >();
  private statementBytes = 0;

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

  /**
   * The rows `read` gives for a statement of the catalog's own tables under
   * these exact parameters, read once for this graph. The rows are frozen:
   * every reader shares them. A read that fails is not kept.
   */
  rows(
    text: string,
    values: readonly unknown[],
    read: () => Promise<pg.QueryResult>,
  ): Promise<KeptRows> {
    const key = JSON.stringify([text, values]);
    const found = this.statements.get(key);
    if (found !== undefined) return found.reading;
    const entry = {
      reading: read().then((result) => ({
        rows: deepFreeze(result.rows),
        rowCount: result.rowCount,
      })),
      bytes: 0,
    };
    this.statements.set(key, entry);
    this.evict();
    entry.reading.then(
      (answer) => {
        if (this.statements.get(key) !== entry) return;
        try {
          entry.bytes = JSON.stringify(answer.rows).length;
        } catch {
          // Rows that cannot be measured are not kept.
          this.statements.delete(key);
          return;
        }
        this.statementBytes += entry.bytes;
        this.evict();
      },
      () => {
        if (this.statements.get(key) === entry) this.statements.delete(key);
      },
    );
    return entry.reading;
  }

  /** Drop the oldest kept rows until both bounds hold. */
  private evict(): void {
    for (const [key, entry] of this.statements) {
      if (
        this.statements.size <= KEPT_STATEMENTS &&
        this.statementBytes <= KEPT_STATEMENT_BYTES
      )
        return;
      this.statements.delete(key);
      this.statementBytes -= entry.bytes;
    }
  }

  /** What the kept statement rows weigh, as JSON. */
  get keptStatementBytes(): number {
    return this.statementBytes;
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
  /** The snapshot the graph was read in, by the statement that read it. */
  snapshot: string;
  database: string;
};

async function loadGraph(db: Queryable): Promise<Loaded> {
  const { rows } = await db.query<{
    nodes: Row[];
    edges: [string, string, string, string][];
    kept: boolean;
    snapshot: string;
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
          aliases,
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
          ...(Array.isArray(aliases) && {
            aliases: aliases.filter(
              (alias): alias is string => typeof alias === "string",
            ),
          }),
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
    snapshot: row.snapshot,
    database: row.database,
  };
}

let held: (Omit<Loaded, "kept"> & { mark: ChangeMark }) | undefined;

/**
 * The catalog graph as `db` sees it. The process keeps one graph, read in a
 * transaction that wrote nothing, and serves it while its change mark holds
 * (docs/decisions/change_marks.md) to a reader of the same database whose
 * snapshot holds every transaction the graph's snapshot holds.
 *
 * A transaction that wrote to the catalog sees its own change record, so the
 * mark fails for it and it reads its own graph. A graph read by a transaction
 * that has written anything is never kept, so no other reader is served rows
 * that are not committed. A reader whose snapshot does not hold everything the
 * kept graph's snapshot holds reads its own graph and keeps nothing, so no
 * reader is served a catalog newer than the rows its other statements see.
 */
export async function catalogGraph(db: Queryable): Promise<CatalogGraph> {
  const own = snapshotGraphs.get(db);
  if (own !== undefined) return own();
  return graphFor(db);
}

/** The graph of each snapshot reader, decided once per snapshot. */
const snapshotGraphs = new WeakMap<Queryable, () => Promise<CatalogGraph>>();

/**
 * A reader over `db`, a transaction that holds one snapshot for all its
 * statements. It decides the catalog graph once, on first use, and answers
 * each statement of `kept`, which read only the catalog's tables, from the
 * rows the graph keeps for that statement and its parameters: the same rows
 * the statement gives in any snapshot the graph is served to, since the
 * graph is served only to a reader whose catalog is the graph's
 * (catalogGraph). Other statements go to `db`.
 */
export function snapshotReader(
  db: Queryable,
  kept: ReadonlySet<string>,
): Queryable {
  let graph: Promise<CatalogGraph> | undefined;
  const decided = () => (graph ??= graphFor(db));
  const reader: Queryable = {
    query: async <R extends pg.QueryResultRow>(
      text: string,
      values?: unknown[],
    ): Promise<pg.QueryResult<R>> => {
      if (!kept.has(text)) return db.query<R>(text, values);
      const answer = await (
        await decided()
      ).rows(text, values ?? [], () => db.query(text, values));
      return {
        command: "SELECT",
        oid: 0,
        fields: [],
        rows: answer.rows as R[],
        rowCount: answer.rowCount,
      };
    },
  };
  snapshotGraphs.set(reader, decided);
  return reader;
}

/**
 * Whether `db`'s snapshot holds every transaction `graph`'s snapshot holds,
 * in the same database: it ends no earlier, and nothing the graph saw
 * committed was still running for the reader. Transactions commit out of id
 * order, so comparing one id would not do.
 */
async function sees(
  db: Queryable,
  graph: { snapshot: string; database: string },
): Promise<boolean> {
  const { rows } = await db.query<{ sees: boolean }>(
    `select current_database() = $1
        and pg_snapshot_xmax(pg_current_snapshot()) >= pg_snapshot_xmax($2::pg_snapshot)
        and not exists (
          select from pg_snapshot_xip(pg_current_snapshot()) running(xid)
           where running.xid < pg_snapshot_xmax($2::pg_snapshot)
             and pg_visible_in_snapshot(running.xid, $2::pg_snapshot)) as sees`,
    [graph.database, graph.snapshot],
  );
  return rows[0]?.sees === true;
}

/** The load in flight after a change, which readers that arrive meanwhile share. */
let pending: { mark: ChangeMark; loading: Promise<Loaded> } | undefined;

async function graphFor(db: Queryable): Promise<CatalogGraph> {
  const current = held;
  const { mark, unchanged } = await checkChanges(db, "catalog", current?.mark);
  if (current !== undefined && unchanged) {
    if (await sees(db, current)) return current.graph;
    // An older snapshot reads its own graph, and neither keeps nor shares it.
    return (await loadGraph(db)).graph;
  }
  // Another reader is loading the graph after the change: share its load
  // under the same rule a kept graph is served by.
  const sharing = pending;
  if (sharing !== undefined) {
    const { unchanged: same } = await checkChanges(db, "catalog", sharing.mark);
    if (same) {
      const loaded = await sharing.loading.catch(() => undefined);
      if (loaded?.kept === true && (await sees(db, loaded)))
        return loaded.graph;
    }
  }
  // The mark is taken before the graph is read, in the same transaction:
  // whatever the graph shows, a change it missed makes the mark fail.
  const loading = loadGraph(db);
  const mine = { mark, loading };
  pending = mine;
  let loaded: Loaded;
  try {
    loaded = await loading;
  } finally {
    if (pending === mine) pending = undefined;
  }
  if (loaded.kept && held === current)
    held = {
      mark,
      graph: loaded.graph,
      snapshot: loaded.snapshot,
      database: loaded.database,
    };
  return loaded.graph;
}

/** Forget the kept graph; for tests that compare a cold read. */
export function forgetCatalogGraph(): void {
  held = undefined;
  pending = undefined;
}

/** A pool the graph keeper borrows one client from per check. */
export type GraphKeeperPool = {
  connect(): Promise<Queryable & { release(error?: Error | boolean): void }>;
};

/** How often the keeper asks whether the catalog changed. */
export const GRAPH_KEEPER_MS = 2_000;
/** The longest wait between checks while they keep failing. */
export const GRAPH_KEEPER_BACKOFF_MS = 60_000;

/**
 * Keeps the graph loaded, so a person's request rarely reads it whole: the
 * keeper reads it at start, and again within GRAPH_KEEPER_MS (plus the read
 * itself) of a catalog change such as a catalog sync. A request that comes
 * sooner, or whose snapshot is older than the kept graph, reads its own, as
 * it did before. Each check is a reader like any request's, a read-only
 * snapshot through catalogGraph, so the graph it keeps is kept and served by
 * the same rules. While nothing changed, a check is the change mark and the
 * snapshot check. A failed check is reported, and the wait before the next
 * doubles, up to GRAPH_KEEPER_BACKOFF_MS; requests read the graph meanwhile.
 */
export function keepCatalogGraphWarm(
  pool: GraphKeeperPool,
  failed: (error: unknown) => void,
  everyMs = GRAPH_KEEPER_MS,
): { ready: Promise<void>; stop(): Promise<void> } {
  let stopped = false;
  let wait = everyMs;
  let timer: NodeJS.Timeout | undefined;
  const once = async (): Promise<boolean> => {
    try {
      const client = await pool.connect();
      try {
        await client.query("begin isolation level repeatable read read only");
        await catalogGraph(client);
      } finally {
        await client.query("rollback").then(
          () => {
            client.release();
          },
          (cause: unknown) => {
            client.release(
              cause instanceof Error ? cause : new Error(String(cause)),
            );
          },
        );
      }
      return true;
    } catch (error) {
      try {
        failed(error);
      } catch {
        // A report that fails must not stop the keeper or the process.
      }
      return false;
    }
  };
  // One check at a time: the next is scheduled only once this one ends.
  let running = Promise.resolve();
  const check = () => {
    running = once().then((passed) => {
      wait = passed ? everyMs : Math.min(wait * 2, GRAPH_KEEPER_BACKOFF_MS);
      if (stopped) return;
      timer = setTimeout(check, wait);
      timer.unref();
    });
  };
  check();
  return {
    ready: running,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
