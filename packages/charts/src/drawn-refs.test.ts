import { describe, expect, it } from "vitest";
import { drawnRefsOf, filtersOfBlock, metricsOfBlock } from "./drawn-refs.js";
import { filtersFor, pageFilters } from "./page-filters.js";
import { tableWaiting } from "./page-queries.js";

const sales = (metric: string) => ({ dataset: "sales", metric });

describe("drawnRefsOf", () => {
  it("reads the metrics of each built-in kind, once, in reading order", () => {
    expect(
      drawnRefsOf("kpi_tiles", {
        metrics: [sales("net_sales"), sales("orders"), sales("net_sales")],
      }),
    ).toEqual([sales("net_sales"), sales("orders")]);
    expect(drawnRefsOf("notice", { metric: sales("orders") })).toEqual([
      sales("orders"),
    ]);
    expect(drawnRefsOf("equation", { metric: sales("orders") })).toEqual([
      sales("orders"),
    ]);
  });

  it("takes a table's metric columns and leaves its dimension columns", () => {
    expect(
      drawnRefsOf("table", {
        columns: ["sales.market", sales("net_sales"), { dataset: "ops" }],
      }),
    ).toEqual([sales("net_sales")]);
  });

  it("takes the metrics a table lists as well, once each and at most 30 of them", () => {
    expect(
      drawnRefsOf("table", {
        columns: [sales("net_sales")],
        metrics: [sales("orders"), sales("net_sales")],
      }),
    ).toEqual([sales("net_sales"), sales("orders")]);
    const many = Array.from({ length: 31 }, (_, index) => sales(`m${index}`));
    expect(drawnRefsOf("table", { columns: [], metrics: many })).toHaveLength(
      30,
    );
    expect(drawnRefsOf("table", { columns: [] })).toEqual([]);
  });

  it("takes the lines of a statement, and nothing for a kind a drawing never reads", () => {
    expect(
      drawnRefsOf("profit_and_loss", {
        lines: [{ metric: sales("net_sales"), label: "Net" }],
      }).map(({ metric }) => metric),
    ).toContain("net_sales");
    // A block that cannot be drawn names nothing a drawing is told of.
    expect(
      drawnRefsOf("waterfall", { count: sales("stock"), steps: [] }),
    ).toEqual([]);
  });

  it("takes a custom block's own metrics key, at most 30, and nothing without it", () => {
    expect(drawnRefsOf("custom", { metrics: [sales("net_sales")] })).toEqual([
      sales("net_sales"),
    ]);
    expect(drawnRefsOf("custom", {})).toEqual([]);
    expect(drawnRefsOf("custom", { metrics: [] })).toEqual([]);
    // The settings and the datasets a block lists name no metric.
    expect(
      drawnRefsOf("custom", {
        datasets: ["sales"],
        settings: [{ name: "metric", value: "net_sales" }],
      }),
    ).toEqual([]);
    const many = Array.from({ length: 31 }, (_, index) => sales(`m${index}`));
    expect(drawnRefsOf("custom", { metrics: many })).toHaveLength(30);
    expect(drawnRefsOf("custom", { metrics: many }).at(-1)).toEqual(
      sales("m29"),
    );
  });

  it("marks a metric the block narrows itself, even when another entry does not", () => {
    const limited = (metric: string) => ({
      ...sales(metric),
      where: { channel: ["web"] },
    });
    expect(
      drawnRefsOf("kpi_tiles", {
        metrics: [
          limited("net_sales"),
          sales("orders"),
          { ...sales("orders"), where: [] },
        ],
      }),
    ).toEqual([{ ...sales("net_sales"), limited: true }, sales("orders")]);
    // Narrowed once is narrowed: the first entry does not stand for the rest.
    expect(
      drawnRefsOf("trend", {
        metrics: [sales("net_sales"), limited("net_sales")],
      }),
    ).toEqual([{ ...sales("net_sales"), limited: true }]);
  });
});

it("ends a table's changes on the day of the columns that show one, not of every column", () => {
  const columns = [{ ...sales("net_sales"), change: "percent" }, sales("late")];
  expect(metricsOfBlock("table", { columns })).toEqual(["sales.net_sales"]);
  // A drawing works out what it likes from every column it is given.
  expect(metricsOfBlock("table", { columns, draw: "bars" })).toEqual([
    "sales.net_sales",
    "sales.late",
  ]);
});

describe("a block's days where one source is days behind", () => {
  const days = {
    today: "2026-12-23",
    through: "2026-12-22",
    late: { "sales.cost": "2026-12-19" },
  };
  const page = pageFilters(
    [
      { name: "period", kind: "period", default: "month_to_date" },
      { name: "compare", kind: "compare", default: "prior_year" },
    ],
    {},
    { ...days, weekStarts: "monday", shown: ["period", "compare"] },
  );
  const cost = sales("cost");
  const lateEnd = filtersFor(page, ["sales.cost"]).whole?.end;

  it("keeps every day for a list of figures, so each takes its own as the page read plans it", () => {
    expect(lateEnd).toBe("2026-12-19");
    for (const kind of ["metrics", "areas"]) {
      const block = filtersOfBlock(kind, {}, page);
      expect(filtersFor(block, ["sales.cost"]).whole?.end).toBe(lateEnd);
      expect(filtersFor(block, ["sales.orders"]).whole?.end).toBe("2026-12-22");
    }
  });

  it("ends an explained metric on its own day, as the api does without dates", () => {
    for (const kind of ["bridge", "drivers"])
      expect(filtersOfBlock(kind, { metric: cost }, page).days).toEqual({
        today: "2026-12-23",
        through: "2026-12-19",
      });
  });

  it("tells a script that names no metric nothing of a late one", () => {
    for (const block of [
      filtersOfBlock("custom", { script: "walk" }, page),
      filtersOfBlock("prose", { draw: "walk" }, page),
      filtersOfBlock("kpi_tiles", { metrics: [sales("orders")] }, page),
    ])
      expect(block.days).toEqual({
        today: "2026-12-23",
        through: "2026-12-22",
      });
  });
});

