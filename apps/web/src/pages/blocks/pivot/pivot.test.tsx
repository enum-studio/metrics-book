import type * as apiClient from "../../../api/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  ANONYMOUS_PIVOT_CELLS,
  pivotQuery,
  pivotText,
} from "@metrics-book/charts/page-queries";
import type { Page } from "../../data";
import { PageDefinition } from "../../definition-context";
import { pageFilters } from "../../filters";
import { pageBlocks } from "../registry";
import Prose from "../prose";
import { pivotGrid, pivotPartQuery, type PivotCell } from "./data";
import { MetricPicker, PivotGrid } from "./index";

vi.mock("../../../api/client", async (importOriginal) => {
  const original = await importOriginal<typeof apiClient>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
afterEach(() => vi.unstubAllGlobals());

const pivot = {
  rows: "dim_ecommerce_high_level__countries.shipping_country_code",
  columns: "dim_products_base__products.product_category",
  heat: true,
};
const cells: PivotCell[] = [
  { r: "Sweden", c: "Retail", v: 40 },
  { r: "Denmark", c: "Retail", v: 10 },
  { r: "Denmark", c: "Brand", v: 0 },
  { r: "Norway", c: "Brand", v: "25.5" },
];
const plain = (value: unknown) =>
  pivotText(value, null, { locale: "en", currency: "EUR" });

it.each([2, 4])(
  "gives a short name its full title with %i choices",
  (count) => {
    const metrics = [
      { dataset: "shop", metric: "sales", label: "Revenue" },
      ...["orders", "returns", "tax"].map((metric) => ({
        dataset: "shop",
        metric,
      })),
    ].slice(0, count);
    const html = renderToStaticMarkup(
      <MetricPicker
        pivot={{ ...pivot, metrics, dataset: "shop", totals: false }}
        open={metrics.map((_, at) => at)}
        index={0}
        choose={() => undefined}
        descriptors={{
          "shop.sales": {
            label: "Net sales after discounts",
            format: null,
            tags: [],
            values: null,
          },
        }}
        meanings={{
          metric: () => undefined,
          dimension: () => undefined,
          label: () => undefined,
        }}
      />,
    );
    expect(html).toContain(">Revenue<");
    expect(html).toMatch(
      count === 2
        ? /<button[^>]*title="Net sales after discounts"/
        : /<select[^>]*title="Net sales after discounts"/,
    );
  },
);

describe("the pivot grid", () => {
  it("sorts headings by label and keeps a missing cell apart from 0", () => {
    const grid = pivotGrid(cells);
    expect(grid.rows).toEqual(["Denmark", "Norway", "Sweden"]);
    expect(grid.columns).toEqual(["Brand", "Retail"]);
    expect(grid.has("Denmark", "Brand")).toBe(true);
    expect(grid.value("Denmark", "Brand")).toBe(0);
    expect(grid.has("Sweden", "Brand")).toBe(false);
    // The lowest shown number is step 0, the highest the last step.
    expect(grid.heat(0)).toBe(0);
    expect(grid.heat(40)).toBe(6);
    expect(grid.heat("25.5")).toBe(4);
    expect(grid.heat("2026-01-01")).toBeNull();
  });

  it("orders rows and columns by the project's value order, the rest after by label", () => {
    const grid = pivotGrid(cells, {
      rowOrder: ["Sweden", "Denmark"],
      columnOrder: ["Retail"],
    });
    expect(grid.rows).toEqual(["Sweden", "Denmark", "Norway"]);
    expect(grid.columns).toEqual(["Retail", "Brand"]);
    const html = renderToStaticMarkup(
      <PageDefinition.Provider
        value={
          {
            value_names: {
              [pivot.rows]: { order: ["Sweden"] },
              [pivot.columns]: { order: ["Retail"] },
            },
          } as unknown as Page
        }
      >
        <PivotGrid
          pivot={pivot}
          metric="number_of_orders"
          cells={cells}
          partial={false}
          truncated={false}
          totals={null}
          format={plain}
        />
      </PageDefinition.Provider>,
    );
    expect(
      [
        ...html.matchAll(
          /<th role="(?:columnheader|rowheader)" scope="(?:col|row)">([^<]*)<\/th>/g,
        ),
      ].map(([, text]) => text),
    ).toEqual(["Retail", "Brand", "Sweden", "Denmark", "Norway"]);
  });

  it("writes month dates as a trend's axis does, in the stored order", () => {
    const html = renderToStaticMarkup(
      <PageDefinition.Provider value={{} as unknown as Page}>
        <PivotGrid
          pivot={pivot}
          metric="number_of_orders"
          cells={[
            { r: "2026-01-01", c: "Retail", v: 1 },
            { r: "2026-02-01", c: "Retail", v: 2 },
          ]}
          partial={false}
          truncated={false}
          totals={null}
          format={plain}
        />
      </PageDefinition.Provider>,
    );
    expect(
      [...html.matchAll(/<th role="rowheader" scope="row">([^<]*)<\/th>/g)].map(
        ([, text]) => text,
      ),
    ).toEqual(["Jan 2026", "Feb 2026"]);
  });

  it("shows names for the stored values, in the stored values' order", () => {
    const grid = (names?: Page["value_names"]) =>
      renderToStaticMarkup(
        <PageDefinition.Provider
          value={{ value_names: names } as unknown as Page}
        >
          <PivotGrid
            pivot={pivot}
            metric="number_of_orders"
            cells={[
              { r: "SE", c: "tv", v: 1 },
              { r: "SE", c: "gift_card", v: 2 },
              { r: "SE", c: "running_shoes", v: 3 },
            ]}
            partial={false}
            truncated={false}
            totals={null}
            format={plain}
          />
        </PageDefinition.Provider>,
      );
    const headings = (html: string) =>
      [
        ...html.matchAll(/<th role="columnheader" scope="col">([^<]*)<\/th>/g),
      ].map(([, text]) => text);
    expect(headings(grid())).toEqual(["Gift Card", "Running Shoes", "Tv"]);
    expect(
      headings(
        grid({
          [pivot.columns]: {
            names: { gift_card: "Vouchers & more", tv: "TV" },
          },
        }),
      ),
    ).toEqual(["Vouchers &amp; more", "Running Shoes", "TV"]);
  });

  it("draws empty cells empty, colours numbers only and writes text as text", () => {
    const html = renderToStaticMarkup(
      <PivotGrid
        pivot={pivot}
        metric="total_net_sales_excl_vat"
        cells={[...cells, { r: "Sweden", c: "Brand", v: "Gold" }]}
        partial={false}
        truncated={false}
        totals={null}
        format={plain}
      />,
    );
    const sweden =
      /<th role="rowheader" scope="row">Sweden<\/th>(.*?)<\/tr>/.exec(
        html,
      )?.[1];
    expect(sweden).toBe(
      '<td role="cell" data-label="Brand" data-text="">Gold</td><td role="cell" data-label="Retail" data-step="6">40</td>',
    );
    const norway =
      /<th role="rowheader" scope="row">Norway<\/th>(.*?)<\/tr>/.exec(
        html,
      )?.[1];
    expect(norway).toBe(
      '<td role="cell" data-label="Brand" data-step="4">25.5</td><td role="cell" data-label="Retail" data-empty="" aria-label="No value"><span aria-hidden="true">–</span></td>',
    );
    expect(html).toContain('data-heat="on"');
    expect(html).toContain(
      "Total net sales excl VAT by shipping country code and product category",
    );
    expect(html).not.toContain("data-pivot-cut");
    expect(html).not.toContain("not drawn");
  });

  it("uses a figure label verbatim in the grid caption", () => {
    const html = renderToStaticMarkup(
      <PivotGrid
        pivot={pivot}
        metric="total_net_sales_excl_vat"
        label="Net REV"
        cells={cells}
        partial={false}
        truncated={false}
        totals={null}
        format={plain}
      />,
    );
    expect(html).toContain(
      "Net REV by shipping country code and product category",
    );
  });

  it("gives an empty cell no heat, a muted mark and the name No value, with heat on or off", () => {
    for (const heat of [true, false]) {
      const html = renderToStaticMarkup(
        <PivotGrid
          pivot={{ ...pivot, heat }}
          metric="total_net_sales_excl_vat"
          cells={[
            ...cells,
            { r: "Finland", c: "Retail", v: null },
            { r: "Finland", c: "Brand", v: 5 },
          ]}
          partial={false}
          truncated={false}
          totals={null}
          format={plain}
        />,
      );
      const empty = [...html.matchAll(/<td[^>]*data-empty[^>]*>.*?<\/td>/g)];
      // Sweden has no Brand cell, Norway no Retail cell, Finland a null one.
      expect(empty).toHaveLength(3);
      for (const [cell] of empty) {
        expect(cell).toContain('aria-label="No value"');
        expect(cell).not.toContain("data-step");
        expect(cell).not.toContain("data-text");
        expect(cell).toContain('<span aria-hidden="true">–</span>');
      }
    }
  });

  it("adds row, column and grand totals from their own answers, not sums", () => {
    const html = renderToStaticMarkup(
      <PivotGrid
        pivot={{ ...pivot, heat: false }}
        metric="total_net_sales_excl_vat"
        cells={cells}
        partial={false}
        truncated={false}
        totals={{
          rows: [{ r: "Denmark", v: 7 }],
          columns: [{ c: "Retail", v: 33 }],
          grand: [{ v: 41 }],
        }}
        format={plain}
      />,
    );
    expect(html).toContain('data-heat="off"');
    expect(html).toMatch(
      /<th role="rowheader" scope="row">Denmark<\/th>.*?<td role="cell" data-label="Total" class="mb-pivot-total">7<\/td>/,
    );
    expect(html).toMatch(
      /<tfoot role="rowgroup"><tr role="row"><th role="rowheader" scope="row">Total<\/th><td role="cell" data-label="Brand" class="mb-pivot-total"><\/td><td role="cell" data-label="Retail" class="mb-pivot-total">33<\/td><td role="cell" data-label="Total" class="mb-pivot-total">41<\/td>/,
    );
  });

  it("says in one sentence when the grid is cut and the CSV has the rest", () => {
    const many: PivotCell[] = Array.from({ length: 205 }, (_, row) =>
      Array.from({ length: 32 }, (_, column) => ({
        r: `Row ${String(row)}`,
        c: `Column ${String(column)}`,
        v: row * column,
      })),
    ).flat();
    const html = renderToStaticMarkup(
      <PivotGrid
        pivot={pivot}
        metric="total_net_sales_excl_vat"
        cells={many}
        partial={false}
        truncated={false}
        totals={null}
        format={plain}
      />,
    );
    expect(html).toContain(
      "The grid shows the first 200 of 205 rows and the first 30 of 32 columns; the CSV has every cell.",
    );
    expect(html.match(/<th role="rowheader" scope="row">/g)).toHaveLength(200);
    expect(html.match(/<th role="columnheader" scope="col">/g)).toHaveLength(
      30,
    );
  });

  it("keeps the answer's row order on a partial read, not a label sort", () => {
    const grid = pivotGrid(
      [
        { r: "Row 10", c: "A", v: 1 },
        { r: "Row 9", c: "A", v: 2 },
        { r: "Row 100", c: "A", v: 3 },
      ],
      { partial: true },
    );
    expect(grid.rows).toEqual(["Row 10", "Row 9", "Row 100"]);
    expect(
      pivotGrid([
        { r: "Row 9", c: "A", v: 1 },
        { r: "Row 10", c: "A", v: 1 },
      ]).rows,
    ).toEqual(["Row 9", "Row 10"]);
  });

  it("counts columns from the column totals on a partial read, and drops the count without them", () => {
    const wide = Array.from({ length: 200 }, (_, row) => ({
      r: `Row ${String(row)}`,
      c: `Column ${String(row % 5)}`,
      v: row,
    }));
    const columns = Array.from({ length: 40 }, (_, column) => ({
      c: `Column ${String(column)}`,
      v: column,
    }));
    const render = (withTotals: boolean) =>
      renderToStaticMarkup(
        <PivotGrid
          pivot={pivot}
          metric="total_net_sales_excl_vat"
          cells={wide}
          partial
          truncated={false}
          totals={withTotals ? { rows: [], columns, grand: [{ v: 1 }] } : null}
          format={plain}
        />,
      );
    const withTotals = render(true);
    expect(withTotals).toContain(
      "the first 200 rows and the first 30 of 40 columns;",
    );
    expect(
      withTotals.match(/<th role="columnheader" scope="col">/g),
    ).toHaveLength(30);
    // Five columns appear in the rows read and no total says more: no count.
    expect(render(false)).toContain("The grid shows the first 200 rows;");
    const manyColumns = renderToStaticMarkup(
      <PivotGrid
        pivot={pivot}
        metric="total_net_sales_excl_vat"
        cells={Array.from({ length: 200 }, (_, row) => ({
          r: `Row ${String(row)}`,
          c: `Column ${String(row % 35)}`,
          v: row,
        }))}
        partial
        truncated={false}
        totals={null}
        format={plain}
      />,
    );
    expect(manyColumns).toContain(
      "the first 200 rows and the first 30 columns;",
    );
  });

  it("says the totals cover every row when the grid is cut, and only then", () => {
    const rows: PivotCell[] = Array.from({ length: 205 }, (_, row) => ({
      r: `Row ${String(row)}`,
      c: "Retail",
      v: row,
    }));
    const totals = {
      rows: rows.map((cell) => ({ ...cell, v: 1 })),
      columns: [{ r: "", c: "Retail", v: 2 }],
      grand: [{ r: "", c: "", v: 3 }],
    };
    const draw = (cells: PivotCell[], withTotals: boolean) =>
      renderToStaticMarkup(
        <PivotGrid
          pivot={pivot}
          metric="total_net_sales_excl_vat"
          cells={cells}
          partial={false}
          truncated={false}
          totals={withTotals ? totals : null}
          format={plain}
        />,
      );
    expect(draw(rows, true)).toContain(
      "The grid shows the first 200 of 205 rows; the CSV has every cell. Totals cover every row and column.",
    );
    expect(draw(rows, false)).not.toContain("Totals cover every row");
    expect(draw(rows.slice(0, 3), true)).not.toContain(
      "Totals cover every row",
    );
  });

  it("names the cells the CSV has when the answer stopped at its limit", () => {
    const html = renderToStaticMarkup(
      <PivotGrid
        pivot={pivot}
        metric="total_net_sales_excl_vat"
        cells={Array.from({ length: 200 }, (_, row) => ({
          r: `Row ${String(row)}`,
          c: "Retail",
          v: row,
        }))}
        partial
        truncated
        totals={null}
        format={plain}
      />,
    );
    expect(html).toContain(
      "The grid shows the first 200 rows; the CSV has the first 50,000 cells.",
    );
  });
});

it("reads a picked metric on its own with the builder's query under the page filters", async () => {
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-25", weekStarts: "monday" },
  );
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requests.push(await request.json());
    return Response.json({
      result_id: "r1",
      next_cursor: null,
      total_rows: 1,
      columns: [],
      result: {
        fields: [
          "shipping_country_code",
          "product_category",
          "total_net_sales_excl_vat",
        ],
        records: [["DK", "Retail", "12500.5"]],
      },
    });
  });
  const inputs = {
    rows: pivot.rows,
    columns: pivot.columns,
    metrics: [
      { metric: "number_of_orders", dataset: "ecommerce_sales" },
      { metric: "total_net_sales_excl_vat", dataset: "ecommerce_sales" },
    ],
  };
  const client = new QueryClient();
  try {
    const answer = await client.query(
      pivotPartQuery(inputs, 1, "cells", filters, null, "person:p-1", {
        "ecommerce_sales.total_net_sales_excl_vat": {
          format: "#,##0",
          tags: ["unit:money", "rollup:sum"],
          values: { date: "dim_ecommerce_high_level__dates.calendar_date" },
        },
      } as never),
    );
    expect(answer.cells).toEqual([{ r: "DK", c: "Retail", v: "12500.5" }]);
    // Money over 10,000 stands short.
    expect(answer.short).toBe(true);
    expect(answer.format).toBe("#,##0");
    expect(answer.csv).toBe("/api/v1/query-results/r1.csv");
    const built = pivotQuery(
      pivot,
      "total_net_sales_excl_vat",
      "dim_ecommerce_high_level__dates.calendar_date",
      filters.range,
      "cells",
    );
    expect(requests).toEqual([
      {
        dataset: "ecommerce_sales",
        aql: built.aql,
        limit: built.limit,
        page_size: built.page_size,
        input: filters.input,
      },
    ]);
  } finally {
    client.clear();
  }
});

