import pg from "pg";
import { afterAll, expect, it, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { readRunsInForce } from "./lineage-flags.js";
import { createPlacementReader } from "./query-masking.js";

const db = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => Promise.all([db.end(), api.end()]));

it("reuses neutral metadata until committed lineage content changes", async () => {
  const { run, drop } = await serveFlaggedRun(
    db,
    {},
    { catalogColumns: false },
  );
  const writer = await db.connect();
  try {
    await writer.query(
      `insert into policy_tag_lineage_column(run_id, node_id, tags, unfit, relation)
      select $1, 'dbt_column:orders.' || n, case when n=1 then '["pii"]'::jsonb else '[]'::jsonb end, '[]', 'booked_orders'
      from generate_series(1,949) as n`,
      [run],
    );
    const placements = createPlacementReader(api);
    const runs = await readRunsInForce(db);
    const read = () => placements("orders", runs);
    const [first, concurrent] = await Promise.all([read(), read()]);
    expect(concurrent).toBe(first);
    expect(first.recorded?.columns.get("orders")?.size).toBe(949);
    expect(await read()).toBe(first);
    expect(first.served.get("booked_orders")).toEqual(new Set(["orders"]));
    expect(first.marts.get("orders")?.get("1")).toEqual(["pii"]);
    const change = () =>
      writer.query(
        `update policy_tag_lineage_column set tags='["new"]', unfit='["new"]', relation='changed' where run_id=$1 and node_id='dbt_column:orders.1'`,
        [run],
      );
    await writer.query("begin");
    await change();
    expect(await read()).toBe(first);
    await writer.query("rollback");
    expect(await read()).toBe(first);
    await change();
    const changed = await read();
    expect(changed.served.get("changed")).toEqual(new Set(["orders"]));
    expect(changed.marts.get("orders")?.get("1")).toEqual(["new"]);
    expect(changed.unfit.get("orders")?.get("1")).toEqual(["new"]);
    await writer.query(
      `insert into policy_tag_lineage_column(run_id,node_id,tags,unfit)
      select $1, 'dbt_column:oversize.' || repeat('x',960) || n, '[]', '[]' from generate_series(1,1100) n`,
      [run],
    );
    // A catalog of over a megabyte is kept: its mark, not its size, says
    // whether it is current.
    const oversize = await read();
    expect(oversize.recorded?.columns.get("oversize")?.size).toBe(1100);
    expect(await read()).toBe(oversize);
    // One past PLACEMENT_CACHE_BYTES is read anew each time.
    await writer.query(
      `insert into policy_tag_lineage_column(run_id,node_id,tags,unfit)
      select $1, 'dbt_column:overbudget.' || repeat('x',960) || n, '[]', '[]' from generate_series(1,4000) n`,
      [run],
    );
    const overbudget = await read();
    expect(overbudget.recorded?.columns.get("overbudget")?.size).toBe(4000);
    expect(await read()).not.toBe(overbudget);
    // And left to its readers: the tag keeper does not read it whole each pass.
    expect(placements.kept()).toEqual([]);
    await writer.query(
      "delete from policy_tag_lineage_column where run_id=$1",
      [run],
    );
    expect((await read()).recorded?.columns.size).toBe(0);
    await writer.query("delete from policy_tag_lineage where run_id=$1", [run]);
    expect((await read()).recorded).toBeNull();
  } finally {
    await writer.query("rollback");
    writer.release();
    await drop();
  }
});

it("observes a truncated or restored column table even when its run stays served", async () => {
  const { run, drop } = await serveFlaggedRun(
    db,
    {},
    {
      catalogColumns: false,
      columns: {
        "dbt_column:orders.customer": { tags: ["pii"], relation: "orders" },
      },
    },
  );
  // This pool owns a session-local copy. TRUNCATE cannot touch another
  // test's lineage. The copy records its writes as the public table's
  // triggers do (change-marks_security_test.ts proves those).
  const isolated = new pg.Pool({
    connectionString: roleUrl("migrator"),
    max: 1,
  });
  try {
    await isolated.query(
      "create temporary table policy_tag_lineage_column as select * from public.policy_tag_lineage_column where run_id=$1",
      [run],
    );
    await isolated.query(
      `create trigger change_record_write after insert or update or delete or truncate
       on pg_temp.policy_tag_lineage_column for each statement execute function public.change_record_write('catalog')`,
    );
    const read = createPlacementReader(isolated);
    const runs = await readRunsInForce(isolated);
    const original = await read("orders", runs);
    expect(original.marts.get("orders")?.get("customer")).toEqual(["pii"]);
    await isolated.query("truncate pg_temp.policy_tag_lineage_column");
    expect((await read("orders", runs)).recorded?.columns.size).toBe(0);
    await isolated.query(
      `insert into pg_temp.policy_tag_lineage_column (run_id,node_id,tags,unfit,relation)
       select run_id,node_id,'["restricted"]','[]',relation from public.policy_tag_lineage_column where run_id=$1`,
      [run],
    );
    expect(
      (await read("orders", runs)).marts.get("orders")?.get("customer"),
    ).toEqual(["restricted"]);
  } finally {
    await isolated.end();
    await drop();
  }
});

