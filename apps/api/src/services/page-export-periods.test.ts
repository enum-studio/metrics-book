import { expect, it, vi } from "vitest";
import type { Principal } from "../access/principal.js";
import type { PageAnswer } from "./pages.js";
import { pageExportPeriods } from "./page-export-periods.js";

const principal: Principal = {
  kind: "person",
  id: "reader",
  client_id: "cli",
  via: "api",
  roles: ["viewer"],
  attributes: {},
};
const ranges = [
  { start: "2026-11-01", end: "2026-11-25" },
  { start: "2025-11-01", end: "2025-11-25" },
];
const sections: PageAnswer["sections"] = [
  {
    blocks: [
      { custom: { datasets: ["sales"], script: "draw" } },
      {
        kpi_tiles: {
          metrics: [
            { dataset: "sales", metric: "net_sales" },
            { dataset: "sales", metric: "net_sales" },
          ],
        },
      },
    ],
  },
];

it("pins custom SDK datasets to both periods and resolves repeated metric metadata once", async () => {
  const getMetric = vi.fn(() =>
    Promise.resolve({ values: { date: "orders.date" } }),
  );
  const getDataset = vi.fn(() =>
    Promise.resolve({
      truncated: false,
      metrics: [{ name: "net_sales" }, { name: "orders" }],
    }),
  );
  const scope = await pageExportPeriods(
    principal,
    { getMetric, getDataset },
    sections,
    ranges,
    [],
  );
  expect(getMetric).toHaveBeenCalledTimes(2);
  expect(getDataset).toHaveBeenCalledWith(principal, { name: "sales" });
  expect(getMetric).toHaveBeenCalledWith(principal, {
    name: "sales.net_sales",
  });
  expect(scope).toEqual([
    {
      dataset: "sales",
      condition:
        "(orders.date >= @2026-11-01 and orders.date <= @2026-11-25) or (orders.date >= @2025-11-01 and orders.date <= @2025-11-25)",
    },
  ]);
});

it("pins no dates for the datasets of a drawing that sets its own days, and still pins the others", async () => {
  const getDataset = vi.fn(() =>
    Promise.resolve({ truncated: false, metrics: [{ name: "net_sales" }] }),
  );
  const scope = await pageExportPeriods(
    principal,
    {
      getMetric: () => Promise.resolve({ values: { date: "orders.date" } }),
      getDataset,
    },
    [
      ...sections,
      {
        blocks: [
          { custom: { datasets: ["sales"], script: "ahead", period: false } },
          { custom: { datasets: ["stock"], script: "draw" } },
        ],
      },
    ],
    ranges,
    [],
  );
  expect(scope.map(({ dataset }) => dataset)).toEqual(["stock"]);
  // The drawing itself refuses a cut catalog, so its export does first.
  await expect(
    pageExportPeriods(
      principal,
      {
        getMetric: () => Promise.resolve({ values: null }),
        getDataset: () => Promise.resolve({ truncated: true, metrics: [] }),
      },
      [{ blocks: [{ custom: { datasets: ["sales"], period: false } }] }],
      ranges,
      [],
    ),
  ).rejects.toMatchObject({ code: "metric_values.not_offered" });
});

it.each(["truncated", "conflicting"])(
  "refuses %s custom date metadata",
  async (kind) => {
    const catalog = {
      getDataset: () =>
        Promise.resolve({
          truncated: kind === "truncated",
          metrics: [{ name: "other" }],
        }),
      getMetric: (_as: Principal, { name }: { name: string }) =>
        Promise.resolve({
          values: {
            date: name === "sales.other" ? "orders.shipped" : "orders.date",
          },
        }),
    };
    await expect(
      pageExportPeriods(principal, catalog, sections, ranges, []),
    ).rejects.toMatchObject({
      status: 400,
      code: "metric_values.not_offered",
      field: "datasets",
      value: "sales",
    });
  },
);

it("leaves a dataset without a configured date nontemporal", async () => {
  expect(
    await pageExportPeriods(
      principal,
      {
        getDataset: () =>
          Promise.resolve({ truncated: false, metrics: [{ name: "count" }] }),
        getMetric: () => Promise.resolve({ values: null }),
      },
      [{ blocks: [{ custom: { datasets: ["products"] } }] }],
      ranges,
      [],
    ),
  ).toEqual([]);
});

it("widens only the datasets a trend draws with that trend's ranges", async () => {
  const sales = { dataset: "sales", metric: "net_sales" };
  const stock = { dataset: "stock", metric: "units" };
  const window = { start: "2025-12-01", end: "2026-11-25" };
  const lastYear = { start: "2024-12-01", end: "2025-11-25" };
  const scope = await pageExportPeriods(
    principal,
    {
      getMetric: () => Promise.resolve({ values: { date: "day" } }),
      getDataset: () => Promise.resolve({ truncated: false, metrics: [] }),
    },
    [
      {
        blocks: [
          { trend: { metrics: [sales], grain: "month", window: 12 } },
          { kpi_tiles: { metrics: [stock] } },
        ],
      },
    ],
    ranges,
    [
      { metrics: [sales], ranges: [window, lastYear] },
      // A repeated range is pinned once.
      { metrics: [sales], ranges: [window, ranges[0] ?? window] },
    ],
  );
  const page =
    "(day >= @2026-11-01 and day <= @2026-11-25) or (day >= @2025-11-01 and day <= @2025-11-25)";
  expect(scope).toEqual([
    {
      dataset: "sales",
      condition: `${page} or (day >= @2025-12-01 and day <= @2026-11-25) or (day >= @2024-12-01 and day <= @2025-11-25)`,
    },
    { dataset: "stock", condition: page },
  ]);
});

it.each([false, true])(
  "adds the opening day only to the balance when an orders drawing sets its own dates: %s",
  async (ownDates) => {
    const range = { start: "2026-11-01", end: "2026-11-25" };
    const count = { dataset: "stock", metric: "balance" };
    const term = { dataset: "orders", metric: "received" };
    const scope = await pageExportPeriods(
      principal,
      {
        getMetric: () => Promise.resolve({ values: { date: "days.date" } }),
        getDataset: () => Promise.resolve({ truncated: false, metrics: [] }),
      },
      [
        {
          blocks: [
            { waterfall: { count, steps: [{ terms: [term] }] } },
            ...(ownDates
              ? [
                  {
                    custom: {
                      datasets: ["orders"],
                      script: "ahead",
                      period: false,
                    },
                  },
                ]
              : []),
          ],
        },
      ],
      [range],
      [],
      { range, comparison: null, today: "2026-12-01" },
    );
    const dates = "(days.date >= @2026-11-01 and days.date <= @2026-11-25)";
    expect(scope).toEqual([
      {
        dataset: "stock",
        condition: dates,
        waterfall: [
          {
            metrics: ["balance"],
            date: "days.date",
            range: { start: "2026-10-31", end: "2026-10-31" },
          },
        ],
      },
      ...(ownDates ? [] : [{ dataset: "orders", condition: dates }]),
    ]);
  },
);
