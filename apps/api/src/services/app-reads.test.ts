import { expect, it } from "vitest";
import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { appReadAnswer } from "./app-read-shapes.js";
import { type AppReadsDeps, createAppReads } from "./app-reads.js";
import type { DataDaysReader } from "./clock-days.js";

// The days of an app's declared read: a page's own, by what is loaded and not
// by the clock alone. Who may read is in rest/app-reads_security_test.ts.

const reader: Principal = {
  kind: "person",
  id: "reader",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "s1" },
};
const orders = {
  name: "orders",
  label: "Orders",
  permissions: { see: { label: "See", roles: ["viewer"] } },
  reads: {
    total: {
      permission: "see",
      metrics: [
        { dataset: "shop", metric: "net_sales" },
        { dataset: "web", metric: "visits" },
      ],
    },
    undated: {
      permission: "see",
      metrics: [{ dataset: "shop", metric: "stores" }],
    },
  },
} as unknown as ProjectApp;

function reads(days: DataDaysReader) {
  const asked: string[] = [];
  const allow = { take: () => Promise.resolve({ allowed: true }) };
  const service = createAppReads({
    days,
    apps: [orders],
    authorizer: {
      authorize: (_: unknown, __: unknown, resources: unknown[]) =>
        Promise.resolve(resources.map(() => true)),
    },
    pool: { query: () => Promise.resolve({ rows: [] }) },
    audit: { record: () => Promise.resolve() },
    catalog: {
      forPrincipal: () => ({
        pageMetricDescriptors: (_: unknown, names: string[]) =>
          Promise.resolve(
            Object.fromEntries(
              names.map((name) => [
                name,
                name === "shop.stores"
                  ? {}
                  : { values: { date: "dates.calendar_date" } },
              ]),
            ),
          ),
        drawnMetrics: () => Promise.resolve({}),
        pageDataFreshness: () => Promise.resolve(undefined),
      }),
    },
    datasets: { names: () => [], attributes: () => Promise.resolve(null) },
    queries: {
      weekStarts: "monday",
      queryDataset: (_: unknown, query: { aql: string }) => {
        asked.push(query.aql);
        const fields = ["net_sales", "visits", "stores"].filter((name) =>
          query.aql.includes(name),
        );
        return Promise.resolve({
          columns: [],
          result: { fields, records: [fields.map(() => "1")] },
          has_more: false,
          next_cursor: null,
        });
      },
    },
    pages: { shell: { groups: [], filters: [], exports: [], csv: true } },
    brand: { locale: "en-GB", currency: "EUR" },
    limiter: allow,
    calls: allow,
    server: allow,
    limits: { keys: 10, rows: 10 },
  } as unknown as AppReadsDeps);
  return {
    asked,
    read: (name: string, period: string) =>
      service.read(reader, "r1", "orders", name, { period }),
  };
}

/** 2 January before the night's load: the last complete day is 31 December. */
const late = () => {
  const scopes: string[][] = [];
  const days: DataDaysReader = {
    today: () => "2027-01-02",
    read: ({ datasets }) => {
      scopes.push([...datasets]);
      return Promise.resolve({ today: "2027-01-02", through: "2026-12-31" });
    },
  };
  return { days, scopes };
};

it("steps a period to date back by what is loaded, as a page does, and says why", async () => {
  const { days, scopes } = late();
  const { asked, read } = reads(days);
  const answer = await read("total", "month_to_date");
  expect(answer.period).toEqual({
    name: "month_to_date",
    from: "2026-12-01",
    to: "2026-12-31",
    stepped_back: "January has no complete day yet, so this is December.",
  });
  // The sentence is in the documented answer, and the queries read those days.
  expect(appReadAnswer.parse(answer).period).toEqual(answer.period);
  expect(asked).toHaveLength(2);
  for (const aql of asked) {
    expect(aql).toContain("@2026-12-01");
    expect(aql).toContain("@2026-12-31");
  }
  expect(scopes).toEqual([["shop", "web"]]);
});

it("keeps a period that holds a complete day, and says nothing of it", async () => {
  const { read } = reads({
    today: () => "2027-01-02",
    read: () => Promise.resolve({ today: "2027-01-02", through: "2027-01-01" }),
  });
  expect((await read("total", "month_to_date")).period).toEqual({
    name: "month_to_date",
    from: "2027-01-01",
    to: "2027-01-02",
  });
  expect((await read("undated", "month_to_date")).period).toBeNull();
});
