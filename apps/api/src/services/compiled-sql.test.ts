import { describe, expect, it } from "vitest";
import {
  COMPILED_SQL_ENTRIES,
  compiledSqlCache,
  compiledSqlKey,
  fixedPageDates,
  type CompiledSqlRequest,
  utcDayOf,
} from "./compiled-sql.js";

const filter = { field: "orders.country", operator: "is", values: ["DK"] };
const input = { filters: [filter], conditions: [], sorts: [], dateDrills: [] };
const request: CompiledSqlRequest = {
  dataset: "ecommerce_sales",
  aql: "explore { measures { total_net_sales_excl_vat } }",
  input,
  semanticSourceDigest: "a".repeat(64),
  runs: "served:run_1@2026-12-02T08:00:00Z",
  utcDay: "2026-12-02",
};

describe("compiledSqlKey", () => {
  it("changes with everything the SQL is compiled from", () => {
    const key = compiledSqlKey(request);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(compiledSqlKey({ ...request })).toBe(key);
    for (const changed of [
      { dataset: "ecommerce_profit" },
      { aql: `${request.aql} ` },
      { input: undefined },
      { input: { ...input, filters: [{ ...filter, values: ["SE"] }] } },
      { semanticSourceDigest: "b".repeat(64) },
      { semanticSourceDigest: null },
    ] satisfies Partial<CompiledSqlRequest>[])
      expect(compiledSqlKey({ ...request, ...changed })).not.toBe(key);
  });

  it("stays the same across a publish, which changes the rows and not the SQL", () => {
    const published: CompiledSqlRequest = {
      ...request,
      runs: "served:run_2@2026-12-02T09:00:00Z",
    };
    expect(compiledSqlKey(published)).toBe(compiledSqlKey(request));
  });

  it("stays the same across UTC days, since only SQL no day changes is kept", () => {
    const tomorrow: CompiledSqlRequest = { ...request, utcDay: "2026-12-03" };
    expect(compiledSqlKey(tomorrow)).toBe(compiledSqlKey(request));
  });

  it("reads the day in UTC", () => {
    expect(utcDayOf(Date.UTC(2026, 11, 2, 23, 59, 59))).toBe("2026-12-02");
    expect(utcDayOf(Date.UTC(2026, 11, 3, 0, 0, 0))).toBe("2026-12-03");
  });
});

it("recognizes absolute page filters and falls back on structured, rolling and computed dates", () => {
  const page =
    "explore { dimensions { bucket: orders.day | week() } measures { value: sales } filters { orders.day >= @2026-01-01, orders.day <= @2026-01-31 } sorts { bucket asc } }";
  expect(fixedPageDates(page, undefined)).toBe(true);
  for (const other of [
    page.replace("@2026-01-31", "@(last 2 hours)"),
    page.replace("value: sales", "value: now()"),
    page.replace("sales", "today"),
    page.replace("week()", "future_calendar_function()"),
  ])
    expect(fixedPageDates(other, undefined)).toBe(false);
  expect(
    fixedPageDates(page, {
      filters: [],
      conditions: [{ expr: "orders.day matches @(last 595 minutes)" }],
      dateDrills: [],
      sorts: [],
    }),
  ).toBe(false);
});

