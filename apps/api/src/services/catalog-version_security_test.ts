import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { catalogMark, catalogUnchanged } from "./catalog-version.js";
import { readSnapshot } from "./read-snapshot.js";

// The placement cache serves a kept tag catalog while its mark is unchanged
// (query-masking.ts). A write that changed the catalog without a record would
// keep serving the old tags: masks lifted, denials missed.
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
afterAll(() => Promise.all([migrator.end(), api.end(), jobs.end()]));

const TABLES = [
  "catalog_edge",
  "catalog_node",
  "policy_tag_lineage",
  "policy_tag_lineage_column",
  "policy_tag_lineage_flag",
];
const insertNode = (db: pg.Pool | pg.PoolClient, id: string) =>
  db.query(
    "insert into catalog_node(id,kind,layer,name,attrs) values ($1,'dbt_column','mart','customer','{}')",
    [id],
  );
const mark = () => readSnapshot(api, catalogMark);

it("records every statement kind of every table the tag catalog reads", async () => {
  // tgtype: 4 insert, 8 delete, 16 update, 32 truncate; no row (1) or before (2) bit.
  const triggers = await migrator.query<{
    table: string;
    type: number;
    enabled: string;
    definer: boolean;
    config: string[];
  }>(
    `select c.relname as table, t.tgtype::int as type, t.tgenabled as enabled,
            p.prosecdef as definer, p.proconfig as config
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
       join pg_proc p on p.oid = t.tgfoid
      where p.proname = 'catalog_write_record' and not t.tgisinternal
      order by 1`,
  );
  expect(triggers.rows).toEqual(
    TABLES.map((table) => ({
      table,
      type: 4 | 8 | 16 | 32,
      enabled: "O",
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
    })),
  );
});

it("lets the API read the record and no reader or job write or fold it", async () => {
  expect(await catalogUnchanged(api, await mark())).toBe(true);
  for (const pool of [api, jobs]) {
    for (const statement of [
      "insert into catalog_write(xid) values (pg_current_xact_id())",
      "delete from catalog_write",
      "update catalog_horizon set horizon = '0'",
      "select catalog_write_compact()",
    ])
      await expect(pool.query(statement)).rejects.toMatchObject({
        code: "42501",
      });
  }
  await expect(
    jobs.query("select horizon from catalog_horizon"),
  ).rejects.toMatchObject({ code: "42501" });
});

it("goes stale with a committed write of the jobs role and not with a rolled back one", async () => {
  const id = "dbt_column:catalog_version_probe.customer";
  const writer = await jobs.connect();
  try {
    const before = await mark();
    await writer.query("begin");
    await insertNode(writer, id);
    await writer.query("rollback");
    expect(await catalogUnchanged(api, before)).toBe(true);
    await insertNode(writer, id);
    expect(await catalogUnchanged(api, before)).toBe(false);
    // A statement that matches no row is recorded too: the record counts
    // writing transactions, never rows.
    const inserted = await mark();
    await writer.query("delete from catalog_node where id=$1 and false", [id]);
    expect(await catalogUnchanged(api, inserted)).toBe(false);
  } finally {
    await writer.query("rollback");
    await migrator.query("delete from catalog_node where id=$1", [id]);
    writer.release();
  }
});

it("goes stale when a write running at the mark commits after it", async () => {
  const id = "dbt_column:catalog_version_running.customer";
  const writer = await jobs.connect();
  try {
    await writer.query("begin");
    await insertNode(writer, id);
    const during = await mark();
    expect(await catalogUnchanged(api, during)).toBe(true);
    await writer.query("commit");
    expect(await catalogUnchanged(api, during)).toBe(false);
  } finally {
    await writer.query("rollback");
    await migrator.query("delete from catalog_node where id=$1", [id]);
    writer.release();
  }
});

it("never makes one catalog writer wait for another", async () => {
  const ids = [
    "dbt_column:catalog_version_a.x",
    "dbt_column:catalog_version_b.x",
  ];
  const [first, second] = [await jobs.connect(), await jobs.connect()];
  try {
    for (const [index, writer] of [first, second].entries()) {
      await writer.query("begin");
      await writer.query("set local lock_timeout = '2s'");
      await insertNode(writer, ids[index] ?? "");
      await writer.query(
        "insert into policy_tag_lineage_flag(run_id,node_id,tags,detail) select run_id,$1,'[]','{}' from policy_tag_lineage where false",
        [ids[index]],
      );
    }
    // Both open at once, and neither waited for the other.
    await first.query("commit");
    await second.query("commit");
  } finally {
    await first.query("rollback");
    await second.query("rollback");
    first.release();
    second.release();
    await migrator.query("delete from catalog_node where id=any($1)", [ids]);
  }
});

it("records a truncate inside the truncating transaction", async () => {
  const writer = await migrator.connect();
  try {
    await writer.query("begin");
    await writer.query("set local lock_timeout = '2s'");
    await writer.query("truncate policy_tag_lineage_flag");
    const own = await writer.query<{ recorded: boolean }>(
      "select exists(select from catalog_write where xid = pg_current_xact_id()) as recorded",
    );
    expect(own.rows[0]?.recorded).toBe(true);
  } finally {
    await writer.query("rollback");
    writer.release();
  }
});

it("folds the record without waiting and makes every earlier mark stale", async () => {
  const before = await mark();
  const folding = await migrator.connect();
  try {
    await folding.query("begin");
    const first = await folding.query<{ folded: boolean }>(
      "select catalog_write_compact() as folded",
    );
    expect(first.rows[0]?.folded).toBe(true);
    // A second fold while the first holds the horizon returns at once.
    const second = await migrator.query<{ folded: boolean }>(
      "select catalog_write_compact() as folded",
    );
    expect(second.rows[0]?.folded).toBe(false);
    await folding.query("commit");
  } finally {
    await folding.query("rollback");
    folding.release();
  }
  const left = await migrator.query<{ below: boolean }>(
    "select exists(select from catalog_write w, catalog_horizon h where w.xid < h.horizon) as below",
  );
  expect(left.rows[0]?.below).toBe(false);
  const horizon = await migrator.query<{ moved: boolean }>(
    "select h.xmin::text || ':' || h.horizon::text <> $1 as moved from catalog_horizon h",
    [before.horizon],
  );
  expect(horizon.rows[0]?.moved).toBe(true);
  expect(await catalogUnchanged(api, before)).toBe(false);
});

it("never matches a mark taken before a restore wrote the horizon anew", async () => {
  const before = await mark();
  // A restore loads the row anew: its horizon may equal one a running API
  // already read, but its xmin cannot.
  await migrator.query("update catalog_horizon set horizon = horizon where id");
  expect(await catalogUnchanged(api, before)).toBe(false);
});

it("marks the same snapshot as the catalog rows read beside it", async () => {
  const id = "dbt_column:catalog_version_snapshot.customer";
  try {
    const seen = await readSnapshot(api, async (db) => {
      const taken = await catalogMark(db);
      await insertNode(migrator, id);
      const node = await db.query("select from catalog_node where id=$1", [id]);
      return { taken, rows: node.rowCount };
    });
    expect(seen.rows).toBe(0);
    expect(await catalogUnchanged(api, seen.taken)).toBe(false);
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [id]);
  }
});
