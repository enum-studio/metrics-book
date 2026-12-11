import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { checkChanges, type ChangeMark } from "./change-marks.js";
import { readSnapshot } from "./read-snapshot.js";

// The placement cache serves a kept tag catalog while its mark holds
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
const mark = async () => (await checkChanges(api, "catalog")).mark;
const holds = async (earlier: ChangeMark) =>
  (await checkChanges(api, earlier.domain, earlier)).unchanged;

it("records every statement kind of every table the tag catalog reads", async () => {
  // tgtype: 4 insert, 8 delete, 16 update, 32 truncate; no row (1) or before (2) bit.
  const triggers = await migrator.query<{
    table: string;
    type: number;
    enabled: string;
    definition: string;
    definer: boolean;
    config: string[];
  }>(
    `select c.relname as table, t.tgtype::int as type, t.tgenabled as enabled,
            pg_get_triggerdef(t.oid) as definition,
            p.prosecdef as definer, p.proconfig as config
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
       join pg_proc p on p.oid = t.tgfoid
      where p.proname = 'change_record_write' and not t.tgisinternal
      order by 1`,
  );
  // Other domains record through the same function (auth, migration 0128);
  // each trigger names one known domain, and the catalog's are exactly these.
  const domain = (definition: string) =>
    /FOR EACH STATEMENT EXECUTE FUNCTION change_record_write\('([a-z_]+)'\)$/.exec(
      definition,
    )?.[1];
  expect(
    triggers.rows.filter(
      (row) => !["auth", "catalog"].includes(domain(row.definition) ?? ""),
    ),
  ).toEqual([]);
  expect(
    triggers.rows.filter((row) => domain(row.definition) === "catalog"),
  ).toEqual(
    TABLES.map((table) => ({
      table,
      type: 4 | 8 | 16 | 32,
      enabled: "O",
      definition: expect.stringMatching(
        /FOR EACH STATEMENT EXECUTE FUNCTION change_record_write\('catalog'\)$/,
      ) as unknown,
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
    })),
  );
});

it("lets the API read the record and no reader or job write or fold it", async () => {
  expect(await holds(await mark())).toBe(true);
  for (const pool of [api, jobs]) {
    for (const statement of [
      "insert into change_record(domain,xid) values ('catalog',pg_current_xact_id())",
      "delete from change_record",
      "update change_horizon set horizon = '0'",
      "delete from change_horizon",
      "select change_record_compact('catalog')",
    ])
      await expect(pool.query(statement)).rejects.toMatchObject({
        code: "42501",
      });
  }
  await expect(
    jobs.query("select horizon from change_horizon"),
  ).rejects.toMatchObject({ code: "42501" });
});

it("goes stale with a committed write of the jobs role and not with a rolled back one", async () => {
  const id = "dbt_column:change_marks_probe.customer";
  const writer = await jobs.connect();
  try {
    const before = await mark();
    await writer.query("begin");
    await insertNode(writer, id);
    await writer.query("rollback");
    expect(await holds(before)).toBe(true);
    await insertNode(writer, id);
    expect(await holds(before)).toBe(false);
    // A statement that matches no row is recorded too: the record counts
    // writing transactions, never rows.
    const inserted = await mark();
    await writer.query("delete from catalog_node where id=$1 and false", [id]);
    expect(await holds(inserted)).toBe(false);
  } finally {
    await writer.query("rollback");
    await migrator.query("delete from catalog_node where id=$1", [id]);
    writer.release();
  }
});

it("goes stale when a write running at the mark commits after it", async () => {
  const id = "dbt_column:change_marks_running.customer";
  const writer = await jobs.connect();
  try {
    await writer.query("begin");
    await insertNode(writer, id);
    const during = await mark();
    expect(await holds(during)).toBe(true);
    await writer.query("commit");
    expect(await holds(during)).toBe(false);
  } finally {
    await writer.query("rollback");
    await migrator.query("delete from catalog_node where id=$1", [id]);
    writer.release();
  }
});

