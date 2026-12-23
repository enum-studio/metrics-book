import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import { createLogger } from "../log.js";
import {
  queryTransforms,
  type QueryTransforms,
} from "../semantic/query-input.js";
import { RunnableSql, type CompiledColumn } from "../semantic/runnable-sql.js";
import {
  compiledHere,
  compiledSqlCache,
  compiledSqlKey,
  type KeptSql,
  utcDayOf,
} from "./compiled-sql.js";
import { type RecheckReport, sharedCompiledSql } from "./compiled-sql-store.js";

// A stored compile may run without anfra compiling it again (AGENTS.md rule
// 4), so a row of compiled_sql counts only under a MAC the api alone can
// make. Real Postgres; every "process" is a store with a memory of its own.
// The attacker here writes any row of the table, as the migrator can.

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
afterAll(async () => {
  await pool.end();
  await migrator.end();
});
beforeEach(async () => {
  logs.length = 0;
  await migrator.query("delete from compiled_sql");
});

const DIGEST = "a".repeat(64);
const KEY = Buffer.alloc(32, 7);
const logs: string[] = [];
const logger = createLogger("debug", (line) => logs.push(line));
const COLUMNS: CompiledColumn[] = [
  {
    name: "n",
    fieldName: "order_count",
    modelId: "orders",
    label: "Orders",
    adhoc: false,
    isMeasure: true,
    aggregation: "count",
    semantic_type: "number",
  },
];
// Parsed as every request is before it has a key. Its keys are in an order
// jsonb does not keep.
const INPUT: QueryTransforms = queryTransforms.parse({
  sorts: [],
  filters: [{ values: ["DK", "SE"], operator: "is", field: "orders.country" }],
  dateDrills: [],
  conditions: [],
});

const request = (aql = "explore { measures { order_count } }") => ({
  dataset: "ecommerce_sales",
  aql,
  input: INPUT,
  semanticSourceDigest: DIGEST,
  utcDay: utcDayOf(Date.now()),
});
type Asked = ReturnType<typeof request>;
const compiled = (asked: Asked, sql: string): KeptSql =>
  compiledHere({ sql, run: RunnableSql.fromCompile(asked, sql, COLUMNS) });

function apiProcess(
  options: {
    maskingKey?: Buffer | undefined;
    pool?: pg.Pool;
    version?: () => string;
    amlEngine?: "rust" | "ts";
    sql?: () => string | Promise<string>;
  } = {},
) {
  const compiles: string[] = [];
  const reports: RecheckReport[] = [];
  const store = sharedCompiledSql({
    memory: compiledSqlCache(),
    pool: options.pool ?? pool,
    engine: {
      weekStarts: "monday",
      status: () =>
        Promise.resolve({ ok: true, version: options.version?.() ?? "0.25.1" }),
      compile: async ({ dataset, aql, input }) => {
        compiles.push(aql);
        const sql =
          (await options.sql?.()) ?? "select count(*) as n from fresh";
        return {
          sql,
          sql_hash: "",
          run: RunnableSql.fromCompile({ dataset, aql, input }, sql, COLUMNS),
        };
      },
    },
    catalog: { semanticSourceDigest: DIGEST, fixedCalendarSource: true },
    logger,
    amlEngine: options.amlEngine,
    maskingKey: "maskingKey" in options ? options.maskingKey : KEY,
    rechecked: (report) => {
      reports.push(report);
      return Promise.resolve();
    },
  });
  return { store, compiles, reports };
}

/** A pool whose deletes wait until the test lets them go. */
function lateDeletes() {
  const go = Promise.withResolvers<undefined>();
  const deletes: Promise<pg.QueryResult>[] = [];
  const late = new Proxy(pool, {
    get(target, name) {
      if (name !== "query") return Reflect.get(target, name) as unknown;
      return (text: string, values?: unknown[]) => {
        if (!text.startsWith("delete")) return target.query(text, values);
        const deleted = go.promise.then(() => target.query(text, values));
        deletes.push(deleted);
        return deleted;
      };
    },
  });
  return { late, go, deletes };
}