it("pages through only the rows the grid shows, and says when the CSV stopped at its limit", async () => {
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-25", weekStarts: "monday" },
  );
  const fields = [
    "shipping_country_code",
    "product_category",
    "total_net_sales_excl_vat",
  ];
  // 150 rows a page of one cell each: the 201st row starts on page 2.
  const page = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, row) => [
      `Row ${String(from + row).padStart(4, "0")}`,
      "Retail",
      row,
    ]);
  const cursors: (string | null)[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    const url = new URL(request.url);
    const cursor = url.searchParams.get("cursor");
    cursors.push(cursor);
    const next = { null: "p2", p2: "p3", p3: "p4" }[String(cursor)] ?? null;
    const at = ["null", "p2", "p3", "p4"].indexOf(String(cursor));
    return Promise.resolve(
      Response.json({
        result_id: "r1",
        next_cursor: next,
        total_rows: 50_000,
        columns: [],
        result: { fields, records: page(at * 150, at * 150 + 150) },
      }),
    );
  });
  const inputs = {
    rows: pivot.rows,
    columns: pivot.columns,
    metrics: [
      { metric: "total_net_sales_excl_vat", dataset: "ecommerce_sales" },
    ],
  };
  const client = new QueryClient();
  try {
    const answer = await client.query(
      pivotPartQuery(inputs, 0, "cells", filters, null, "person:p-1", {
        "ecommerce_sales.total_net_sales_excl_vat": {
          format: null,
          tags: [],
          values: null,
        },
      } as never),
    );
    // Pages of 150 rows: the 201st row is on the second page, so it stops there.
    expect(cursors).toEqual([null, "p2"]);
    expect(answer.cells).toHaveLength(200);
    expect(answer.partial).toBe(true);
    expect(answer.truncated).toBe(true);
  } finally {
    client.clear();
  }
});

