import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { createLogger } from "../log.js";
import { SOURCE_CHECK_PREFIX } from "./query-masking.js";
import {
  compiledHere,
  compiledSqlCache,
  compiledSqlKey,
  nextUtcDayOf,
  utcDayOf,
  type SharedCompile,
} from "./compiled-sql.js";
import {
  DATASET_PROBE,
  PLANNED_COMPILE_DAYS,
  PRELOADED_SQL_BYTES,
  STORED_COMPILE_DAYS,
  STORED_SQL_BYTES,
  sharedCompiledSql,
} from "./compiled-sql-store.js";

// The compiled SQL store on real Postgres, as the api_rw role sees it. Every
// "process" below is a store with a memory of its own over the same table.

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
afterAll(async () => {
  await pool.end();
  await migrator.end();
});
beforeEach(async () => {
  await migrator.query("delete from compiled_sql");
});

const DIGEST = "a".repeat(64);
const SALES = "explore { measures { total_net_sales_excl_vat } }";
// Stands for the key AUTH_SECRET gives every process of one deployment.
const MASKING_KEY = Buffer.alloc(32, 7);
/** SQL this process compiled, as a run keeps it. */
const held = (sql: string) => compiledHere({ sql });
const logs: string[] = [];
const logger = createLogger("debug", (line) => logs.push(line));

function compile(
  aql: string,
  semanticSourceDigest = DIGEST,
  dataset = "ecommerce_sales",
): SharedCompile & { key: string } {
  const request = {
    dataset,
    aql,
    input: undefined,
    semanticSourceDigest,
    utcDay: utcDayOf(Date.now()),
  };
  return { ...request, key: compiledSqlKey(request) };
}

function apiProcess(
  options: {
    version?: string;
    digest?: string;
    compiled?: (aql: string, referenceTime?: string) => string;
    now?: () => number;
    datasets?: string[];
    /** Each dataset's own compile digest, as the catalog gives it. */
    own?: Record<string, string>;
    textField?: (field: string) => boolean;
    admission?: {
      slots: number;
      state: () => { freeUnits: number; waiting: number };
    };
    bootMs?: number;
  } = {},
) {
  const compiles: string[] = [];
  const store = sharedCompiledSql({
    memory: compiledSqlCache(),
    pool,
    engine: {
      weekStarts: "monday",
      status: () =>
        Promise.resolve({ ok: true, version: options.version ?? "0.25.1" }),
      compile: ({ dataset, aql, referenceTime }) => {
        compiles.push(
          aql === DATASET_PROBE
            ? `probe ${dataset}`
            : referenceTime === undefined
              ? aql
              : `${aql} @ ${referenceTime}`,
        );
        const sql = (options.compiled ?? ((text) => `select /* ${text} */ 1`))(
          aql,
          referenceTime,
        );
        return Promise.resolve({ sql, sql_hash: "" });
      },
    },
    catalog: {
      semanticSourceDigest: options.digest ?? DIGEST,
      fixedCalendarSource: true,
      ...(options.datasets && { names: () => options.datasets ?? [] }),
      ...(options.own && {
        datasetDigest: (dataset: string) => options.own?.[dataset],
      }),
      ...(options.textField && { textField: options.textField }),
    },
    logger,
    maskingKey: MASKING_KEY,
    now: options.now,
    ...(options.admission && { admission: options.admission }),
    ...(options.bootMs !== undefined && { bootMs: options.bootMs }),
  });
  const sql = async (key: string, stored?: boolean) =>
    (await store.get(key, stored))?.sql;
  return { store, compiles, sql };
}

async function rows() {
  const { rows } = await migrator.query<{
    key: string;
    compiler: string;
    sql: string;
  }>("select key, compiler, sql from compiled_sql order by key");
  return rows;
}

/** set() writes after it returns: wait for the row count to settle. */
async function stored(count: number) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await rows()).length === count) return rows();
    await delay(20);
  }
  throw new Error(`expected ${String(count)} stored compiles`);
}

