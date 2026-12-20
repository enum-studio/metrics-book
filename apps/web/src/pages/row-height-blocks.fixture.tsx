import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { statementLines } from "@metrics-book/charts/profit-and-loss";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { meQuery } from "../api/account";
import { metricQuery } from "../catalog/values/queries";
import { brandQuery } from "../shell/brand";
import { sampleBrand } from "../shell/sample-look.fixture";
import { pageFilters } from "./filters";
import {
  applyLine,
  BlockIdContext,
  pageReadQuery,
  PageReadContext,
  parseLine,
  startSnapshot,
} from "./page-read";
import Waterfall from "./blocks/waterfall/index";
import "../styles.css";
import "./dashboard.css";
import "./row-height.css";
import type { ReactNode } from "react";
import { DataRow, DataTable } from "../shell/data-table";
import { pivotText } from "@metrics-book/charts/page-queries";
import { PivotGrid } from "./blocks/pivot/index";
import type { StatementData } from "./blocks/profit-and-loss/data";
import { Statement } from "./blocks/profit-and-loss/index";

const ref = (metric: string) => ({ dataset: "inventory", metric });
const steps = [
  ["units_received", "Received", 1920, 1775, 1],
  ["units_returned", "Returns", 326, 403, 1],
  ["units_assembled", "Assembled", 156, 115, 1],
  ["units_sold", "Sold", 1250, 1350, -1],
  ["units_transferred", "Store transfers", 480, 501, -1],
  ["units_donated", "Donated", 307, 242, -1],
  ["units_damaged", "Damaged", 97, 101, -1],
] as const;
const inputs = {
  count: ref("units_in_stock"),
  label: "units in stock",
  steps: steps.map(([name, label, , , sign]) => ({
    terms: [ref(name)],
    label,
    sign,
  })),
};
const filters = {
  ...pageFilters([], {}, { today: "2026-04-01", weekStarts: "monday" }),
  range: { start: "2026-03-01", end: "2026-03-31" },
  comparison: { start: "2025-03-01", end: "2025-03-31" },
};
const viewer = "person:viewer";
const read = pageReadQuery("inventory/stock", {}, null, viewer);
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
client.setQueryDefaults(meQuery.queryKey, meQuery);
client.setQueryData(meQuery.queryKey, {
  kind: "person",
  id: "viewer",
  name: "Viewer",
  email: "viewer@example.com",
  may_admin: false,
  access_version: "v1",
  theme: "light",
});
client.setQueryData(brandQuery.queryKey, sampleBrand());
for (const [name, label] of [["units_in_stock", "Units in stock"], ...steps]) {
  client.setQueryData([...metricQuery(`inventory.${name}`).queryKey, viewer], {
    label,
    format: "#,##0",
  });
}
let snapshot = startSnapshot();
function add(part: string, value: number) {
  snapshot = applyLine(
    snapshot,
    parseLine(
      JSON.stringify({
        part,
        block: "0.0",
        answer: {
          result_id: "test-result",
          next_cursor: null,
          total_rows: 1,
          has_more: false,
          columns: [{ name: "value", semantic_type: "number" }],
          result: { fields: ["value"], records: [[value]] },
        },
      }),
    ),
  );
}
for (const p of ["current", "comparison"] as const) {
  add(`waterfall:${p}:opening`, p === "current" ? 18420 : 17495);
  add(`waterfall:${p}:closing`, p === "current" ? 18675 : 17582);
  steps.forEach(([, , now, prior], index) => {
    add(`waterfall:${p}:${String(index)}:0`, p === "current" ? now : prior);
  });
}
client.setQueryData(
  read.queryKey,
  applyLine(snapshot, parseLine(JSON.stringify({ done: true, queries: 18 }))),
);

/*
 * Real blocks' own components in the page's own cells and row grid: a table
 * beside a waterfall (a card that holds a table), and a drawing's frame
 * beside a pivot. Only row-height-browser.test.ts serves it.
 */