it("asks an anonymous reader for the demo's cells and cuts the answer there, whole rows only", async () => {
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-25", weekStarts: "monday" },
  );
  const fields = [
    "shipping_country_code",
    "product_category",
    "total_net_sales_excl_vat",
  ];
  // Eleven cells a row, 182 rows in all: the cap falls inside row 181, which is dropped whole.
  const records = Array.from({ length: ANONYMOUS_PIVOT_CELLS + 1 }, (_, at) => [
    `Row ${String(Math.floor(at / 11)).padStart(4, "0")}`,
    `Column ${String(at % 11)}`,
    at,
  ]);
  const requests: { limit: number }[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requests.push((await request.json()) as { limit: number });
    return Response.json({
      result_id: "r1",
      next_cursor: null,
      total_rows: records.length,
      columns: [],
      result: { fields, records },
    });
  });
  const inputs = {
    rows: pivot.rows,
    columns: pivot.columns,
    metrics: [
      { metric: "total_net_sales_excl_vat", dataset: "ecommerce_sales" },
    ],
  };
  const descriptors = {
    "ecommerce_sales.total_net_sales_excl_vat": {
      format: null,
      tags: [],
      values: null,
    },
  } as never;
  const client = new QueryClient();
  try {
    const answer = await client.query(
      pivotPartQuery(
        inputs,
        0,
        "cells",
        filters,
        null,
        "anonymous",
        descriptors,
      ),
    );
    expect(requests.map((each) => each.limit)).toEqual([
      ANONYMOUS_PIVOT_CELLS + 1,
    ]);
    expect(answer.capped).toBe(true);
    // The CSV stops at the request's limit too, and the notice says so.
    expect(answer.truncated).toBe(true);
    expect(answer.limit).toBe(ANONYMOUS_PIVOT_CELLS);
    expect(answer.cells).toHaveLength(181 * 11);
    const html = renderToStaticMarkup(
      <PivotGrid
        pivot={pivot}
        metric="total_net_sales_excl_vat"
        cells={answer.cells}
        partial={answer.partial}
        truncated={answer.truncated}
        limit={answer.limit}
        capped={answer.capped}
        totals={null}
        format={plain}
      />,
    );
    expect(html).toContain("data-pivot-capped");
    expect(html).toContain("The public demo shows the first 2,000 cells");
    // Rows keep the answer's order and the columns are not a count.
    expect(html).toContain(
      "the first 181 rows; the CSV has the demo&#x27;s cells.",
    );
    expect(html).not.toContain("every cell");
    // A signed-in reader's pivot says nothing of the demo.
    expect(
      renderToStaticMarkup(
        <PivotGrid
          pivot={pivot}
          metric="total_net_sales_excl_vat"
          cells={cells}
          partial={false}
          truncated={false}
          totals={null}
          format={plain}
        />,
      ),
    ).not.toContain("data-pivot-capped");
  } finally {
    client.clear();
  }
});

