import { figureAql, scalarAql } from "@metrics-book/charts/page-queries";
import { exportScopedInput } from "./page-export-conditions.js";
import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { waterfallOf, waterfallRequests } from "@metrics-book/charts/waterfall";
import { pageExportPeriods } from "./page-export-periods.js";
import { planPage, type ScalarAsk, type PlannedQuery } from "./page-plan.js";
import {
  exportedSections,
  exportScoped,
  waterfallExportPlan,
} from "./page-read-export.js";

const scope: NonNullable<Principal["page_export"]> = {
  id: "00000000-0000-4000-8000-000000000001",
  catalog_datasets: ["sales", "finance"],
  query_datasets: ["sales"],
  row_scopes: {},
  alert_sources: {},
  record_sources: {},
  alert_rules: [],
  reference_date: "2026-11-30",
  format: "pdf",
  conditions: [
    { dataset: "sales", condition: "orders.ordered_at >= @date(2026-11-01)" },
    { dataset: "finance", condition: "ledger.booked_at >= @date(2026-11-01)" },
  ],
  filters: [{ field: "orders.country", operator: "is", values: ["DK"] }],
};
const query = (
  dataset: string,
  filters: NonNullable<PlannedQuery["input"]>["filters"],
): PlannedQuery => ({
  dataset,
  aql: "explore { measures { value: revenue } }",
  input: { filters, conditions: [], sorts: [], dateDrills: [] },
  priority: 0,
  parts: [{ block: "0.0", part: "value", priority: 0, column: null }],
});

it("runs an export's queries with its pinned periods added", () => {
  const { planned, outside } = exportScoped(scope, [
    query("sales", [
      { field: "orders.country", operator: "is", values: ["DK"] },
    ]),
  ]);
  expect(outside).toEqual([]);
  expect(planned[0]?.input?.conditions).toEqual([
    { expr: "orders.ordered_at >= @date(2026-11-01)" },
  ]);
});

it("refuses a query on a dataset the export may not query, before it runs", () => {
  const { planned, outside } = exportScoped(scope, [
    query("finance", [
      { field: "orders.country", operator: "is", values: ["DK"] },
    ]),
  ]);
  expect(planned).toEqual([]);
  expect(outside).toMatchObject([
    {
      block: "0.0",
      part: "value",
      error: { status: 403, code: "forbidden", value: "finance" },
    },
  ]);
});

it("refuses a query that drops or changes the export's own filters", () => {
  for (const filters of [
    [],
    [{ field: "orders.country", operator: "is", values: ["SE"] }],
    [{ field: "orders.country", operator: "is_not", values: ["DK"] }],
    // The very filter, but in a group a row need not match.
    [
      {
        or: [
          {
            filters: [
              { field: "orders.country", operator: "is", values: ["DK"] },
            ],
          },
        ],
      },
    ],
  ]) {
    const { planned, outside } = exportScoped(scope, [query("sales", filters)]);
    expect(planned).toEqual([]);
    expect(outside).toHaveLength(1);
  }
});

it("plans only the blocks the export's format draws, each in its place", () => {
  const page = {
    exports: ["pdf", "markdown"],
    sections: [
      {
        blocks: [
          { prose: { text: "a" } },
          { prose: { text: "b", exports: ["markdown"] } },
          { prose: { text: "c", exports: ["pdf"] } },
        ],
      },
    ],
  } as unknown as Parameters<typeof exportedSections>[0];
  expect(exportedSections(page, undefined)).toBe(page.sections);
  expect(exportedSections(page, "pdf")[0]?.blocks).toEqual([
    { prose: { text: "a" } },
    {},
    { prose: { text: "c", exports: ["pdf"] } },
  ]);
});

it("grants a preceding day only to the approved opening query and its exact filters", () => {
  const base = query("sales", scope.filters);
  const input = base.input;
  if (!input) throw new Error("Expected the page filters");
  const period = "orders.day >= @2026-11-01";
  const range = { start: "2026-10-31", end: "2026-10-31" };
  const extra = "(orders.day >= @2026-10-31 and orders.day <= @2026-10-31)";
  const opening = {
    ...base,
    aql: scalarAql("revenue", "orders.day", range),
    exportWaterfall: ["revenue"],
    parts: [
      {
        block: "0.2",
        part: "waterfall:current:opening",
        priority: 2,
        column: "value",
      },
    ],
  };
  const grant = {
    ...scope,
    conditions: [
      {
        dataset: "sales",
        condition: period,
        waterfall: [{ date: "orders.day", range, metrics: ["revenue"] }],
      },
    ],
  };
  const read = (candidate: PlannedQuery) =>
    exportScoped(grant, [candidate]).planned[0];
  expect(read(opening)).toMatchObject({
    exportWaterfall: ["revenue"],
    input: { conditions: [{ expr: extra }] },
  });
  for (const candidate of [
    { ...opening, aql: opening.aql.replace("revenue", "orders") },
    { ...opening, parts: base.parts },
    { ...opening, dataset: "finance" },
    {
      ...opening,
      input: {
        ...input,
        filters: [
          ...scope.filters,
          { field: "orders.store", operator: "is", values: ["a"] },
        ],
      },
    },
    { ...opening, input: { ...input, conditions: [{ expr: "true" }] } },
  ]) {
    expect(read(candidate)).toBeUndefined();
    expect(exportScoped(grant, [candidate]).outside).toHaveLength(1);
  }
  expect(read(base)?.input?.conditions).toEqual([{ expr: period }]);
  const reader: Principal = {
    id: "reader",
    kind: "person",
    client_id: null,
    via: "browser",
    roles: [],
    attributes: {},
    page_export: grant,
  };
  expect(
    exportScopedInput(reader, base.dataset, base.input)?.conditions,
  ).toEqual([{ expr: period }]);
  const planned = read(opening);
  expect(
    exportScopedInput(reader, base.dataset, planned?.input, {
      aql: opening.aql,
      metrics: opening.exportWaterfall,
    })?.conditions,
  ).toEqual([{ expr: extra }]);
});