describe("a block that sets a metric against its plan", () => {
  const page = pageFilters(
    [
      { name: "period", kind: "period", default: "month_to_date" },
      { name: "compare", kind: "compare", default: "prior_year" },
    ],
    {},
    {
      today: "2026-12-27",
      through: "2026-12-26",
      weekStarts: "monday",
      shown: ["period", "compare"],
    },
  );
  const refs = [
    sales("orders"),
    sales("plan_orders"),
    sales("plan_variance_of_orders"),
  ];
  const ends = (kind: string, inputs: Record<string, unknown>) =>
    filtersOfBlock(kind, inputs, page).range.end;

  it("ends all its numbers on the last complete day, whatever draws it", () => {
    for (const [kind, inputs] of [
      ["trend", { metrics: refs }],
      ["trend", { metrics: refs, draw: "bullet" }],
      ["custom", { metrics: refs }],
      ["pivot", { metrics: refs }],
      ["map", { metrics: refs }],
      // The plan's column shows no change, and still belongs to the table.
      [
        "table",
        { columns: [{ ...sales("orders"), change: "percent" }, refs[1]] },
      ],
      ["profit_and_loss", { lines: refs.map((metric) => ({ metric })) }],
    ] as const)
      expect(ends(kind, inputs), kind).toBe("2026-12-26");
  });

  it("keeps a table's day so far where no day is complete, and leaves its plan out", () => {
    const first = pageFilters(
      [{ name: "period", kind: "period", default: "month_to_date" }],
      {},
      {
        today: "2026-12-01",
        through: "2026-11-30",
        weekStarts: "monday",
        shown: ["period"],
      },
    );
    const columns = [...refs, { ...refs[1], dataset: "other" }];
    const table = filtersOfBlock("table", { columns }, first);
    expect(table.range).toEqual({ start: "2026-12-01", end: "2026-12-01" });
    expect(table.asked).toBeUndefined();
    expect(
      tableWaiting({ columns }, table, "sales").map(({ name }) => name),
    ).toEqual(["plan_orders", "plan_variance_of_orders", "plan_orders"]);
    // A chart holds nothing that day, and with a complete day nothing waits.
    const chart = filtersOfBlock("trend", { metrics: refs }, first);
    expect(chart.range.end).toBe("2026-11-30");
    const later = filtersOfBlock("table", { columns }, page);
    expect(tableWaiting({ columns }, later, "sales")).toEqual([]);
  });

  it("leaves a block without a plan, one with its own days and a balance as they were", () => {
    for (const [kind, inputs] of [
      ["trend", { metrics: [sales("orders")] }],
      ["trend", { metrics: [sales("plan_orders")] }],
      ["custom", { metrics: refs, period: false }],
      ["table", { columns: refs, period: false }],
      ["trend", { metrics: refs, period: false }],
      ["bridge", { metric: refs[2] }],
      ["drivers", { metric: refs[2] }],
    ] as const)
      expect(ends(kind, inputs), kind).toBe("2026-12-27");
  });

  it("leaves each tile of a block without a period its own days", () => {
    const tiles = filtersOfBlock(
      "kpi_tiles",
      { metrics: refs, period: false },
      page,
    );
    for (const { metric } of refs)
      expect(filtersFor(tiles, [`sales.${metric}`]).asked).toBeUndefined();
  });

  it("gives a custom block the day so far where no day is complete", () => {
    const first = pageFilters(
      [{ name: "period", kind: "period", default: "month_to_date" }],
      {},
      {
        today: "2026-12-01",
        through: "2026-11-30",
        weekStarts: "monday",
        shown: ["period"],
      },
    );
    expect(filtersOfBlock("custom", { metrics: refs }, first).range).toEqual({
      start: "2026-12-01",
      end: "2026-12-01",
    });
    // Also where only its own source is behind.
    const late = pageFilters(
      [{ name: "period", kind: "period", default: "month_to_date" }],
      {},
      {
        today: "2026-12-02",
        through: "2026-12-01",
        late: { "sales.orders": "2026-11-30" },
        weekStarts: "monday",
        shown: ["period"],
      },
    );
    const own = filtersOfBlock("custom", { metrics: refs }, late);
    expect(own.range).toEqual({ start: "2026-12-01", end: "2026-12-02" });
    expect(own.soFar).toBe(true);
  });

  it("ends a gap's tile on the day of its metric, which the block need not show", () => {
    const tiles = (late: string) =>
      filtersFor(
        filtersOfBlock(
          "kpi_tiles",
          { metrics: [refs[2]] },
          {
            ...page,
            days: {
              today: "2026-12-27",
              through: "2026-12-26",
              late: { [late]: "2026-12-20" },
            },
          },
        ),
        ["sales.plan_variance_of_orders"],
      ).range.end;
    expect(tiles("sales.orders")).toBe("2026-12-20");
    expect(tiles("sales.plan_variance_of_orders")).toBe("2026-12-26");
  });

  it("holds back only the tiles of the comparison", () => {
    const tiles = filtersOfBlock(
      "kpi_tiles",
      { metrics: [...refs, sales("net_sales")] },
      page,
    );
    const end = (metric: string) =>
      filtersFor(tiles, [`sales.${metric}`]).range.end;
    for (const { metric } of refs) expect(end(metric)).toBe("2026-12-26");
    expect(end("net_sales")).toBe("2026-12-27");
  });
});