const STORES = ["Copenhagen flagship", "Aarhus", "Online store"];
const MONTHS = ["January", "February", "March", "April", "May", "June"];
const cells = STORES.flatMap((store, row) =>
  MONTHS.map((month, column) => ({
    r: store,
    c: month,
    v: 1000 * (row + 1) + 137 * column,
  })),
);
const cell = (name: string, inner: ReactNode) => (
  <div
    data-block={name}
    data-width="half"
    tabIndex={-1}
    className="col-span-1 min-w-0 lg:col-span-3"
  >
    {inner}
  </div>
);
const row = (...children: ReactNode[]) => (
  <div className="report-section-blocks grid grid-cols-1 gap-(--density-gap) lg:grid-cols-6">
    {children}
  </div>
);
const table = (
  <DataTable label="Stores" head={["Store", "Orders"]} matrix>
    {STORES.map((store, index) => (
      <DataRow key={store} cells={[store, String(120 * (index + 1))]} />
    ))}
  </DataTable>
);
const pivot = (
  <PivotGrid
    pivot={{
      rows: "dim_stores.store_name",
      columns: "dim_dates.month_name",
      heat: true,
    }}
    metric="net_sales"
    cells={cells}
    partial={false}
    truncated={false}
    totals={null}
    format={(value) =>
      pivotText(value, null, { locale: "en", currency: "EUR" })
    }
  />
);
const drawing = (
  <iframe
    aria-label="drawing"
    data-custom-settled="passed"
    className="block w-full border-0"
    style={{ height: 160 }}
    srcDoc="<body style='margin:0;background:#dff3ee'><p style='font:14px sans-serif;padding:8px'>A drawing</p></body>"
  />
);
const statementLine = (metric: string) => ({ metric, dataset: "shop" });
const lines = statementLines({
  lines: [
    { section: "Sales" },
    { metric: statementLine("net_sales"), base: true },
    { metric: statementLine("cost_of_goods"), sign: -1 },
    {
      label: "Fulfilment",
      sign: -1,
      lines: [
        { metric: statementLine("order_costs") },
        { metric: statementLine("return_costs") },
      ],
    },
    { metric: statementLine("profit"), total: true },
    { metric: statementLine("margin"), ratio: true },
  ],
});
const NAMES = [
  "Sales",
  "Net sales",
  "Cost of goods",
  "Fulfilment",
  "Order costs",
  "Return costs",
  "Profit",
  "Margin",
];
const STATEMENT: StatementData = {
  lines: lines.map((line, index) => ({
    ...line,
    name: NAMES[index] ?? "",
    format:
      line.kind === "ratio" ? "0.0%" : line.ref === null ? null : "[$€]#,##0",
    lowerIsBetter: false,
  })),
  grain: "month",
  steps: ["2026-11-01", "2026-12-01"],
  current: [null, 1000, 600, null, 50, 30, 320, 0.32],
  comparison: [null, 800, 500, null, 50, 20, 230, 0.2875],
  cells: [
    [null, null],
    [600, 400],
    [360, 240],
    [null, null],
    [30, 20],
    [20, 10],
    [190, 130],
    [0.3167, 0.325],
  ],
  withheld: [],
};
function Folding() {
  const [folded, fold] = useState<ReadonlySet<number>>(() => new Set());
  return (
    <Statement
      data={STATEMENT}
      brand={{ locale: "en-GB", currency: "EUR" }}
      filters={{
        compare: "prior_year",
        range: { start: "2026-11-01", end: "2026-12-10" },
      }}
      folded={folded}
      fold={fold}
    />
  );
}
const tall = (
  <div className="mb-card" data-card style={{ minHeight: 640 }}>
    <p>A tall card beside a statement</p>
  </div>
);
function Page() {
  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-4 p-4">
      {row(
        cell("table", table),
        cell(
          "waterfall",
          <Waterfall
            inputs={inputs}
            filters={filters}
            parameter={null}
            width="half"
            theme="light"
          />,
        ),
      )}
      {row(cell("custom", drawing), cell("pivot", pivot))}
      {row(cell("profit_and_loss", <Folding />), cell("pivot", tall))}
    </main>
  );
}
const router = createRouter({
  routeTree: createRootRoute({ component: Page }),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <QueryClientProvider client={client}>
      <PageReadContext value={read}>
        <BlockIdContext value="0.0">
          <RouterProvider router={router} />
        </BlockIdContext>
      </PageReadContext>
    </QueryClientProvider>,
  );
