import type * as apiClient from "../../../api/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { pivotQuery } from "@metrics-book/charts/page-queries";
import { pageFilters } from "../../filters";
import { pageBlocks } from "../registry";
import Prose from "../prose";
import { pivotGrid, pivotPartQuery, type PivotCell } from "./data";
import { formatCell, PivotGrid } from "./index";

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
  rows: "markets.market",
  columns: "partners.partner_category",
  heat: true,
};
const cells: PivotCell[] = [
  { r: "Sweden", c: "Retail", v: 40 },
  { r: "Denmark", c: "Retail", v: 10 },
  { r: "Denmark", c: "Brand", v: 0 },
  { r: "Norway", c: "Brand", v: "25.5" },
];
const plain = (value: unknown) =>
  formatCell(value, null, { locale: "en", currency: "EUR" });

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

  it("draws empty cells empty, colours numbers only and writes text as text", () => {
    const html = renderToStaticMarkup(
      <PivotGrid
        pivot={pivot}
        metric="total_visits"
        cells={[...cells, { r: "Sweden", c: "Brand", v: "Gold" }]}
        totals={null}
        format={plain}
      />,
    );
    const sweden = /<th scope="row">Sweden<\/th>(.*?)<\/tr>/.exec(html)?.[1];
    expect(sweden).toBe('<td data-text="">Gold</td><td data-step="6">40</td>');
    const norway = /<th scope="row">Norway<\/th>(.*?)<\/tr>/.exec(html)?.[1];
    expect(norway).toBe('<td data-step="4">25.5</td><td></td>');
    expect(html).toContain('data-heat="on"');
    expect(html).toContain("Total visits by market and partner category");
    expect(html).not.toContain("data-pivot-cut");
    expect(html).not.toContain("not drawn");
  });

  it("adds row, column and grand totals from their own answers, not sums", () => {
    const html = renderToStaticMarkup(
      <PivotGrid
        pivot={{ ...pivot, heat: false }}
        metric="total_visits"
        cells={cells}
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
      /<th scope="row">Denmark<\/th>.*?<td class="mb-pivot-total">7<\/td>/,
    );
    expect(html).toMatch(
      /<tfoot><tr><th scope="row">Total<\/th><td class="mb-pivot-total"><\/td><td class="mb-pivot-total">33<\/td><td class="mb-pivot-total">41<\/td>/,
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
        metric="total_visits"
        cells={many}
        totals={null}
        format={plain}
      />,
    );
    expect(html).toContain(
      "The grid shows the first 200 of 205 rows and the first 30 of 32 columns; the CSV has every cell.",
    );
    expect(html.match(/<th scope="row">/g)).toHaveLength(200);
    expect(html.match(/<th scope="col">/g)).toHaveLength(30);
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
      result: { fields: ["r", "c", "v"], records: [["DK", "Retail", "12"]] },
    });
  });
  const inputs = {
    rows: pivot.rows,
    columns: pivot.columns,
    metrics: [
      { metric: "number_of_partners", dataset: "partners_agreements" },
      { metric: "total_visits", dataset: "partners_agreements" },
    ],
  };
  const client = new QueryClient();
  try {
    const answer = await client.query(
      pivotPartQuery(inputs, 1, "cells", filters, null, "anonymous", {
        "partners_agreements.total_visits": {
          format: "#,##0",
          values: { date: "visits.visit_date" },
        },
      } as never),
    );
    expect(answer.cells).toEqual([{ r: "DK", c: "Retail", v: "12" }]);
    expect(answer.format).toBe("#,##0");
    expect(answer.csv).toBe("/api/v1/query-results/r1.csv");
    const built = pivotQuery(
      pivot,
      "total_visits",
      "visits.visit_date",
      filters.range,
      "cells",
    );
    expect(requests).toEqual([
      {
        dataset: "partners_agreements",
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