it.each(["source", "key"])(
  "keeps a tag moved between sources during an oversized %s read",
  async (limit) => {
    const column = "dbt_column:placement_move.customer";
    const { run, drop } = await serveFlaggedRun(
      db,
      {},
      {
        catalogColumns: false,
        columns: { [column]: { tags: ["pii"] } },
      },
    );
    const writer = await db.connect();
    const reader = new pg.Pool({
      connectionString: roleUrl("api_rw"),
      max: 1,
      application_name: "placement-move",
    });
    try {
      await writer.query(
        "insert into catalog_node(id,kind,layer,name,attrs) values ($1,'dbt_column','mart','customer','{}')",
        [column],
      );
      if (limit === "source")
        await writer.query(
          `insert into policy_tag_lineage_column(run_id,node_id,tags,unfit)
           select $1,'dbt_column:wide.' || repeat('x',960) || n,'[]','[]' from generate_series(1,1100) n`,
          [run],
        );
      const placements = createPlacementReader(reader);
      const runs = await readRunsInForce(reader);
      const read = () =>
        placements(limit === "key" ? "x".repeat(4096) : "orders", runs);
      const tags = (catalog: Awaited<ReturnType<typeof read>>) =>
        catalog.marts.get("placement_move")?.get("customer");
      expect(tags(await read())).toEqual(["pii"]);

      // A committed write makes the next read a miss, which marks the
      // snapshot it reads the catalog in.
      await writer.query("update catalog_node set attrs=attrs where id=$1", [
        column,
      ]);
      // Stop after catalog_node has been read, before the served column is read.
      await writer.query("begin");
      await writer.query(
        "lock table policy_tag_lineage_flag in access exclusive mode",
      );
      const pending = read();
      try {
        await vi.waitFor(async () => {
          const blocked = await writer.query<{ waiting: boolean }>(
            `select exists(select from pg_stat_activity where application_name='placement-move'
             and pg_backend_pid()=any(pg_blocking_pids(pid))) as waiting`,
          );
          expect(blocked.rows[0]?.waiting).toBe(true);
        });
        await writer.query(
          'update catalog_node set attrs=\'{"policy_tags":["pii"]}\' where id=$1',
          [column],
        );
        await writer.query(
          "update policy_tag_lineage_column set tags='[]' where run_id=$1 and node_id=$2",
          [run, column],
        );
        await writer.query("commit");
      } finally {
        await writer.query("rollback");
        await Promise.allSettled([pending]);
      }
      expect(tags(await pending)).toEqual(["pii"]);
      expect(tags(await read())).toEqual(["pii"]);
    } finally {
      await writer.query("rollback");
      await writer.query("delete from catalog_node where id=$1", [column]);
      writer.release();
      await reader.end();
      await drop();
    }
  },
);

it("reads directly within the statement budget when unused tag definitions contain large toasted values", async () => {
  const reader = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    options: "-c statement_timeout=150ms",
  });
  const { drop } = await serveFlaggedRun(
    db,
    {},
    {
      catalogColumns: false,
      columns: { "dbt_column:placement_move.customer": { tags: ["pii"] } },
    },
  );
  try {
    await db.query(
      `insert into catalog_node(id,kind,layer,name,attrs)
       select 'policy_tag:' || name,'policy_tag','semantic',name,
              jsonb_build_object('name',name,'description','Wide','applies_when','Test',
                'examples','[]'::jsonb,'mask','null','aggregates','allowed','unused',repeat('x',2097152))
         from (select 'placement_wide_' || n as name from generate_series(1,32) n) t`,
    );
    const sizes = await db.query<{ compressed: boolean }>(
      "select bool_and(pg_column_compression(attrs) is not null) as compressed from catalog_node where starts_with(id,'policy_tag:placement_wide_')",
    );
    expect(sizes.rows[0]?.compressed).toBe(true);
    const placements = createPlacementReader(reader);
    const runs = await readRunsInForce(reader);
    let checkouts = 0;
    reader.on("acquire", () => {
      checkouts++;
    });
    const result = await placements("orders", runs);
    // A timed-out stamp would abort this snapshot and need another checkout.
    expect(checkouts).toBe(1);
    expect(result.marts.get("placement_move")?.get("customer")).toEqual([
      "pii",
    ]);
    // Definitions no plan uses are not read, so the catalog is kept.
    expect(await placements("orders", runs)).toBe(result);
    // Small toasted values fit even under the codec's worst-case expansion.
    await db.query(
      `delete from catalog_node where starts_with(id,'policy_tag:placement_wide_') and name<>'placement_wide_1'`,
    );
    await db.query(
      `update catalog_node set attrs=jsonb_set(attrs,'{unused}',to_jsonb(repeat('x',8192)))
       where name='placement_wide_1'`,
    );
    const compact = await db.query<{ codec: string }>(
      "select pg_column_compression(attrs) as codec from catalog_node where name='placement_wide_1'",
    );
    expect(compact.rows[0]?.codec).toMatch(/^(pglz|lz4)$/);
    const small = await placements("small", runs);
    expect(await placements("small", runs)).toBe(small);
  } finally {
    await db.query(
      "delete from catalog_node where starts_with(id,'policy_tag:placement_wide_')",
    );
    await reader.end();
    await drop();
  }
});

