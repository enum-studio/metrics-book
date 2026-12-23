import type { PeriodFilters } from "@metrics-book/charts/page-filters";
import { figureAql, scalarAql } from "@metrics-book/charts/page-queries";
import { entityReads } from "./page-asks.js";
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

it("reads what a page says of its entity without the page's period or filters, and nothing else", () => {
  const entity = { field: "orders.store", operator: "is", values: ["S-1"] };
  const reads = entityReads(
    {
      parameter: { choices: { dataset: "sales", label: "stores.name" } },
      header: {
        dataset: "sales",
        status: "stores.stage",
        image: "stores.photo",
        facts: [
          { dimension: "stores.city", label: "City" },
          { metric: "revenue", dataset: "sales" },
        ],
      },
      sections: [
        {
          blocks: [
            {
              statement: {
                label: "stores.name",
                dataset: "sales",
                facts: ["stores.city"],
              },
            },
            { statement: {} },
          ],
        },
      ],
    },
    entity,
    scope.filters,
  );
  // The header holds no measure and drops the page's filters; a statement keeps them.
  expect(reads).toEqual([
    {
      dataset: "sales",
      aql: "explore { dimensions { entity_key: orders.store, entity_name: stores.name, value_0: stores.stage, value_1: stores.city } }",
      filters: [entity],
    },
    {
      dataset: "sales",
      aql: "explore { dimensions { entity_key: orders.store, value_0: stores.photo } }",
      filters: [entity],
    },
    {
      dataset: "sales",
      aql: "explore { dimensions { entity_name: stores.name, fact_0: stores.city } }",
      filters: [...scope.filters, entity],
    },
  ]);
  const [header] = reads;
  if (!header) throw new Error("Expected the header's query");
  const grant = {
    ...scope,
    filters: [...scope.filters, entity],
    entity_reads: reads,
  };
  const pinned = "orders.ordered_at >= @date(2026-11-01)";
  const asked: PlannedQuery = {
    ...query("sales", grant.filters),
    aql: header.aql,
    entityRead: true,
  };
  const own = { filters: [entity], conditions: [], sorts: [], dateDrills: [] };
  expect(exportScoped(grant, [asked]).planned).toMatchObject([
    { entityRead: true, input: own },
  ]);
  // Without the mark, the grant or its exact text, a query keeps the export's period.
  const held: [typeof grant | typeof scope, object][] = [
    [grant, { ...asked, entityRead: undefined }],
    [{ ...grant, entity_reads: [] }, asked],
    [scope, asked],
    [grant, { ...asked, aql: asked.aql.replace("stores.city", "stores.tax") }],
    // The same text on another dataset the export may query.
    [
      {
        ...grant,
        query_datasets: [...grant.query_datasets, "stock"],
        entity_reads: [{ ...header, dataset: "stock" }],
      },
      asked,
    ],
  ];
  for (const [given, candidate] of held) {
    const [planned] = exportScoped(given, [candidate as PlannedQuery]).planned;
    expect(planned?.input?.conditions).toEqual([{ expr: pinned }]);
    expect(planned).not.toHaveProperty("entityRead");
  }
  // A grant opens no dataset the export may not query.
  const elsewhere = exportScoped(
    { ...grant, entity_reads: [{ ...header, dataset: "finance" }] },
    [{ ...asked, dataset: "finance" }],
  );
  expect(elsewhere.planned).toEqual([]);
  expect(elsewhere.outside).toHaveLength(1);
  // The query service checks the whole query once more.
  const reader = { page_export: grant } as unknown as Principal;
  const bound = { aql: header.aql, entity: true } as const;
  expect(exportScopedInput(reader, "sales", own, bound)).toEqual(own);
  for (const [input, exact] of [
    [own, undefined],
    [own, { ...bound, aql: `${header.aql} ` }],
    [undefined, bound],
    [{ ...own, filters: [] }, bound],
    [{ ...own, filters: [{ ...entity, values: ["S-2"] }] }, bound],
    [{ ...own, filters: [entity, ...scope.filters] }, bound],
    [{ ...own, conditions: [{ expr: "true" }] }, bound],
    [{ ...own, filters: [{ ...entity, operator: "is_not" }] }, bound],
    [{ ...own, filters: [{ ...entity, modifier: "day" }] }, bound],
    [{ ...own, sorts: [{ field: "entity_name" }] }, bound],
    [{ ...own, dateDrills: [{ field: "orders.ordered_at" }] }, bound],
  ] as const)
    expect(
      exportScopedInput(
        reader,
        "sales",
        input as Parameters<typeof exportScopedInput>[2],
        exact,
      )?.conditions,
    ).toContainEqual({ expr: pinned });
  // Any other page has no entity to speak of.
  expect(entityReads({ parameter: null, sections: [] }, null, [])).toEqual([]);
});

it.each([
  [false, false],
  [true, false],
  // A period that holds today reads its complete days too, under grants of their own.
  [false, true],
])(
  "uses each waterfall metric's date with a shared dataset, custom own dates %s, and today in the period %s",
  async (ownDates, running) => {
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
    const period: PeriodFilters = {
      range,
      comparison,
      ...(running && { whole: { start: "2026-11-01", end: "2026-11-29" } }),
      period: running ? "month_to_date" : "last_month",
      compare: "prior_year",
      weekStarts: "monday",
      days: { today: running ? "2026-11-30" : "2026-12-01" },
    };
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
    // Measures that cannot share a query each keep every period under the grant.
    const apart = exportScoped(
      grant,
      planPage(asks, {
        ruled: () => false,
        waterfall: waterfallExportPlan(grant, [range, comparison]),
        apart: (group) =>
          [...new Set(group.map(({ metric }) => metric))].map((metric) =>
            group.filter((ask) => ask.metric === metric),
          ),
      }),
    );
    expect(apart.outside).toEqual([]);
    expect(
      apart.planned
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
      // The complete days open on the period's own first day.
      const queries = running ? 8 : 6;
      expect(planned).toHaveLength(queries);
      expect(
        planned.some(({ aql }) => aql.includes("orders.channel == 'shop'")),
      ).toBe(true);
      expect(planned.filter(({ parts }) => parts.length === 32)).toHaveLength(
        running ? 3 : 2,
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
        expect(subset.planned).toHaveLength(queries);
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
