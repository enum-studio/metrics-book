import { describe, expect, it } from "vitest";
import {
  AHEAD_MAX,
  AHEAD_OF_MIDNIGHT_MS,
  aheadBudget,
  aheadLanes,
  aheadOfMidnightAt,
  compileAhead,
  dayReference,
  type AheadDeps,
  type AheadRequest,
} from "./compile-ahead.js";
import {
  compiledHere,
  DAY_TURN_MS,
  compiledSqlKey,
  type KeptSql,
  type SharedCompile,
} from "./compiled-sql.js";
import { PAGE_READ_ANFRA_LANES } from "./page-read-lanes.js";

const digest = "d".repeat(64);
const catalog = { semanticSourceDigest: digest, fixedCalendarSource: true };
const page = (filters: string): AheadRequest => ({
  dataset: "ecommerce_sales",
  aql: `explore { measures { total_net_sales_excl_vat } filters { ${filters} } }`,
  input: undefined,
});
const lastMonth = page("fct_orders.order_placed_date matches @(last month)");
const fixed = page(
  "fct_orders.order_placed_date >= @2026-11-01, fct_orders.order_placed_date <= @2026-11-30",
);
const hours = page("fct_orders.order_placed_date matches @(last 2 hours)");
const at = Date.parse("2026-12-12T23:50:00.000Z");

/**
 * anfra as the probe found it: a day period compiles to the dates of the
 * reference time's UTC day, whatever its time of day; `leak` puts the time
 * of day in the SQL too, as an anfra that did would.
 */
function fakeAnfra(options: { leak?: boolean; processes?: number } = {}) {
  const calls: { aql: string; referenceTime?: string }[] = [];
  let inFlight = 0;
  let most = 0;
  const engine: AheadDeps["engine"] = {
    async compile(input) {
      calls.push({
        aql: input.aql,
        ...(input.referenceTime && { referenceTime: input.referenceTime }),
      });
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      const reference = input.referenceTime ?? new Date(now()).toISOString();
      const day = reference.slice(0, 10);
      const clock = options.leak ? ` /* ${reference.slice(11)} */` : "";
      const bound = input.aql.includes("2 hours")
        ? `'${day} 21:50:00'`
        : input.aql.includes("last month")
          ? `'${day}'`
          : "'2026-11-01'";
      return { sql: `select 1 where d >= ${bound}${clock}`, sql_hash: "x" };
    },
    ...(options.processes !== undefined && {
      processes: () =>
        Promise.resolve(
          Array.from(
            { length: options.processes ?? 1 },
            (_, i) => `p${String(i)}`,
          ),
        ),
    }),
  };
  let clockAt = at;
  const now = () => clockAt;
  return {
    engine,
    calls,
    most: () => most,
    now,
    set: (value: number) => {
      clockAt = value;
    },
  };
}

function storeOf() {
  const kept = new Map<string, { sql: string; shared: SharedCompile }>();
  return {
    kept,
    get: (key: string) => {
      const row = kept.get(key);
      return row && compiledHere(row);
    },
    keep: (key: string, { sql }: KeptSql, shared: SharedCompile) => {
      kept.set(key, { sql, shared });
      return Promise.resolve();
    },
  };
}

const keyOf = (request: AheadRequest, day?: string) =>
  compiledSqlKey({ ...request, semanticSourceDigest: digest }, day);