it("recognizes a page's own filters and a reader's row rules, and no input that could name a period", () => {
  const page =
    "explore { dimensions { bucket: orders.day | week() } measures { value: sales } filters { orders.day >= @2026-01-01, orders.day <= @2026-01-31 } sorts { bucket asc } }";
  type Input = NonNullable<Parameters<typeof fixedPageDates>[1]>;
  const input = (over: Partial<Input>): Input => ({
    filters: [],
    conditions: [],
    dateDrills: [],
    sorts: [],
    ...over,
  });
  const is = (field: string, values: (string | boolean)[]) => ({
    field,
    operator: "is",
    values,
  });
  // A dimension filter from the filter bar and a row rule's values.
  for (const fixed of [
    input({
      filters: [
        is("partners.market", ["DK", "SE"]),
        is("orders.shipping_country_code", ["NO"]),
        is("partners.active", [true]),
        is("orders.day", ["2026-01-15"]),
      ],
    }),
    input({ sorts: [{ field: "partners.name", direction: "desc" }] }),
    input({ dateDrills: [{ field: "orders.day", grain: "month" }] }),
  ])
    expect(fixedPageDates(page, fixed)).toBe(true);
  for (const other of [
    input({ filters: [is("orders.day", ["today"])] }),
    input({ filters: [is("orders.day", ["last 7 days"])] }),
    input({ filters: [is("orders.day", ["@(last 2 hours)"])] }),
    input({ filters: [is("partners.name", ["Last Minute Deals"])] }),
    input({ filters: [is("orders.today", ["x"])] }),
    input({
      filters: [{ ...is("orders.day", ["2026-01-15"]), operator: "matches" }],
    }),
    input({
      filters: [{ ...is("orders.day", ["2026-01-15"]), modifier: "start" }],
    }),
    input({ filters: [is("now()", ["x"])] }),
    input({ conditions: [{ expr: "partners.market = 'DK'" }] }),
    input({ dateDrills: [{ field: "orders.day", grain: "hour" }] }),
    input({ sorts: [{ field: "now()", direction: "asc" }] }),
  ])
    expect(fixedPageDates(page, other)).toBe(false);
  // A fixed input never makes a rolling AQL fixed.
  expect(
    fixedPageDates(
      page.replace("@2026-01-31", "@(last 2 hours)"),
      input({ filters: [is("partners.market", ["DK"])] }),
    ),
  ).toBe(false);
});

it("recognizes the planner's grouped KPI dates only when every measure has fixed bounds", () => {
  const range = "orders.day >= @2026-01-01, orders.day <= @2026-12-11";
  const measures = `m0: sales | where(${range}), m1: returns | where(${range})`;
  const page = `explore { measures { ${measures} } filters { ${range} } }`;
  expect(fixedPageDates(page, undefined)).toBe(true);
  const grouped = (count: number) =>
    page.replace(
      measures,
      Array.from(
        { length: count },
        (_, n) => `m${String(n)}: sales | where(${range})`,
      ).join(", "),
    );
  for (const count of [4, 5, 12])
    expect(fixedPageDates(grouped(count), undefined)).toBe(true);
  const wide = grouped(12);
  for (const other of [
    wide.replace("m11: sales | where(", "m11: sales | where(now(), "),
    wide.replace("m7: sales", "m7: today"),
    page.replace("m1: returns", "m1: today"),
    page.replace("returns | where(", "returns | where(now(), "),
    page.replace("m0: sales", "m0: sales + now()"),
    page.replace("orders.day <=", "orders.other_day <="),
    page.replace("<= @2026-12-11", "<= @(last 2 hours)"),
    page.replace("), m1", ") | last_hour(), m1"),
    page
      .replace("orders.day >=", "orders.today >=")
      .replace("orders.day <=", "orders.today <="),
    page.replace("filters {", "sorts { bucket asc } unexpected {"),
  ])
    expect(fixedPageDates(other, undefined)).toBe(false);
});

describe("compiledSqlCache", () => {
  it("keeps SQL until its TTL, then forgets it", () => {
    let now = 0;
    const cache = compiledSqlCache({ ttlMs: 1000, now: () => now });
    cache.set("k", "select 1");
    now = 999;
    expect(cache.get("k")).toBe("select 1");
    now = 1000;
    expect(cache.get("k")).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it("drops the least recently used entry past its count", () => {
    const cache = compiledSqlCache({ entries: 2 });
    cache.set("a", "select a");
    cache.set("b", "select b");
    expect(cache.get("a")).toBe("select a");
    cache.set("c", "select c");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("select a");
    expect(cache.get("c")).toBe("select c");
    expect(cache.size).toBe(2);
  });

  it("keeps its SQL within its bytes, and never one SQL over an eighth of them", () => {
    const cache = compiledSqlCache({ bytes: 800 });
    cache.set("big", "x".repeat(51));
    expect(cache.get("big")).toBeUndefined();
    for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "i"])
      cache.set(name, "x".repeat(50));
    expect(cache.bytes).toBeLessThanOrEqual(800);
    expect(cache.size).toBe(8);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("i")).toBe("x".repeat(50));
  });

  it("forgets a deleted or replaced entry's bytes", () => {
    const cache = compiledSqlCache();
    cache.set("k", "select 1");
    cache.set("k", "select 22");
    expect(cache.bytes).toBe("select 22".length * 2);
    cache.delete("k");
    expect(cache.get("k")).toBeUndefined();
    expect(cache.bytes).toBe(0);
    expect(COMPILED_SQL_ENTRIES).toBe(1000);
  });
});
