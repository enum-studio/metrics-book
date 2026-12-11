import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import {
  CatalogGraph,
  catalogGraph,
  forgetCatalogGraph,
  GRAPH_STATEMENT,
  keepCatalogGraphWarm,
  snapshotReader,
} from "./catalog-graph.js";
import { KEPT_STATEMENTS } from "./catalog.js";
import type { Queryable } from "./freshness.js";

// The kept graph is shared by every reader of the process, so these cases
// commit catalog rows of their own and remove them after. They run in the
// serial project: other files read whole catalog tables.
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const prefix = `kg${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const node = (name: string) => `dbt_model:${prefix}_${name}`;

async function commit(text: string, values: unknown[] = []) {
  await migrator.query(text, values);
}
const add = (name: string) =>
  commit(
    "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'dbt_model', 'mart', $2, '{}')",
    [node(name), name],
  );

/** The graph a read-only request snapshot is served, as the catalog reads. */
async function read(): Promise<CatalogGraph> {
  const client = await api.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    return await catalogGraph(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}
const has = (graph: CatalogGraph, name: string) => graph.byId.has(node(name));

beforeEach(() => {
  forgetCatalogGraph();
});
afterEach(() =>
  commit("delete from catalog_node where id like $1", [
    `dbt_model:${prefix}_%`,
  ]),
);
afterAll(() => Promise.all([migrator.end(), api.end()]));

it("serves one kept graph while nothing changes, and a new one after a commit", async () => {
  await add("first");
  const first = await read();
  expect(has(first, "first")).toBe(true);
  expect(await read()).toBe(first);
  await add("second");
  const second = await read();
  expect(second).not.toBe(first);
  expect(has(second, "second")).toBe(true);
  await commit("delete from catalog_node where id = $1", [node("first")]);
  expect(has(await read(), "first")).toBe(false);
});

it("never serves another reader rows a transaction has not committed", async () => {
  await add("base");
  const kept = await read();
  const writer = await migrator.connect();
  try {
    await writer.query("begin");
    await writer.query(
      "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'dbt_model', 'mart', 'pending', '{}')",
      [node("pending")],
    );
    // The writer sees its own change, so its mark fails and it reads its own graph.
    const own = await catalogGraph(writer);
    expect(has(own, "pending")).toBe(true);
    // Nobody else is served it, before or after the writer read it.
    const other = await read();
    expect(other).toBe(kept);
    expect(has(other, "pending")).toBe(false);
    await writer.query("rollback");
  } finally {
    writer.release();
  }
  // A rolled-back change leaves no record, and the kept graph holds.
  const after = await read();
  expect(after).toBe(kept);
  expect(has(after, "pending")).toBe(false);
});

it("keeps no graph read by a transaction that has written anything", async () => {
  await add("base");
  const writer = await api.connect();
  try {
    await writer.query("begin");
    // A transaction id is assigned by its first write; this asks for one directly.
    await writer.query("select pg_current_xact_id()");
    const own = await catalogGraph(writer);
    expect(has(own, "base")).toBe(true);
    const other = await read();
    expect(other).not.toBe(own);
    expect(await read()).toBe(other);
  } finally {
    await writer.query("rollback");
    writer.release();
  }
});

it("reads the graph again after a fold rewrites the horizon", async () => {
  await add("base");
  const kept = await read();
  // A fold, as one write in 64 runs it, makes every earlier mark stale.
  await commit("select public.change_record_compact('catalog')");
  const after = await read();
  expect(after).not.toBe(kept);
  expect(has(after, "base")).toBe(true);
});

it("never serves a reader a graph newer than its own snapshot", async () => {
  await add("base");
  await read();
  const reader = await api.connect();
  try {
    await reader.query("begin isolation level repeatable read read only");
    // The reader's snapshot is taken by its first statement.
    await reader.query("select 1");
    await add("late");
    const kept = await read();
    expect(has(kept, "late")).toBe(true);
    // The kept graph's mark still holds in the reader's snapshot, which
    // cannot see the change; it reads its own graph instead.
    const own = await catalogGraph(reader);
    expect(own).not.toBe(kept);
    expect(has(own, "late")).toBe(false);
    expect(has(own, "base")).toBe(true);
  } finally {
    await reader.query("rollback");
    reader.release();
  }
  // Its own graph was not kept.
  expect(has(await read(), "late")).toBe(true);
});

it("never serves a reader a change that committed out of id order after its snapshot", async () => {
  await add("base");
  await read();
  const first = await migrator.connect();
  const second = await migrator.connect();
  const reader = await api.connect();
  const insert = (client: pg.PoolClient, name: string) =>
    client.query(
      "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'dbt_model', 'mart', $2, '{}')",
      [node(name), name],
    );
  try {
    // The first writer takes the lower transaction id, the second commits first.
    await first.query("begin");
    await insert(first, "early");
    await second.query("begin");
    await insert(second, "quick");
    await second.query("commit");
    await reader.query("begin isolation level repeatable read read only");
    await reader.query("select 1");
    await first.query("commit");
    const kept = await read();
    expect(has(kept, "early")).toBe(true);
    // The reader sees the second writer's newer id, yet not the first's change.
    const own = await catalogGraph(reader);
    expect(own).not.toBe(kept);
    expect(has(own, "quick")).toBe(true);
    expect(has(own, "early")).toBe(false);
  } finally {
    await reader.query("rollback");
    for (const client of [reader, second, first]) client.release();
  }
});

const NAMED = "select name from catalog_node where id = $1";
const kept = new Set([NAMED]);

/** A snapshot reader as the catalog opens one, and how often it reached Postgres for NAMED. */
async function named(
  client: pg.PoolClient,
  id: string,
): Promise<{ name: string | undefined; reads: number; frozen: boolean }> {
  let reads = 0;
  const counted: Queryable = {
    query: (text, values) => {
      if (text === NAMED) reads++;
      return client.query(text, values);
    },
  };
  const { rows } = await snapshotReader(counted, kept).query<{ name: string }>(
    NAMED,
    [id],
  );
  return {
    name: rows[0]?.name,
    reads,
    frozen: rows.length > 0 && Object.isFrozen(rows[0]),
  };
}
async function snapshotNamed(id: string) {
  const client = await api.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    return await named(client, id);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

it("answers a kept statement once per graph and parameters, and anew after a commit", async () => {
  await add("one");
  await add("two");
  expect(await snapshotNamed(node("one"))).toEqual({
    name: "one",
    reads: 1,
    frozen: true,
  });
  // Another reader is answered from the kept rows, for these parameters only.
  expect(await snapshotNamed(node("one"))).toEqual({
    name: "one",
    reads: 0,
    frozen: true,
  });
  expect((await snapshotNamed(node("two"))).reads).toBe(1);
  await commit("update catalog_node set name = 'renamed' where id = $1", [
    node("one"),
  ]);
  expect(await snapshotNamed(node("one"))).toEqual({
    name: "renamed",
    reads: 1,
    frozen: true,
  });
});

it("never answers a reader from kept rows newer than its snapshot", async () => {
  await add("old");
  await snapshotNamed(node("old"));
  const reader = await api.connect();
  try {
    await reader.query("begin isolation level repeatable read read only");
    await reader.query("select 1");
    await commit("update catalog_node set name = 'new' where id = $1", [
      node("old"),
    ]);
    // A later reader keeps the new rows.
    expect((await snapshotNamed(node("old"))).name).toBe("new");
    // The earlier snapshot reads its own.
    expect(await named(reader, node("old"))).toEqual({
      name: "old",
      reads: 1,
      frozen: true,
    });
  } finally {
    await reader.query("rollback");
    reader.release();
  }
  expect((await snapshotNamed(node("old"))).name).toBe("new");
});

it("keeps only statements that read the catalog's own tables", () => {
  // Every table a kept statement reads is catalog_node or catalog_edge, whose
  // writes the catalog change record follows; the rest are its own names.
  const own = new Set([
    "catalog_node",
    "catalog_edge",
    "diagrams",
    "listed",
    "unnest",
    "jsonb_array_elements_text",
    "lateral",
  ]);
  const read = [...KEPT_STATEMENTS].flatMap((text) =>
    [...text.matchAll(/\b(?:from|join)\s+([a-z_][a-z0-9_.]*)/giu)].map(
      (match) => match[1]?.toLowerCase() ?? "",
    ),
  );
  expect(read.length).toBeGreaterThan(20);
  expect(read.filter((table) => !own.has(table))).toEqual([]);
  // Nor anything else a row could depend on: the clock, the session, the
  // role, a setting, chance, or a table joined by a comma.
  const outside =
    /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|localtime|localtimestamp|current_date|current_time|current_timestamp|current_user|session_user|current_role|current_setting|current_schema|random|gen_random_uuid|txid_\w+|pg_\w+|inet_\w+)\b|\bfrom\s+[a-z_][a-z0-9_.]*(\s+[a-z_]+)?\s*,/giu;
  expect(
    [...KEPT_STATEMENTS].flatMap((text) =>
      [...text.matchAll(outside)].map((match) => match[0]),
    ),
  ).toEqual([]);
});

it("keeps statement rows within their byte budget, whatever keys a caller picks", async () => {
  const graph = new CatalogGraph([], []);
  // A caller walking offsets: 200 distinct pages of about 1 MiB each.
  const page = Array.from({ length: 512 }, (_, row) => ({
    id: `model:${String(row)}`,
    description: "x".repeat(2_000),
  }));
  for (let offset = 0; offset < 200; offset++)
    await graph.rows("pages", [offset], () =>
      Promise.resolve({
        command: "SELECT",
        oid: 0,
        fields: [],
        rowCount: page.length,
        rows: page.map((row) => ({ ...row })),
      }),
    );
  await new Promise((resolve) => setImmediate(resolve));
  expect(graph.keptStatementBytes).toBeGreaterThan(8 * 2 ** 20);
  expect(graph.keptStatementBytes).toBeLessThanOrEqual(16 * 2 ** 20);
});

it("keeps the graph loaded after a commit, so the next reader reads none of it", async () => {
  let kept = 0;
  const pool = {
    connect: async () => {
      const client = await api.connect();
      return {
        query: (text: string, values?: unknown[]) => {
          if (text === GRAPH_STATEMENT) kept++;
          return client.query(text, values);
        },
        release: (error?: Error | boolean) => {
          client.release(error);
        },
      };
    },
  };
  const failed = vi.fn();
  const keeper = keepCatalogGraphWarm(pool, failed, 20);
  try {
    await keeper.ready;
    expect(kept).toBe(1);
    await add("synced");
    await vi.waitFor(() => {
      expect(kept).toBe(2);
    });
    // A reader is served the graph the keeper read, the commit included.
    const client = await api.connect();
    let read = 0;
    try {
      await client.query("begin isolation level repeatable read read only");
      const graph = await catalogGraph({
        query: (text: string, values?: unknown[]) => {
          if (text === GRAPH_STATEMENT) read++;
          return client.query(text, values);
        },
      });
      expect(has(graph, "synced")).toBe(true);
    } finally {
      await client.query("rollback");
      client.release();
    }
    expect(read).toBe(0);
    expect(failed).not.toHaveBeenCalled();
  } finally {
    await keeper.stop();
  }
  // Stopped, it reads nothing more.
  const after = kept;
  await add("later");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(kept).toBe(after);
});

it("waits longer after each failed check, and a failing report stops nothing", async () => {
  const at: number[] = [];
  const broken = {
    connect: () => {
      at.push(performance.now());
      return Promise.reject(new Error("no database"));
    },
  };
  const keeper = keepCatalogGraphWarm(
    broken,
    () => {
      throw new Error("the report failed too");
    },
    20,
  );
  await keeper.ready;
  await vi.waitFor(
    () => {
      expect(at.length).toBeGreaterThanOrEqual(4);
    },
    { timeout: 10_000 },
  );
  await keeper.stop();
  // Each wait is at least double the last: 40, 80, 160 ms. A busy machine
  // only makes a wait longer.
  for (let index = 1; index < at.length; index++)
    expect((at[index] ?? 0) - (at[index - 1] ?? 0)).toBeGreaterThanOrEqual(
      20 * 2 ** index - 2,
    );
  const stopped = at.length;
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(at.length).toBe(stopped);
});
