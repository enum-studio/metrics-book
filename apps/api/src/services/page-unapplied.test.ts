import { describe, expect, it } from "vitest";
import {
  unappliedFigures,
  type NarrowedPage,
  type UnappliedLookups,
} from "./page-unapplied.js";

const MARKET = "markets.market";
const DATE = "orders.date";
const orders = { dataset: "sales", metric: "number_of_orders" };
const partners = { dataset: "sales", metric: "number_of_partners" };

const page = (
  blocks: Readonly<Record<string, Readonly<Record<string, unknown>>>>[],
  rest: Partial<NarrowedPage> = {},
): NarrowedPage => ({
  sections: [{ blocks }],
  filters: [{ field: MARKET, operator: "is", values: ["DK"] }],
  definitions: [{ name: "area", dimension: MARKET }],
  entity: null,
  ...rest,
});

/** Nothing reaches number_of_partners; everything reaches the rest. */
const lookups = (more: Partial<UnappliedLookups> = {}): UnappliedLookups => ({
  date: () => Promise.resolve(DATE),
  missed: (_dataset, metrics, fields) =>
    Promise.resolve(
      metrics
        .filter((metric) => metric === partners.metric)
        .flatMap((metric) =>
          fields.map((field) => ({
            metric,
            field,
            named: true,
            hidden: false,
          })),
        ),
    ),
  ...more,
});

const missedFilter = {
  block: "0.0",
  ...partners,
  field: MARKET,
  kind: "filter",
  filter: "area",
};

describe("unappliedFigures", () => {
  it.each([
    ["kpi_tiles", { metrics: [orders, partners] }],
    ["trend", { metrics: [partners] }],
    ["notice", { metric: partners }],
    ["waterfall", { steps: [{ terms: [orders, partners] }] }],
    ["profit_and_loss", { lines: [{ lines: [{ metric: partners }] }] }],
    ["custom", { metrics: [partners] }],
  ])("names what the filter misses in a %s block", async (kind, inputs) => {
    expect(
      await unappliedFigures(page([{ [kind]: inputs }]), lookups()),
    ).toEqual([missedFilter]);
  });

  it("names the rows and the period of a table, a pivot and a map", async () => {
    const found = await unappliedFigures(
      page(
        [
          {
            table: {
              rows: MARKET,
              columns: [orders, partners],
              // Named for a drawing's words, never read.
              metrics: [{ dataset: "other", metric: partners.metric }],
            },
          },
          { table: { rows: MARKET, columns: [partners], period: false } },
          {
            pivot: {
              rows: MARKET,
              columns: "orders.channel",
              metrics: [orders, partners],
            },
          },
          { map: { points: "stores.store", metrics: [partners] } },
          {
            map: {
              points: "stores.store",
              metrics: [orders],
              heat: { points: "areas.area", metric: partners },
            },
          },
        ],
        { filters: [] },
      ),
      lookups(),
    );
    expect(
      found.map(({ block, kind, field, metric, dataset }) => [
        block,
        kind,
        field,
        `${dataset}.${metric}`,
      ]),
    ).toEqual(
      [
        ["0.0", "period", DATE],
        ["0.0", "rows", MARKET],
        ["0.1", "rows", MARKET],
        ["0.2", "period", DATE],
        ["0.2", "rows", MARKET],
        ["0.2", "rows", "orders.channel"],
        ["0.3", "rows", "stores.store"],
        ["0.4", "rows", "areas.area"],
      ].map((each) => [...each, "sales.number_of_partners"]),
    );
  });

  it("names the entity a page is open for, in its header too", async () => {
    const entity = { name: "market", dimension: MARKET };
    const header = {
      dataset: "sales",
      facts: [{ label: "Tier", dimension: "partners.tier" }, partners],
    } as unknown as NonNullable<NarrowedPage["header"]>;
    expect(
      await unappliedFigures(
        page([{ kpi_tiles: { metrics: [partners] } }], {
          filters: [],
          entity,
          header,
        }),
        lookups(),
      ),
    ).toEqual([
      { ...missedFilter, block: "header", filter: "market" },
      { ...missedFilter, filter: "market" },
    ]);
  });

  it("never names or asks about a metric the reader may not see", async () => {
    const asked: string[] = [];
    const missed: UnappliedLookups["missed"] = (_dataset, metrics) => {
      asked.push(...metrics);
      return Promise.resolve([]);
    };
    const shown = page([{ kpi_tiles: { metrics: [orders, partners] } }]);
    await unappliedFigures(shown, {
      missed,
      date: ({ metric }) =>
        metric === partners.metric
          ? Promise.reject(new Error("Not found"))
          : Promise.resolve(DATE),
    });
    await unappliedFigures(
      shown,
      lookups({
        missed,
        withheld: ({ metric }) =>
          Promise.resolve(metric === partners.metric ? {} : null),
      }),
    );
    expect(asked).toEqual([orders.metric, orders.metric]);
  });

  it("leaves out a hidden metric only where a script lists it", async () => {
    const found = await unappliedFigures(
      page([
        { custom: { metrics: [partners, orders] } },
        { kpi_tiles: { metrics: [partners] } },
        { table: { rows: MARKET, columns: [partners], draw: "bars" } },
      ]),
      lookups({
        missed: (_dataset, metrics, fields) =>
          Promise.resolve(
            metrics.flatMap((metric) =>
              fields.map((field) => ({
                metric,
                field,
                named: true,
                hidden: metric === partners.metric,
              })),
            ),
          ),
      }),
    );
    expect(
      found
        .filter(({ kind }) => kind === "filter")
        .map(({ block, metric }) => [block, metric]),
    ).toEqual([
      ["0.0", orders.metric],
      ["0.1", partners.metric],
      ["0.2", partners.metric],
    ]);
  });

  it("says once that something is missed where the reader sees its fields masked", async () => {
    const found = await unappliedFigures(
      page([{ table: { rows: MARKET, columns: [partners], period: false } }], {
        filters: [MARKET, "stores.store"].map((field) => ({
          field,
          operator: "is" as const,
          values: ["DK"],
        })),
      }),
      lookups({
        missed: (_dataset, metrics, fields) =>
          Promise.resolve(
            metrics.flatMap((metric) =>
              fields.map((field) => ({
                metric,
                field,
                named: false,
                hidden: false,
              })),
            ),
          ),
      }),
    );
    expect(found).toEqual([
      { block: "0.0", ...partners, kind: "filter" },
      { block: "0.0", ...partners, kind: "rows" },
    ]);
  });

  it("asks nothing where nothing narrows the page, and reads only the blocks asked for", async () => {
    const tiles = { kpi_tiles: { metrics: [partners] } };
    expect(
      await unappliedFigures(page([tiles], { filters: [] }), {
        ...lookups(),
        missed: () => Promise.reject(new Error("Not asked here")),
      }),
    ).toEqual([]);
    expect(
      await unappliedFigures(page([tiles, tiles]), lookups(), new Set(["0.1"])),
    ).toEqual([{ ...missedFilter, block: "0.1" }]);
  });
});