describe("compileAhead for the next UTC day", () => {
  it("keeps the next day's SQL under the next day's key, compiled from that day's start", async () => {
    const anfra = fakeAnfra();
    const store = storeOf();
    store.kept.set(keyOf(lastMonth, "2026-12-12"), {
      sql: "select 1 where d >= '2026-12-12'",
      shared: {} as SharedCompile,
    });
    const report = await compileAhead(
      { engine: anfra.engine, catalog, ...store, now: anfra.now },
      [lastMonth],
      "tomorrow",
    );
    expect(report).toMatchObject({ kept: 1, moved: 0, present: 0 });
    const next = store.kept.get(keyOf(lastMonth, "2026-12-13"));
    expect(next?.sql).toBe("select 1 where d >= '2026-12-13'");
    expect(next?.shared).toMatchObject({
      utcDay: "2026-12-13",
      semanticSourceDigest: digest,
    });
    // The day's start checked against the SQL kept now, then the next day's.
    expect(anfra.calls.map((call) => call.referenceTime)).toEqual([
      "2026-12-12T00:00:30.000Z",
      "2026-12-13T00:00:30.000Z",
    ]);
  });

  it("keeps nothing when the reference time shows anywhere but the dates", async () => {
    const anfra = fakeAnfra({ leak: true });
    const store = storeOf();
    const report = await compileAhead(
      { engine: anfra.engine, catalog, ...store, now: anfra.now },
      [lastMonth],
      "tomorrow",
    );
    expect(report).toMatchObject({ kept: 0, moved: 1 });
    expect(store.kept.size).toBe(0);
  });

  it("compiles ahead only SQL keyed by its day, and never a window of hours", async () => {
    const anfra = fakeAnfra();
    const store = storeOf();
    const report = await compileAhead(
      { engine: anfra.engine, catalog, ...store, now: anfra.now },
      [fixed, hours],
      "tomorrow",
    );
    expect(report).toMatchObject({ kept: 0, skipped: 2 });
    expect(anfra.calls).toEqual([]);
  });

  it("compiles nothing without the served AML's digest or a fixed calendar", async () => {
    const anfra = fakeAnfra();
    for (const without of [
      { fixedCalendarSource: true },
      { semanticSourceDigest: digest },
    ]) {
      const store = storeOf();
      await compileAhead(
        { engine: anfra.engine, catalog: without, ...store, now: anfra.now },
        [lastMonth],
        "tomorrow",
      );
      expect(store.kept.size).toBe(0);
    }
    expect(anfra.calls).toEqual([]);
  });

  it("skips what is kept already and stops when told", async () => {
    const anfra = fakeAnfra();
    const store = storeOf();
    store.kept.set(keyOf(lastMonth, "2026-12-13"), {
      sql: "kept",
      shared: {} as SharedCompile,
    });
    const present = await compileAhead(
      { engine: anfra.engine, catalog, ...store, now: anfra.now },
      [lastMonth],
      "tomorrow",
    );
    expect(present).toMatchObject({ present: 1, kept: 0 });
    const stopped = await compileAhead(
      {
        engine: anfra.engine,
        catalog,
        ...storeOf(),
        now: anfra.now,
        stop: () => true,
      },
      [page("fct_orders.order_placed_date matches @(last 30 days)")],
      "tomorrow",
    );
    expect(stopped).toMatchObject({ stopped: true, kept: 0 });
    expect(anfra.calls).toEqual([]);
  });
});