it("reads current tags in a new snapshot when a validation statement times out", async () => {
  const reader = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    options: "-c lock_timeout=100ms",
  });
  const writer = await db.connect();
  const column = "dbt_column:placement_timeout.customer";
  try {
    await db.query(
      "insert into catalog_node(id,kind,layer,name,attrs) values ($1,'dbt_column','mart','customer','{}')",
      [column],
    );
    const placements = createPlacementReader(reader);
    const runs = { runs: [], stamp: "no served run" };
    const first = await placements("warm", runs);
    expect(first.marts.has("placement_timeout")).toBe(false);
    // The validator needs to open the lineage table. The live reader has no
    // run in force and can answer from the newly committed catalog alone.
    await writer.query("begin");
    await writer.query(
      "lock table policy_tag_lineage_column in access exclusive mode",
    );
    await db.query(
      `update catalog_node set attrs='{"policy_tags":["pii"]}' where id=$1`,
      [column],
    );
    for (const dataset of ["warm", "cold"]) {
      const current = await placements(dataset, runs);
      expect(current.marts.get("placement_timeout")?.get("customer")).toEqual([
        "pii",
      ]);
    }
  } finally {
    await writer.query("rollback");
    writer.release();
    await db.query("delete from catalog_node where id=$1", [column]);
    await reader.end();
  }
});

it("validates catalog fields, both edge kinds, policy definitions and run flags against current rows", async () => {
  const name = "placement_probe";
  const tag = "placement_private";
  const column = `dbt_column:${name}.customer`;
  const dimension = `dimension:${name}.customer`;
  const templateDimension = `template:demo/dimension:${name}.customer`;
  const policy = `policy_tag:${tag}`;
  const model = `model:${name}`;
  const mart = `dbt_model:${name}`;
  const { run, drop } = await serveFlaggedRun(
    db,
    {},
    {
      catalogColumns: false,
      columns: { [column]: { tags: [], relation: name } },
    },
  );
  const reader = createPlacementReader(api);
  try {
    await db.query(
      `insert into catalog_node(id,kind,layer,name,attrs) values
       ($1,'dimension','semantic','customer','{}'),
       ($2,'dbt_column','mart','customer','{}'),
       ($3,'policy_tag','semantic',$6,jsonb_build_object('name',$6::text,'description','Customer','applies_when','At source','examples','[]'::jsonb,'mask','null','aggregates','allowed')),
       ($4,'model','semantic',$7,'{}'), ($5,'dbt_model','mart',$7,'{}')`,
      [dimension, column, policy, model, mart, tag, name],
    );
    const runs = await readRunsInForce(api);
    const read = () => reader(name, runs);
    const first = await read();
    await db.query(
      "update catalog_node set attrs=jsonb_build_object('policy_tags',jsonb_build_array($2::text)) where id=$1",
      [dimension, tag],
    );
    const tagged = await read();
    expect(tagged.fields.get(`${name}.customer`)).toEqual([tag]);
    expect(tagged.digest).not.toBe(first.digest);
    await db.query(
      "insert into catalog_node(id,kind,layer,name,attrs) select $1,kind,layer,name,attrs from catalog_node where id=$2",
      [templateDimension, dimension],
    );
    const beforeTemplateEdge = await read();
    expect(beforeTemplateEdge.marts.get(name)?.get("customer")).toEqual([]);
    await db.query(
      "insert into catalog_edge(child_id,parent_id,level,edge_type) values ($1,$2,'column','reads')",
      [templateDimension, column],
    );
    expect((await read()).marts.get(name)?.get("customer")).toEqual([tag]);
    await db.query("delete from catalog_edge where child_id=$1", [
      templateDimension,
    ]);
    expect((await read()).marts.get(name)?.get("customer")).toEqual([]);
    await db.query(
      "insert into catalog_edge(child_id,parent_id,level,edge_type) values ($1,$2,'column','reads'), ($3,$4,'table','reads')",
      [dimension, column, model, mart],
    );
    const linked = await read();
    expect(linked.marts.get(name)?.get("customer")).toEqual([tag]);
    expect(linked.models.get(name)).toBe(name);
    await db.query(
      `update catalog_node set attrs=attrs || '{"mask":"deny","aggregates":"deny"}' where id=$1`,
      [policy],
    );
    expect((await read()).digest).not.toBe(linked.digest);
    await db.query(
      `insert into policy_tag_lineage_flag(run_id,node_id,tags,detail)
      values ($1,$2,jsonb_build_array($3::text),jsonb_build_object($3::text,jsonb_build_object('code','policy_tags.lineage_untagged','origin','orders.customer','suggestion','Declare the tag.')))`,
      [run, column, tag],
    );
    expect((await read()).lineage.get("customer")).toEqual([
      expect.objectContaining({ tag }),
    ]);
    await db.query(
      "update policy_tag_lineage set declares_tags=false where run_id=$1",
      [run],
    );
    expect((await read()).recorded).toBeNull();
  } finally {
    await db.query("delete from catalog_node where id=any($1::text[])", [
      [dimension, templateDimension, column, policy, model, mart],
    ]);
    await drop();
  }
});