describe("compiled SQL shared across api processes", () => {
  it("serves one process's compile to another, under the same compiler", async () => {
    const sales = compile(SALES);
    const first = apiProcess();
    first.store.set(sales.key, held("select 1"), sales);
    expect(await stored(1)).toEqual([
      {
        key: sales.key,
        compiler: "anfra 0.25.1 rust; week monday; columns 2",
        sql: "select 1",
      },
    ]);
    expect(await apiProcess().sql(sales.key)).toBe("select 1");
    // Another anfra, or another week start, compiled nothing it may serve.
    expect(
      await apiProcess({ version: "0.26.0" }).sql(sales.key),
    ).toBeUndefined();
  });

  it("keeps a row-scoped compile in this process only", async () => {
    const sales = compile(SALES);
    const own = apiProcess();
    own.store.set(sales.key, held("select 1"));
    expect(await own.sql(sales.key)).toBe("select 1");
    await delay(100);
    expect(await rows()).toEqual([]);
    expect(await apiProcess().sql(sales.key)).toBeUndefined();
  });

  it("drops a changed plan everywhere and does not read it back", async () => {
    const sales = compile(SALES);
    let clock = Date.now();
    const own = apiProcess({ now: () => clock });
    own.store.set(sales.key, held("select 1"), sales);
    await stored(1);
    // Another process stores it again before the drop has reached Postgres.
    own.store.delete(sales.key);
    await stored(0);
    apiProcess().store.set(sales.key, held("select 1"), sales);
    await stored(1);
    expect(await own.sql(sales.key)).toBeUndefined();
    clock += 61_000;
    expect(await own.sql(sales.key)).toBe("select 1");
  });

  it("stores no SQL larger than the evidence table holds", async () => {
    const sales = compile(SALES);
    const own = apiProcess();
    own.store.set(sales.key, held("x".repeat(STORED_SQL_BYTES + 1)), sales);
    await delay(100);
    expect(await rows()).toEqual([]);
  });

  it("reads back today's compiles at boot and compiles again what a new definition changed", async () => {
    const before = apiProcess({ digest: "b".repeat(64) });
    const sales = compile(SALES, "b".repeat(64));
    const rolling = compile(
      "explore { measures { total_net_sales_excl_vat } filters { orders.day matches @(last 7 days) } }",
      "b".repeat(64),
    );
    before.store.set(sales.key, held("select 'old sales'"), sales);
    before.store.set(rolling.key, held("select 'old rolling'"), rolling);
    await stored(2);
    const kept = compile("explore { measures { order_count } }");
    apiProcess().store.set(kept.key, held("select 'orders'"), kept);
    await stored(3);

    const after = apiProcess({
      compiled: (aql) =>
        aql.includes("last 7 days")
          ? "select 1 where day >= date '2026-12-04'"
          : `select 'new' /* ${aql} */`,
    });
    const report = await after.store.warm();
    expect(report).toMatchObject({ preloaded: 1, recompiled: 2, left: 0 });
    // What it read back goes once to the plan proofs' warm-up.
    expect(after.store.takePreloaded()).toEqual(["select 'orders'"]);
    expect(after.store.takePreloaded()).toEqual([]);
    expect(after.compiles.sort()).toEqual([SALES, rolling.aql].sort());
    // Nothing on the request path waits on Postgres or anfra for these.
    expect(await after.sql(kept.key)).toBe("select 'orders'");
    expect(await after.sql(compile(SALES).key)).toBe(
      `select 'new' /* ${SALES} */`,
    );
    // A relative period of a day or coarser is kept for this UTC day only,
    // under a key that holds the day.
    expect(await after.sql(compile(rolling.aql).key)).toBeUndefined();
    const today = utcDayOf(Date.now());
    expect(await after.sql(compiledSqlKey(compile(rolling.aql), today))).toBe(
      "select 1 where day >= date '2026-12-04'",
    );
    expect(logs.join("\n")).not.toContain("select");
  });

  it("compiles again at boot only the datasets whose compile reads what a deploy changed", async () => {
    const [old, changed, kept] = [
      "c".repeat(64),
      "d".repeat(64),
      "e".repeat(64),
    ];
    const datasets = ["ecommerce_sales", "ecommerce_returns", "ecommerce_site"];
    const RETURNS = "explore { measures { return_count } }";
    const VISITS = "explore { measures { session_count } }";
    const before = apiProcess({
      digest: "b".repeat(64),
      datasets,
      own: { ecommerce_sales: old, ecommerce_returns: kept },
    });
    const sales = compile(SALES, old);
    const returns = compile(RETURNS, kept, "ecommerce_returns");
    // ecommerce_site has no digest of its own: keyed by the whole source's.
    const site = compile(VISITS, "b".repeat(64), "ecommerce_site");
    for (const each of [sales, returns, site])
      before.store.set(each.key, held(`select '${each.aql}'`), each);
    await stored(3);

    // The deploy changed what ecommerce_sales reads, and so the whole digest.
    const after = apiProcess({
      digest: "f".repeat(64),
      datasets,
      own: { ecommerce_sales: changed, ecommerce_returns: kept },
    });
    const report = await after.store.warm();
    expect(report).toMatchObject({ preloaded: 1, recompiled: 2 });
    expect(
      after.compiles.filter((each) => !each.startsWith("probe ")).sort(),
    ).toEqual([SALES, VISITS].sort());
    expect(await after.sql(returns.key)).toBe(`select '${RETURNS}'`);
    expect(await after.sql(compile(SALES, changed).key)).toBeDefined();
    expect(
      await after.sql(compile(VISITS, "f".repeat(64), "ecommerce_site").key),
    ).toBeDefined();
  });

  it("compiles again at boot what readers asked for on an earlier day this week", async () => {
    const yesterday = Date.now() - 86_400_000;
    const rolling = {
      ...compile(
        "explore { measures { order_count } filters { orders.day matches @(last month) } }",
      ),
      utcDay: utcDayOf(yesterday),
    };
    const key = compiledSqlKey(rolling, rolling.utcDay);
    const before = apiProcess({ now: () => yesterday }).store;
    before.set(key, held("select 'yesterday'"), rolling);
    // SQL no day changes is not compiled again for a new day.
    const sales = { ...compile(SALES), utcDay: rolling.utcDay };
    before.set(sales.key, held("select 'sales'"), sales);
    await stored(2);
    const after = apiProcess();
    const report = await after.store.warm();
    expect(report).toMatchObject({ recompiled: 1, left: 0 });
    expect(after.compiles).toEqual([rolling.aql]);
    expect(await after.sql(compiledSqlKey(rolling, utcDayOf(Date.now())))).toBe(
      `select /* ${rolling.aql} */ 1`,
    );
  });
  it("loads every dataset into anfra at boot, the most recently used first, before compiling again", async () => {
    const old = "b".repeat(64);
    const before = apiProcess({ digest: old });
    const sales = compile(SALES, old);
    before.store.set(sales.key, held("select 1"), sales);
    await stored(1);
    const after = apiProcess({ datasets: ["a_dataset", "ecommerce_sales"] });
    const report = await after.store.warm();
    expect(report).toMatchObject({ probed: 2, recompiled: 1, left: 0 });
    expect(after.compiles).toEqual([
      "probe ecommerce_sales",
      "probe a_dataset",
      SALES,
    ]);
  });

  it("loads every dataset again after anfra restarts, the most recently used first, once per overlapping restart, and never after close", async () => {
    const sales = compile(SALES);
    apiProcess().store.set(sales.key, held("select 1"), sales);
    await stored(1);
    const api = apiProcess({ datasets: ["a_dataset", "ecommerce_sales"] });
    const first = api.store.reprobe();
    const second = api.store.reprobe();
    void api.store.reprobe();
    expect(second).toBe(first);
    await first;
    expect(api.compiles).toEqual([
      "probe ecommerce_sales",
      "probe a_dataset",
      "probe ecommerce_sales",
      "probe a_dataset",
    ]);
    await api.store.close();
    await api.store.reprobe();
    expect(api.compiles).toHaveLength(4);
  });

  it("compiles before midnight the next day's SQL that readers asked for this week, from that day's start", async () => {
    const today = utcDayOf(Date.now());
    const tomorrow = nextUtcDayOf(Date.now());
    const late = Date.parse(`${today}T23:50:00.000Z`);
    // anfra expands a day period to the reference time's UTC day.
    const compiled = (_aql: string, referenceTime?: string) =>
      `select 1 where day >= date '${(referenceTime ?? new Date(late).toISOString()).slice(0, 10)}'`;
    const rolling = compile(
      "explore { measures { order_count } filters { orders.day matches @(last month) } }",
    );
    const sales = compile(SALES);
    const before = apiProcess({ now: () => late });
    before.store.set(
      compiledSqlKey(rolling, today),
      held(compiled(rolling.aql)),
      {
        ...rolling,
        utcDay: today,
      },
    );
    before.store.set(sales.key, held("select 'sales'"), sales);
    await stored(2);
    const api = apiProcess({ now: () => late, compiled });
    const report = await api.store.aheadOfMidnight();
    expect(report).toMatchObject({ kept: 1, moved: 0 });
    // SQL no day changes has no next day's key; a day's is checked from
    // today's start against the SQL kept now, then compiled from tomorrow's.
    expect(api.compiles).toEqual([
      `${rolling.aql} @ ${today}T00:00:30.000Z`,
      `${rolling.aql} @ ${tomorrow}T00:00:30.000Z`,
    ]);
    await stored(3);
    const { rows: next } = await migrator.query<{ utc_day: string }>(
      "select to_char(utc_day, 'YYYY-MM-DD') as utc_day from compiled_sql where key = $1",
      [compiledSqlKey(rolling, tomorrow)],
    );
    expect(next).toEqual([{ utc_day: tomorrow }]);
    // Another process after midnight reads it without compiling.
    const morning = apiProcess({
      now: () => Date.parse(`${tomorrow}T08:00:00.000Z`),
    });
    expect(await morning.sql(compiledSqlKey(rolling, tomorrow))).toBe(
      `select 1 where day >= date '${tomorrow}'`,
    );
    expect(morning.compiles).toEqual([]);
    // A second pass finds it kept.
    expect(await api.store.aheadOfMidnight()).toMatchObject({
      present: 1,
      kept: 0,
    });
    expect(logs.join("\n")).not.toContain("select");
  });

  it("never keeps a request past 7 days unread by compiling it ahead", async () => {
    const today = utcDayOf(Date.now());
    const tomorrow = nextUtcDayOf(Date.now());
    const late = Date.parse(`${today}T23:50:00.000Z`);
    const compiled = (_aql: string, referenceTime?: string) =>
      `select 1 where day >= date '${(referenceTime ?? new Date(late).toISOString()).slice(0, 10)}'`;
    const recent = compile(
      "explore { measures { order_count } filters { orders.day matches @(last month) } }",
    );
    const stale = compile(
      "explore { measures { order_count } filters { orders.day matches @(last 30 days) } }",
    );
    const api = apiProcess({ now: () => late, compiled });
    for (const [request, days] of [
      [recent, 6],
      [stale, 8],
    ] as const) {
      api.store.set(
        compiledSqlKey(request, today),
        held(compiled(request.aql)),
        {
          ...request,
          utcDay: today,
        },
      );
      await delay(50);
      await migrator.query(
        "update compiled_sql set used_at = clock_timestamp() - make_interval(days => $2) where aql = $1",
        [request.aql, days],
      );
    }
    await stored(2);
    const ages = async () =>
      (
        await migrator.query<{ aql: string; day: string; days: number }>(
          `select aql, to_char(utc_day, 'YYYY-MM-DD') as day,
                  round(extract(epoch from clock_timestamp() - used_at) / 86400)::int as days
             from compiled_sql order by aql, utc_day`,
        )
      ).rows;
    expect(await api.store.aheadOfMidnight()).toMatchObject({ kept: 1 });
    // Only the request read in the last 7 days, and its row compiled ahead is
    // as old as that read; reading today's SQL to check it marks nothing read.
    expect(await ages()).toEqual([
      { aql: stale.aql, day: today, days: 8 },
      { aql: recent.aql, day: today, days: 6 },
      { aql: recent.aql, day: tomorrow, days: 6 },
    ]);
    // A boot recompile under a new definition keeps the read's age too, and
    // never takes up the request unread for 8 days: the boot drops its row
    // before it compiles.
    await migrator.query("delete from compiled_sql where utc_day = $1", [
      tomorrow,
    ]);
    const old = apiProcess({ digest: "b".repeat(64), compiled });
    await old.store.warm();
    expect(old.compiles).toEqual([recent.aql]);
    const after = await ages();
    expect(after.map((row) => row.aql)).not.toContain(stale.aql);
    expect(after.map((row) => row.days)).toEqual([6, 6]);
  });

  it("reads a row-scoped request from this process's memory only", async () => {
    const sales = compile(SALES);
    apiProcess().store.set(sales.key, held("select 1"), sales);
    await stored(1);
    expect(await apiProcess().sql(sales.key, false)).toBeUndefined();
  });

  it("checks held SQL outside the request that ran it", async () => {
    const request = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    const own = apiProcess({
      compiled: () => {
        seen.push(request.getStore());
        return "select 1";
      },
    });
    const { key, ...asked } = compile(SALES);
    request.run("a reader's", () => {
      own.store.recheck({
        key,
        sql: "select 1",
        request: { dataset: asked.dataset, aql: asked.aql, input: undefined },
      });
    });
    await own.store.settled();
    expect(seen).toEqual([undefined]);
  });

  it("reads back at most its byte budget at boot", async () => {
    const size = 250_000;
    const rows = Math.ceil((PRELOADED_SQL_BYTES * 1.25) / size);
    const writer = apiProcess();
    for (let at = 0; at < rows; at += 1) {
      const asked = compile(`explore { measures { m${String(at)} } }`);
      writer.store.set(asked.key, held("x".repeat(size)), asked);
    }
    await stored(rows);
    const report = await apiProcess().store.warm();
    expect(report.preloaded).toBe(Math.floor(PRELOADED_SQL_BYTES / size));
  });

  it("sends anfra at boot no stored request a reader's own request would be refused for", async () => {
    const old = "b".repeat(64);
    const refused = [
      "explore { measures { n: sql_number('strpos', sql_text('query_to_xml', 'select 1', false, true, ''), 'x') } }",
      "explore { measures { mb_source_check: count(orders.order_id) } }",
    ];
    const before = apiProcess({ digest: old });
    for (const aql of [...refused, SALES]) {
      const request = compile(aql, old);
      before.store.set(request.key, held("select 1"), request);
    }
    await stored(3);
    const after = apiProcess();
    await after.store.warm();
    expect(after.compiles).toEqual([SALES]);
  });

  it("compiles every page's default read at boot, before what readers asked, and only what a reader's request would pass", async () => {
    const asked = compile(
      "explore { measures { order_count } }",
      "b".repeat(64),
    );
    apiProcess({ digest: "b".repeat(64) }).store.set(
      asked.key,
      held("select 'old'"),
      asked,
    );
    await stored(1);
    const after = apiProcess();
    const page = { dataset: "ecommerce_sales", aql: SALES, input: undefined };
    const settled: unknown[] = [];
    const report = await after.store.warm({
      requests: () =>
        Promise.resolve([
          page,
          page,
          { ...page, aql: `explore { measures { ${SOURCE_CHECK_PREFIX}x } }` },
        ]),
      settled: (pass) => settled.push(pass),
    });
    expect(settled).toEqual([
      {
        planned: 1,
        compiled: 1,
        ms: expect.any(Number) as number,
        failed: false,
      },
    ]);
    expect(report).toMatchObject({
      planned: 1,
      plannedCompiled: 1,
      recompiled: 1,
      left: 0,
    });
    // The page's query first, once; the refused one never reaches anfra.
    expect(after.compiles).toEqual([SALES, asked.aql]);
    // Stored as read a day short of deletion: it never outranks a reader's
    // row, and leaves the table after a day unless a reader reads it.
    const { rows: aged } = await migrator.query<{ days: number }>(
      `select extract(epoch from clock_timestamp() - used_at) / 86400 as days
         from compiled_sql where aql = $1`,
      [SALES],
    );
    expect(Number(aged[0]?.days)).toBeGreaterThan(
      STORED_COMPILE_DAYS - PLANNED_COMPILE_DAYS - 0.1,
    );
    expect(Number(aged[0]?.days)).toBeLessThan(
      STORED_COMPILE_DAYS - PLANNED_COMPILE_DAYS + 0.1,
    );
    // A reader's read finds it, and marks it read.
    expect(await apiProcess().sql(compile(SALES).key)).toBe(
      `select /* ${SALES} */ 1`,
    );
  });

  it("serves at the end of its boot budget however long planning takes, and says what the pass did once it settles", async () => {
    const started = Date.now();
    let plan: (
      requests: { dataset: string; aql: string; input: undefined }[],
    ) => void = () => undefined;
    const settled = new Promise((resolve) => {
      void apiProcess({ bootMs: 200 })
        .store.warm({
          requests: () => new Promise((give) => (plan = give)),
          settled: resolve,
        })
        .then((report) => {
          expect(Date.now() - started).toBeLessThan(5_000);
          expect(report.planned).toBe(0);
          plan([{ dataset: "ecommerce_sales", aql: SALES, input: undefined }]);
        });
    });
    expect(await settled).toMatchObject({
      planned: 1,
      compiled: 1,
      failed: false,
    });
  });

  it("says a boot pass failed when planning throws", async () => {
    const settled: unknown[] = [];
    await apiProcess().store.warm({
      requests: () => Promise.reject(new Error("no catalog")),
      settled: (pass) => settled.push(pass),
    });
    expect(settled).toEqual([
      {
        planned: 0,
        compiled: 0,
        ms: expect.any(Number) as number,
        failed: true,
      },
    ]);
  });

  it("keeps a page's filter with one value under the condition its reader sends", async () => {
    const field = "orders.country";
    const input = {
      filters: [{ field, operator: "is", values: ["DK"] }],
      conditions: [],
      sorts: [],
      dateDrills: [],
    };
    const api = apiProcess({ textField: (each) => each === field });
    const report = await api.store.compilePlanned([
      { dataset: "ecommerce_sales", aql: SALES, input },
    ]);
    expect(report).toMatchObject({ asked: 1, kept: 1 });
    const under = (sent: typeof input | object) =>
      api.sql(
        compiledSqlKey({ ...compile(SALES), input: { ...input, ...sent } }),
        false,
      );
    expect(
      await under({ filters: [], conditions: [{ expr: `${field} == 'DK'` }] }),
    ).toBe(`select /* ${SALES} */ 1`);
    expect(await under(input)).toBeUndefined();
  });

  it("compiles before midnight the pages' reads as the next day plans them, so the day's first reader in this process or another compiles nothing", async () => {
    const today = utcDayOf(Date.now());
    const tomorrow = nextUtcDayOf(Date.now());
    const late = Date.parse(`${today}T23:50:00.000Z`);
    // A page's period ends on its day: the next day's read is a new query
    // with fixed dates, and a relative period's query keyed by its day.
    const fixed = `explore { measures { value: sales } filters { orders.day >= @2026-01-01, orders.day <= @${tomorrow} } }`;
    const rolling =
      "explore { measures { order_count } filters { orders.day matches @(last month) } }";
    const compiled = (aql: string, referenceTime?: string) =>
      aql === rolling
        ? `select 1 where day >= date '${(referenceTime ?? new Date(late).toISOString()).slice(0, 10)}'`
        : `select /* ${aql} */ 1`;
    const api = apiProcess({ now: () => late, compiled });
    const report = await api.store.compilePlannedTomorrow([
      { dataset: "ecommerce_sales", aql: fixed, input: undefined },
      { dataset: "ecommerce_sales", aql: rolling, input: undefined },
    ]);
    expect(report).toMatchObject({ asked: 2, kept: 2, moved: 0 });
    // Fixed dates compile now and hold on every day; the day's query is
    // checked from today's start, then compiled from tomorrow's.
    expect(api.compiles).toEqual([
      fixed,
      rolling,
      `${rolling} @ ${today}T00:00:30.000Z`,
      `${rolling} @ ${tomorrow}T00:00:30.000Z`,
    ]);
    const fixedKey = compile(fixed).key;
    const rollingKey = compiledSqlKey(compile(rolling), tomorrow);
    // The running process holds both in memory, under the keys the next
    // day's first reader forms.
    expect(await api.sql(fixedKey, false)).toBe(`select /* ${fixed} */ 1`);
    expect(await api.sql(rollingKey, false)).toBe(
      `select 1 where day >= date '${tomorrow}'`,
    );
    // Another process after midnight reads them without compiling.
    const morning = apiProcess({
      now: () => Date.parse(`${tomorrow}T00:00:45.000Z`),
    });
    expect(await morning.sql(fixedKey)).toBe(`select /* ${fixed} */ 1`);
    expect(await morning.sql(rollingKey)).toBe(
      `select 1 where day >= date '${tomorrow}'`,
    );
    expect(morning.compiles).toEqual([]);
  });

  it("starts a later pass once the boot's compiles end, past its wait for them, and ends one told to stop", async () => {
    let plan: (
      requests: { dataset: string; aql: string; input: undefined }[],
    ) => void = () => undefined;
    const { store, compiles } = apiProcess({ bootMs: 50 });
    const request = (aql: string) => ({
      dataset: "ecommerce_sales",
      aql,
      input: undefined,
    });
    await store.warm({
      requests: () => new Promise((give) => (plan = give)),
      settled: () => undefined,
    });
    // The api shuts down while the boot still compiles: the pass ends.
    expect(
      await store.compilePlanned([request(`${SALES}  `)], () => true),
    ).toMatchObject({ kept: 0, stopped: true });
    const later = `${SALES} `;
    const pass = store.compilePlanned([request(later)]);
    await delay(200);
    expect(compiles).not.toContain(later);
    plan([request(SALES)]);
    expect(await pass).toMatchObject({ asked: 1, kept: 1 });
    expect(compiles.slice(-2)).toEqual([SALES, later]);
  });

  it("compiles a later pass only while no reader waits for anfra", async () => {
    let busy = true;
    const { store, compiles } = apiProcess({
      admission: {
        slots: 2,
        state: () =>
          busy ? { freeUnits: 0, waiting: 1 } : { freeUnits: 2, waiting: 0 },
      },
    });
    const pass = store.compilePlanned([
      { dataset: "ecommerce_sales", aql: SALES, input: undefined },
    ]);
    await delay(300);
    expect(compiles).toEqual([]);
    busy = false;
    expect(await pass).toMatchObject({ asked: 1, kept: 1 });
    expect(compiles).toEqual([SALES]);
  });
});