const SQL = "select count(*) as n from marts.orders";
const count = async () =>
  (
    await migrator.query<{ n: number }>(
      "select count(*)::int as n from compiled_sql",
    )
  ).rows[0]?.n;
const settled = async (rows: number) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await count()) === rows) return;
    await delay(20);
  }
  throw new Error(`expected ${String(rows)} rows`);
};
async function storedRow(asked: Asked = request(), sql = SQL) {
  const key = compiledSqlKey(asked);
  apiProcess().store.set(key, compiled(asked, sql), asked);
  await settled(1);
  return key;
}

describe("a stored compile", () => {
  it("is SQL another process may run, with its columns, for the request it was compiled for", async () => {
    const asked = request();
    const key = await storedRow(asked);
    const held = await apiProcess().store.get(key);
    expect(held).toMatchObject({ sql: SQL, origin: "stored" });
    expect(RunnableSql.is(held?.run)).toBe(true);
    expect(held?.run?.origin).toBe("stored");
    expect(held?.run?.columns).toEqual(COLUMNS);
    expect(held?.run?.compiledFor(asked)).toBe(true);
    expect(held?.run?.compiledFor({ ...asked, dataset: "other" })).toBe(false);
  });

  it.each([
    "update compiled_sql set sql = 'select secret as n from marts.other'",
    "update compiled_sql set sql = sql || ' '",
    "update compiled_sql set columns = replace(columns, 'order_count', 'customer_id')",
    "update compiled_sql set columns = null",
    "update compiled_sql set data_source = 'other'",
    "update compiled_sql set data_source = null",
    "update compiled_sql set dataset = 'ecommerce_profit'",
    "update compiled_sql set aql = aql || ' '",
    "update compiled_sql set input = null",
    `update compiled_sql set input = '{"filters":[]}'::jsonb`,
    "update compiled_sql set semantic_source_digest = repeat('b', 64)",
    "update compiled_sql set utc_day = utc_day + 1",
    "update compiled_sql set mac = null",
    "update compiled_sql set mac = repeat('0', 64)",
    "update compiled_sql set mac = translate(mac, '0123456789abcdef', '123456789abcdef0')",
  ])(
    "after %s is never held, is deleted and says why without its SQL",
    async (change) => {
      const key = await storedRow();
      await migrator.query(change);
      const reader = apiProcess();
      expect(await reader.store.get(key)).toBeUndefined();
      await settled(0);
      // Nor does a second look find it in memory.
      expect(await reader.store.get(key)).toBeUndefined();
      const refusal = logs.filter((line) => line.includes("row refused"));
      expect(refusal.length).toBeGreaterThan(0);
      expect(logs.join("\n")).not.toContain("select");
    },
  );

  it("moved to another key or another compiler is refused there", async () => {
    const asked = request();
    const key = await storedRow(asked);
    const other = request("explore { measures { customer_count } }");
    const target = compiledSqlKey(other);
    await migrator.query("update compiled_sql set key = $1 where key = $2", [
      target,
      key,
    ]);
    expect(await apiProcess().store.get(target)).toBeUndefined();
    await settled(0);
    const again = await storedRow(asked);
    await migrator.query(
      "update compiled_sql set compiler = 'anfra 0.26.0 rust; week monday; columns 2'",
    );
    expect(
      await apiProcess({ version: () => "0.26.0" }).store.get(again),
    ).toBeUndefined();
  });

  it("of one engine is never held under the other, and answers share its stamp", async () => {
    const key = await storedRow();
    const back = apiProcess({ amlEngine: "ts" }).store;
    expect(await back.get(key)).toBeUndefined();
    expect(await apiProcess().store.get(key)).toMatchObject({ sql: SQL });
    // Kept answers are found by this same stamp (ops-runtime.ts).
    expect(await back.compiler()).toBe(
      "anfra 0.25.1 ts; week monday; columns 2",
    );
    expect(await apiProcess().store.compiler()).toBe(
      "anfra 0.25.1 rust; week monday; columns 2",
    );
  });

  it("is stamped with the engine the api's environment names", async () => {
    vi.resetModules();
    vi.stubEnv("ANFRA_AML_ENGINE", "ts");
    try {
      const fresh = await import("./compiled-sql-store.js");
      const store = fresh.sharedCompiledSql({
        memory: compiledSqlCache(),
        pool,
        engine: {
          weekStarts: "monday",
          status: () => Promise.resolve({ ok: true, version: "0.25.1" }),
          compile: () => Promise.reject(new Error("nothing compiles here")),
        },
        catalog: { semanticSourceDigest: DIGEST, fixedCalendarSource: true },
        logger,
        maskingKey: KEY,
      });
      expect(await store.compiler()).toBe(
        "anfra 0.25.1 ts; week monday; columns 2",
      );
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("made under another AUTH_SECRET, or read without one, is never held", async () => {
    const key = await storedRow();
    expect(
      await apiProcess({ maskingKey: undefined }).store.get(key),
    ).toBeUndefined();
    expect(await count()).toBe(1);
    expect(
      await apiProcess({ maskingKey: Buffer.alloc(32, 8) }).store.get(key),
    ).toBeUndefined();
    // The refused row is deleted, before the next test writes the same one.
    await settled(0);
  });

  it("refused and then written again outlives a late delete of the refused one", async () => {
    const asked = request();
    const key = await storedRow(asked);
    await migrator.query("update compiled_sql set sql = 'select 1 as n'");
    const { late, go, deletes } = lateDeletes();
    expect(await apiProcess({ pool: late }).store.get(key)).toBeUndefined();
    expect(deletes).toHaveLength(1);
    // Written again with the same content, so under the same MAC.
    apiProcess().store.set(key, compiled(asked, SQL), asked);
    await vi.waitFor(async () => {
      const { rows } = await migrator.query("select sql from compiled_sql");
      expect(rows).toEqual([{ sql: SQL }]);
    });
    go.resolve(undefined);
    expect((await deletes[0])?.rowCount).toBe(0);
    expect(await apiProcess().store.get(key)).toMatchObject({ sql: SQL });
  });

  it("refused and touched before its delete stays refused on every read, and goes at the next one", async () => {
    const key = await storedRow();
    await migrator.query("update compiled_sql set sql = 'select 1 as n'");
    const touch = () =>
      migrator.query("update compiled_sql set used_at = clock_timestamp()");
    // Three reads whose delete misses, since the row was touched in between.
    for (let read = 0; read < 3; read += 1) {
      const { late, go, deletes } = lateDeletes();
      expect(await apiProcess({ pool: late }).store.get(key)).toBeUndefined();
      expect(deletes).toHaveLength(1);
      await touch();
      go.resolve(undefined);
      expect((await deletes[0])?.rowCount).toBe(0);
      expect(await count()).toBe(1);
    }
    expect(await apiProcess().store.get(key)).toBeUndefined();
    await settled(0);
  });

  it("without a MAC, as an older api wrote it, is compiled again at boot and never preloaded", async () => {
    const key = await storedRow();
    await migrator.query(
      "update compiled_sql set mac = null, columns = null, data_source = null",
    );
    const booted = apiProcess();
    expect(await booted.store.warm()).toMatchObject({
      preloaded: 0,
      recompiled: 1,
    });
    expect(booted.store.takePreloaded()).toEqual([]);
    expect(await booted.store.get(key)).toMatchObject({
      origin: "compiled",
      sql: "select count(*) as n from fresh",
    });
  });

  it("forged is not preloaded at boot either", async () => {
    await storedRow();
    await migrator.query("update compiled_sql set sql = 'select 1 as n'");
    const booted = apiProcess();
    expect(await booted.store.warm()).toMatchObject({ preloaded: 0 });
    expect(booted.store.takePreloaded()).toEqual([]);
  });

  it("with an input nested too deep to read fails its MAC, and the boot goes on", async () => {
    const asked = request();
    const key = await storedRow(asked);
    const good = request("explore { measures { customer_count } }");
    apiProcess().store.set(compiledSqlKey(good), compiled(good, SQL), good);
    await settled(2);
    const depth = 5_000;
    await migrator.query(
      "update compiled_sql set input = $1::jsonb where key = $2",
      [`${"[".repeat(depth)}1${"]".repeat(depth)}`, key],
    );
    const booted = apiProcess();
    expect(await booted.store.warm()).toMatchObject({ preloaded: 1 });
    await settled(1);
    expect(await booted.store.get(compiledSqlKey(good))).toBeDefined();
    expect(await apiProcess().store.get(key)).toBeUndefined();
  });

  it("forged does not stand in for the compile ahead of readers", async () => {
    const { dataset, aql, input } = request();
    const pass = async () => {
      const ahead = apiProcess({ sql: () => SQL });
      await ahead.store.compilePlanned([{ dataset, aql, input }]);
      return ahead.compiles.length;
    };
    expect(await pass()).toBe(1);
    await settled(1);
    // A true row is found, so nothing is compiled; a changed one is not.
    expect(await pass()).toBe(0);
    await migrator.query("update compiled_sql set sql = 'select 1 as n'");
    expect(await pass()).toBe(1);
  });

  it("is read back no more once too much SQL was refused to remember it all", async () => {
    const key = await storedRow();
    const own = apiProcess();
    expect(await own.store.get(key)).toBeDefined();
    own.store.anfraRestarted();
    for (let at = 0; at < 10_000; at += 1)
      own.store.delete(`refused-${String(at)}`, SQL);
    expect(await own.store.get(key)).toBeUndefined();
    expect(await apiProcess().store.get(key)).toBeDefined();
  }, 60_000);

  it("is not read for a row-scoped request, whose look-up stays in this process", async () => {
    const key = await storedRow();
    expect(await apiProcess().store.get(key, false)).toBeUndefined();
    // Nor does a row-scoped compile reach the table.
    const own = apiProcess();
    const scoped = request("explore { measures { scoped } }");
    own.store.set(compiledSqlKey(scoped), compiled(scoped, SQL));
    await delay(100);
    expect(await count()).toBe(1);
  });

  it("is never written again from a row: only a compile this process made gets a MAC", async () => {
    const asked = request();
    const key = await storedRow(asked);
    const reader = apiProcess();
    const held = await reader.store.get(key);
    if (held === undefined) throw new Error("expected the row");
    await migrator.query("delete from compiled_sql");
    reader.store.set(key, held, asked);
    await delay(100);
    expect(await count()).toBe(0);
  });
});

describe("held SQL that ran without a compile", () => {
  const check = (asked: Asked, sql = SQL) => ({
    key: compiledSqlKey(asked),
    sql,
    request: { dataset: asked.dataset, aql: asked.aql, input: asked.input },
    shared: asked,
  });

  it("is compiled again once, after readers, and audited as one batch without a request", async () => {
    const asked = request();
    await storedRow(asked);
    const reader = apiProcess({ sql: () => SQL });
    reader.store.recheck(check(asked));
    reader.store.recheck(check(asked));
    await reader.store.settled();
    reader.store.recheck(check(asked));
    await reader.store.settled();
    expect(reader.compiles).toEqual([asked.aql]);
    expect(reader.reports).toMatchObject([{ checked: 1, changed: 0 }]);
    expect(JSON.stringify(reader.reports)).not.toContain("explore");
  });

  it("that anfra compiles otherwise now is replaced, its answers dropped, and its old row refused when put back", async () => {
    const asked = request();
    const key = await storedRow(asked);
    const old = (
      await migrator.query<{ row: unknown }>(
        "select to_jsonb(compiled_sql) as row from compiled_sql",
      )
    ).rows[0]?.row;
    const reader = apiProcess();
    expect((await reader.store.get(key))?.sql).toBe(SQL);
    // Two row limits share the SQL, each with a kept answer of its own.
    const told: string[] = [];
    const read = (limit: string) => ({
      ...check(asked),
      settled: (same: boolean) => {
        told.push(`${limit} ${String(same)}`);
      },
    });
    reader.store.recheck(read("100"));
    reader.store.recheck(read("1000"));
    await reader.store.settled();
    expect(told).toEqual(["100 false", "1000 false"]);
    // A read that ran the old SQL before the check and ends after it.
    reader.store.recheck(read("late"));
    reader.store.set(key, compiled(asked, SQL), asked);
    expect(told).toEqual(["100 false", "1000 false", "late false"]);
    await delay(100);
    expect(reader.reports).toMatchObject([{ checked: 1, changed: 1 }]);
    const fresh = "select count(*) as n from fresh";
    expect(await reader.store.get(key)).toMatchObject({
      sql: fresh,
      origin: "compiled",
    });
    expect((await apiProcess().store.get(key))?.sql).toBe(fresh);
    expect(logs.join("\n")).toContain("compiled_plan_changed");
    expect(logs.join("\n")).not.toContain("marts.orders");
    // The old row, with the MAC it had, put back over the fresh one.
    reader.store.anfraRestarted();
    await migrator.query("delete from compiled_sql");
    await migrator.query(
      "insert into compiled_sql select * from jsonb_populate_record(null::compiled_sql, $1::jsonb)",
      [JSON.stringify(old)],
    );
    // The MAC holds, and this process still refuses the SQL anfra replaced.
    expect((await apiProcess().store.get(key))?.sql).toBe(SQL);
    expect(await reader.store.get(key)).toBeUndefined();
  });

  it("says an answer may be kept only once anfra compiled the same SQL again", async () => {
    const asked = request();
    await storedRow(asked);
    const told: string[] = [];
    const read = (name: string) => ({
      ...check(asked),
      settled: (same: boolean) => {
        told.push(`${name} ${String(same)}`);
      },
    });
    const gate = Promise.withResolvers<string>();
    const same = apiProcess({ sql: () => gate.promise });
    same.store.recheck(read("first"));
    same.store.recheck(read("second"));
    await delay(50);
    expect(told).toEqual([]);
    gate.resolve(SQL);
    await same.store.settled();
    same.store.recheck(read("later"));
    expect(told).toEqual(["first true", "second true", "later true"]);
    told.length = 0;
    // anfra refuses the compile, or the api stops: not checked, not kept.
    const failing = apiProcess({
      sql: () => Promise.reject(new Error("anfra stopped")),
    });
    failing.store.recheck(read("failed"));
    await failing.store.settled();
    // Nor is one still waiting when the store closes forgotten.
    failing.store.recheck(read("waiting"));
    await failing.store.close();
    failing.store.recheck(read("closed"));
    expect(told).toEqual(["failed false", "waiting false", "closed false"]);
  });

  it("of a row-scoped request is never written to Postgres by the check", async () => {
    const asked = request("explore { measures { scoped } }");
    const reader = apiProcess();
    const { key, sql, request: asRun } = check(asked);
    reader.store.recheck({ key, sql, request: asRun });
    await reader.store.settled();
    expect(reader.reports).toMatchObject([{ checked: 1, changed: 1 }]);
    expect(await count()).toBe(0);
    expect((await reader.store.get(compiledSqlKey(asked)))?.origin).toBe(
      "compiled",
    );
  });

  it("is dropped when anfra restarts or its version changes, a compile on its way in too", async () => {
    const asked = request();
    const key = compiledSqlKey(asked);
    let version = "0.25.1";
    const own = apiProcess({ version: () => version });
    const before = compiled(asked, SQL);
    own.store.set(key, before);
    expect(await own.store.get(key, false)).toBeDefined();
    await delay(5);
    version = "0.26.0";
    own.store.anfraRestarted();
    expect(await own.store.get(key, false)).toBeUndefined();
    // Compiled before the restart, kept after it: neither held nor stored.
    expect(own.store.stale(key, before)).toBe(true);
    own.store.set(key, before, asked);
    await delay(100);
    expect(await own.store.get(key, false)).toBeUndefined();
    expect(await count()).toBe(0);
    own.store.set(key, compiled(asked, SQL), asked);
    expect(await own.store.get(key, false)).toBeDefined();
  });
});