it("validates the tag catalog once per request, and again for the next request or generation", async () => {
  const column = "dbt_column:request_share.customer";
  const { run, drop } = await serveFlaggedRun(
    db,
    {},
    {
      catalogColumns: false,
      columns: { [column]: { tags: ["pii"], relation: "request_share" } },
    },
  );
  const reader = new pg.Pool({ connectionString: roleUrl("api_rw") });
  try {
    // Every validation takes a client: for one statement or a snapshot.
    const statements = { count: 0 };
    reader.on("acquire", () => {
      statements.count += 1;
    });
    const placements = createPlacementReader(reader);
    const runs = await readRunsInForce(db);
    const page = {};
    const tags = (catalog: Awaited<ReturnType<typeof placements>>) =>
      catalog.marts.get("request_share")?.get("customer");

    const first = await placements("request_share", runs, page);
    expect(tags(first)).toEqual(["pii"]);
    const before = statements.count;
    // The request's other queries, concurrent and later, read nothing.
    const shared = await Promise.all([
      placements("request_share", runs, page),
      placements("request_share", runs, page),
    ]);
    expect(shared.every((catalog) => catalog === first)).toBe(true);
    expect(statements.count).toBe(before);

    // A tag change committed during the request: the request keeps the
    // catalog it validated, and the next request sees the change.
    await db.query(
      `update policy_tag_lineage_column set tags='["restricted"]' where run_id=$1 and node_id=$2`,
      [run, column],
    );
    expect(await placements("request_share", runs, page)).toBe(first);
    const next = await placements("request_share", runs, {});
    expect(tags(next)).toEqual(["restricted"]);
    // Without a request, every query validates as before.
    expect(tags(await placements("request_share", runs))).toEqual([
      "restricted",
    ]);

    // Another generation in force within the same request is validated anew.
    const counted = statements.count;
    const published = { ...runs, stamp: `${runs.stamp} published` };
    const republished = await placements("request_share", published, page);
    expect(statements.count).toBeGreaterThan(counted);
    expect(tags(republished)).toEqual(["restricted"]);
    expect(await placements("request_share", runs, page)).toBe(first);

    // A failed validation is never shared: the request's next query reads again.
    const broken = { runs: ["not a uuid"], stamp: "broken" };
    await expect(
      placements("request_share", broken, page),
    ).rejects.toBeDefined();
    const afterFailure = statements.count;
    await expect(
      placements("request_share", broken, page),
    ).rejects.toBeDefined();
    expect(statements.count).toBeGreaterThan(afterFailure);

    // What the tag keeper re-reads: each dataset the cache keeps, once
    // whatever generations it was read under, and never a failed read.
    expect(placements.kept()).toEqual(["request_share"]);

    // A reader sized for two catalogs keeps the two read last.
    const two = createPlacementReader(reader, 2);
    for (const dataset of ["request_share", "orders", "customers"])
      await two(dataset, runs);
    expect(two.kept()).toEqual(["orders", "customers"]);
  } finally {
    await reader.end();
    await drop();
  }
});