it("never makes one catalog writer wait for another", async () => {
  const ids = ["dbt_column:change_marks_a.x", "dbt_column:change_marks_b.x"];
  const [first, second] = [await jobs.connect(), await jobs.connect()];
  try {
    for (const [index, writer] of [first, second].entries()) {
      await writer.query("begin");
      await writer.query("set local lock_timeout = '2s'");
      await insertNode(writer, ids[index] ?? "");
      await writer.query(
        "update catalog_node set attrs = attrs where id = $1",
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
      "select exists(select from change_record where domain='catalog' and xid = pg_current_xact_id()) as recorded",
    );
    expect(own.rows[0]?.recorded).toBe(true);
  } finally {
    await writer.query("rollback");
    writer.release();
  }
});

it("folds one domain without waiting, making its earlier marks stale and leaving other domains alone", async () => {
  // A second domain of this test's own, recorded by hand as a trigger would.
  await migrator.query(
    "insert into change_horizon(domain) values ('marks_probe') on conflict do nothing",
  );
  await migrator.query(
    "insert into change_record(domain,xid) values ('marks_probe',pg_current_xact_id())",
  );
  try {
    const before = await mark();
    const other = (await checkChanges(api, "marks_probe" as "catalog")).mark;
    const folding = await migrator.connect();
    try {
      await folding.query("begin");
      const first = await folding.query<{ folded: boolean }>(
        "select change_record_compact('catalog') as folded",
      );
      expect(first.rows[0]?.folded).toBe(true);
      // A second fold while the first holds the horizon returns at once.
      const second = await migrator.query<{ folded: boolean }>(
        "select change_record_compact('catalog') as folded",
      );
      expect(second.rows[0]?.folded).toBe(false);
      await folding.query("commit");
    } finally {
      await folding.query("rollback");
      folding.release();
    }
    const left = await migrator.query<{ below: boolean; probe: boolean }>(
      `select exists(select from change_record r join change_horizon h using (domain)
                      where r.xid < h.horizon) as below,
              exists(select from change_record where domain='marks_probe') as probe`,
    );
    expect(left.rows[0]).toEqual({ below: false, probe: true });
    expect(await holds(before)).toBe(false);
    expect(await holds(other)).toBe(true);
  } finally {
    await migrator.query(
      "delete from change_record where domain='marks_probe'",
    );
    await migrator.query(
      "delete from change_horizon where domain='marks_probe'",
    );
  }
});

it("makes earlier marks stale with every fold, even one that leaves the horizon value as it was", async () => {
  // After a restore into a new cluster the restored horizon is ahead of this
  // cluster's transaction ids, so a fold deletes records without raising it.
  // It must still write the row anew, or a mark would hold past a deleted
  // record of a change it never saw.
  const ahead = await migrator.query<{ horizon: string }>(
    `update change_horizon
        set horizon = ((pg_current_xact_id()::text::bigint + 1000000000)::text)::xid8
      where domain = 'catalog' returning horizon::text`,
  );
  try {
    const before = await mark();
    const folded = await migrator.query<{ folded: boolean }>(
      "select change_record_compact('catalog') as folded",
    );
    expect(folded.rows[0]?.folded).toBe(true);
    const after = await migrator.query<{ horizon: string }>(
      "select horizon::text from change_horizon where domain = 'catalog'",
    );
    expect(after.rows[0]?.horizon).toBe(ahead.rows[0]?.horizon);
    expect(await holds(before)).toBe(false);
  } finally {
    await migrator.query(
      "update change_horizon set horizon = pg_snapshot_xmin(pg_current_snapshot()) where domain = 'catalog'",
    );
  }
});

it("lets a repeatable read writer keep its write when another fold committed after its snapshot", async () => {
  const id = "dbt_column:change_marks_rr.customer";
  const writer = await migrator.connect();
  try {
    await writer.query("begin isolation level repeatable read");
    await writer.query("select 1");
    await migrator.query("select change_record_compact('catalog')");
    // The horizon row changed after this snapshot: a fold here cannot take
    // it, and must give up rather than fail the write.
    const folded = await writer.query<{ folded: boolean }>(
      "select change_record_compact('catalog') as folded",
    );
    expect(folded.rows[0]?.folded).toBe(false);
    await insertNode(writer, id);
    await writer.query("commit");
  } finally {
    await writer.query("rollback");
    await migrator.query("delete from catalog_node where id=$1", [id]);
    writer.release();
  }
});

it("never holds a mark taken before a restore wrote the horizon anew, or once the horizon is gone", async () => {
  const before = await mark();
  // A restore loads the row anew: its horizon may equal one a running API
  // already read, but its xmin cannot.
  await migrator.query(
    "update change_horizon set horizon = horizon where domain='catalog'",
  );
  expect(await holds(before)).toBe(false);
  await migrator.query(
    "insert into change_horizon(domain) values ('marks_gone') on conflict do nothing",
  );
  const gone = (await checkChanges(api, "marks_gone" as "catalog")).mark;
  expect(await holds(gone)).toBe(true);
  await migrator.query("delete from change_horizon where domain='marks_gone'");
  expect(await holds(gone)).toBe(false);
  const missing = await checkChanges(api, "marks_gone" as "catalog");
  expect(missing.mark.horizon).toBe("");
  expect(
    (await checkChanges(api, "marks_gone" as "catalog", missing.mark))
      .unchanged,
  ).toBe(false);
});

it("refuses to check a mark against another domain", async () => {
  const other = { ...(await mark()), domain: "auth" } as unknown as ChangeMark;
  await expect(checkChanges(api, "catalog", other)).rejects.toThrow(
    "its own domain",
  );
});

it("marks the same snapshot as the catalog rows read beside it", async () => {
  const id = "dbt_column:change_marks_snapshot.customer";
  try {
    const seen = await readSnapshot(api, async (db) => {
      const taken = (await checkChanges(db, "catalog")).mark;
      await insertNode(migrator, id);
      const node = await db.query("select from catalog_node where id=$1", [id]);
      return { taken, rows: node.rowCount };
    });
    expect(seen.rows).toBe(0);
    expect(await holds(seen.taken)).toBe(false);
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [id]);
  }
});