describe("compileAhead for today", () => {
  it("keeps as a run keeps: day SQL under today's key, fixed SQL without a day, never hours", async () => {
    const anfra = fakeAnfra();
    anfra.set(Date.parse("2026-12-12T10:00:00.000Z"));
    const store = storeOf();
    const report = await compileAhead(
      { engine: anfra.engine, catalog, ...store, now: anfra.now },
      [lastMonth, fixed, hours],
      "today",
    );
    expect(report).toMatchObject({ kept: 2, skipped: 1 });
    expect(store.kept.has(keyOf(lastMonth, "2026-12-12"))).toBe(true);
    expect(store.kept.has(keyOf(fixed))).toBe(true);
    // Today's are compiled as a reader's are: no reference time.
    expect(anfra.calls.every((call) => call.referenceTime === undefined)).toBe(
      true,
    );
  });

  it("counts a compile anfra refused as not compiled, and goes on with the rest", async () => {
    const anfra = fakeAnfra({ processes: 2 });
    const engine: AheadDeps["engine"] = {
      ...anfra.engine,
      compile: (input) =>
        input.aql.includes("last month")
          ? Promise.reject(new Error("connect ECONNREFUSED"))
          : anfra.engine.compile(input),
    };
    const store = storeOf();
    const each: boolean[] = [];
    anfra.set(Date.parse("2026-12-12T10:00:00.000Z"));
    const report = await compileAhead(
      {
        engine,
        catalog,
        ...store,
        now: anfra.now,
        each: (compiled) => each.push(compiled),
      },
      [lastMonth, fixed],
      "today",
    );
    expect(report).toMatchObject({ kept: 1, skipped: 1 });
    expect(each.sort()).toEqual([false, true]);
    expect(store.kept.has(keyOf(fixed))).toBe(true);
  });

  it("spreads compiles over anfra's processes, one each", async () => {
    const anfra = fakeAnfra({ processes: 3 });
    const requests = Array.from({ length: 9 }, (_, i) =>
      page(
        `fct_orders.order_placed_date matches @(last ${String(i + 2)} days)`,
      ),
    );
    await compileAhead(
      { engine: anfra.engine, catalog, ...storeOf(), now: anfra.now },
      requests,
      "today",
    );
    expect(anfra.calls).toHaveLength(9);
    expect(anfra.most()).toBe(3);
  });

  it("never sends more at once than one page read's gate", async () => {
    const anfra = fakeAnfra({ processes: PAGE_READ_ANFRA_LANES + 5 });
    const requests = Array.from({ length: 30 }, (_, i) =>
      page(
        `fct_orders.order_placed_date matches @(last ${String(i + 2)} days)`,
      ),
    );
    await compileAhead(
      { engine: anfra.engine, catalog, ...storeOf(), now: anfra.now },
      requests,
      "today",
    );
    expect(anfra.calls).toHaveLength(30);
    expect(anfra.most()).toBe(PAGE_READ_ANFRA_LANES);
    expect(aheadLanes(1)).toBe(1);
    for (const odd of [0, -1, Number.NaN]) expect(aheadLanes(odd)).toBe(1);
  });

  it("leaves one anfra process to readers when asked, where there is more than one", async () => {
    const anfra = fakeAnfra({ processes: 3 });
    const requests = Array.from({ length: 9 }, (_, i) =>
      page(
        `fct_orders.order_placed_date matches @(last ${String(i + 2)} days)`,
      ),
    );
    const report = await compileAhead(
      {
        engine: anfra.engine,
        catalog,
        ...storeOf(),
        now: anfra.now,
        spareProcess: true,
      },
      requests,
      "today",
    );
    expect(report.kept).toBe(9);
    expect(anfra.most()).toBe(2);
    expect(aheadLanes(1, true)).toBe(1);
  });

  it("waits while readers' queries wait for anfra", async () => {
    const anfra = fakeAnfra();
    let busy = 3;
    const admission = {
      slots: 2,
      state: () => {
        busy -= 1;
        return busy > 0
          ? { freeUnits: 0, waiting: 1 }
          : { freeUnits: 2, waiting: 0 };
      },
    };
    const report = await compileAhead(
      {
        engine: anfra.engine,
        catalog,
        ...storeOf(),
        now: anfra.now,
        admission,
        busyRetryMs: 1,
      },
      [fixed],
      "today",
    );
    expect(busy).toBeLessThanOrEqual(0);
    expect(report.kept).toBe(1);
  });
});

describe("a compile ahead's bounds and timing", () => {
  it("sizes a pass from anfra's processes, within a cap", () => {
    expect(aheadBudget(1)).toBe(200);
    expect(aheadBudget(4)).toBe(800);
    expect(aheadBudget(64)).toBe(AHEAD_MAX);
    for (const odd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(aheadBudget(odd)).toBe(200);
  });

  it("starts before midnight UTC, and not inside the day's turn", () => {
    const midnight = Date.parse("2026-12-13T00:00:00.000Z");
    expect(aheadOfMidnightAt(Date.parse("2026-12-12T09:00:00.000Z"))).toBe(
      midnight - AHEAD_OF_MIDNIGHT_MS,
    );
    const inside = midnight - 60_000;
    expect(aheadOfMidnightAt(inside)).toBe(inside);
    expect(aheadOfMidnightAt(midnight - DAY_TURN_MS / 2)).toBe(
      midnight - AHEAD_OF_MIDNIGHT_MS + 24 * 60 * 60_000,
    );
    expect(dayReference("2026-12-13")).toBe("2026-12-13T00:00:30.000Z");
  });
});