it("draws every block the page schema declares, the pivot among them", () => {
  const schema = JSON.parse(
    readFileSync(
      // Vitest runs in apps/web.
      resolve("../cli/src/metrics_book/schemas/page.schema.json"),
      "utf8",
    ),
  ) as { $defs: Record<string, unknown> };
  expect(Object.keys(pageBlocks(Prose)).sort()).toEqual(
    Object.keys(schema.$defs).sort(),
  );
});

it("drops the row a signed-in read's cell limit cut through", async () => {
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-25", weekStarts: "monday" },
  );
  const fields = [
    "shipping_country_code",
    "product_category",
    "total_net_sales_excl_vat",
  ];
  // Three rows of two cells; the limit is the fifth cell, inside row 3.
  const records = [
    ["Row 1", "A", 1],
    ["Row 1", "B", 2],
    ["Row 2", "A", 3],
    ["Row 2", "B", 4],
    ["Row 3", "A", 5],
  ];
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json({
        result_id: "r1",
        next_cursor: null,
        total_rows: 50_000,
        columns: [],
        result: { fields, records },
      }),
    ),
  );
  const client = new QueryClient();
  try {
    const answer = await client.query(
      pivotPartQuery(
        {
          rows: pivot.rows,
          columns: pivot.columns,
          metrics: [
            { metric: "total_net_sales_excl_vat", dataset: "ecommerce_sales" },
          ],
        },
        0,
        "cells",
        filters,
        null,
        "person:p-1",
        {
          "ecommerce_sales.total_net_sales_excl_vat": {
            format: null,
            tags: [],
            values: null,
          },
        } as never,
      ),
    );
    expect(answer.truncated).toBe(true);
    expect(answer.cells.map((cell) => cell.r)).toEqual([
      "Row 1",
      "Row 1",
      "Row 2",
      "Row 2",
    ]);
  } finally {
    client.clear();
  }
});