it.each([false, true])(
  "uses each waterfall metric's date with a shared dataset and custom own dates %s",
  async (ownDates) => {
    const dataset = "sales";
    const count = { dataset, metric: "balance" };
    const flow = { dataset, metric: "sales_count" };
    const otherFlow = {
      dataset,
      metric: "renewals",
      where: [{ field: "orders.channel", label: "Channel", values: ["shop"] }],
    };
    const terms = [
      flow,
      otherFlow,
      ...Array.from({ length: 30 }, (_, i) => ({
        dataset,
        metric: "movement_" + String(i),
      })),
    ];
    const inputs = {
      count,
      steps: Array.from({ length: 8 }, (_, i) => ({
        terms: terms.slice(i * 4, i * 4 + 4),
        label: "Step " + String(i),
      })),
    };
    const dateOf = (name: string) =>
      name.endsWith(".balance") ? "stock.snapshot_date" : "orders.sale_date";
    const catalog = {
      getMetric: (_: Principal, { name }: { name: string }) =>
        Promise.resolve({ values: { date: dateOf(name) } }),
      getDataset: () => Promise.resolve({ truncated: false, metrics: [] }),
    };
    const range = { start: "2026-11-01", end: "2026-11-30" };
    const comparison = { start: "2025-11-01", end: "2025-11-30" };
    const period = { range, comparison, today: "2026-12-01" };
    const dates = await pageExportPeriods(
      {} as Principal,
      catalog,
      [
        {
          blocks: [
            { waterfall: inputs },
            ...(ownDates
              ? [
                  {
                    custom: {
                      datasets: [dataset],
                      script: "ahead",
                      period: false,
                    },
                  },
                ]
              : []),
          ],
        },
      ],
      [range, comparison],
      [],
      period,
    );
    const grant = { ...scope, conditions: dates };
    const spec = waterfallOf(inputs);
    if (!spec) throw new Error("Expected a waterfall");
    const requests = waterfallRequests(spec, period);
    const asks: ScalarAsk[] = requests.map(({ ref, part, range }) => ({
      kind: "scalar",
      block: "0.0",
      priority: 0,
      dataset,
      part,
      range,
      date: dateOf(dataset + "." + ref.metric),
      metric: figureAql(ref),
      input: query(dataset, scope.filters).input,
    }));
    const plan = planPage(asks, {
      ruled: () => false,
      waterfall: waterfallExportPlan(grant, [range, comparison]),
    });
    const { planned, outside } = exportScoped(grant, plan);
    expect(outside).toEqual([]);
    expect(
      planned
        .flatMap(({ parts }) => parts)
        .map(({ part }) => part)
        .sort(),
    ).toEqual(asks.map(({ part }) => part).sort());
    const reader = { page_export: grant } as Principal;
    for (const item of planned) {
      expect(item.input?.filters).toEqual(scope.filters);
      const first = asks.find(({ part }) => part === item.parts[0]?.part);
      if (!first) throw new Error("Expected a planned part");
      const conditions = ownDates
        ? []
        : [
            {
              expr: `(${first.date} >= @${first.range.start} and ${first.date} <= @${first.range.end})`,
            },
          ];
      expect(item.input?.conditions).toEqual(conditions);
      expect(
        exportScopedInput(
          reader,
          dataset,
          item.input,
          item.exportWaterfall
            ? { aql: item.aql, metrics: item.exportWaterfall }
            : undefined,
        )?.conditions,
      ).toEqual(conditions);
      if (!ownDates) {
        expect(item.exportWaterfall?.length).toBeGreaterThan(0);
        expect(
          exportScopedInput(
            reader,
            dataset,
            query(dataset, scope.filters).input,
          )?.conditions,
        ).toHaveLength(2);
      } else expect(item.exportWaterfall).toBeUndefined();
    }
    if (!ownDates) {
      // The three movements use the same field and period and can share a query.
      expect(planned).toHaveLength(6);
      expect(
        planned.some(({ aql }) => aql.includes("orders.channel == 'shop'")),
      ).toBe(true);
      expect(planned.filter(({ parts }) => parts.length === 32)).toHaveLength(
        2,
      );
      for (const hidden of [
        new Set([0]),
        new Set([15]),
        new Set([31]),
        new Set(terms.map((_, i) => i).filter((i) => i % 3 === 1)),
      ]) {
        const omitted = new Set(
          terms.filter((_, i) => hidden.has(i)).map(figureAql),
        );
        const remaining = asks.filter(({ metric }) => !omitted.has(metric));
        const subset = exportScoped(
          grant,
          planPage(remaining, {
            ruled: () => false,
            waterfall: waterfallExportPlan(grant, [range, comparison]),
          }),
        );
        expect(subset.outside).toEqual([]);
        expect(subset.planned).toHaveLength(6);
        expect(
          subset.planned
            .flatMap(({ parts }) => parts)
            .map(({ part }) => part)
            .sort(),
        ).toEqual(remaining.map(({ part }) => part).sort());
      }
      const visible = planned.find(({ parts }) => parts.length === 32);
      if (!visible?.exportWaterfall)
        throw new Error("Expected grouped waterfall movements");
      const forged = {
        ...visible,
        aql: visible.aql.replace("sales_count", "other_metric"),
        exportWaterfall: visible.exportWaterfall.map((metric) =>
          metric === "sales_count" ? "other_metric" : metric,
        ),
      };
      expect(exportScoped(grant, [forged]).planned).toEqual([]);
    }
  },
);
