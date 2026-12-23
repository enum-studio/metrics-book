import { statementLines } from "@metrics-book/charts/profit-and-loss";
import { pivotText } from "@metrics-book/charts/page-queries";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import "../../styles.css";
import { FileLayout, FittedTable } from "./column-parts";
import { PivotGrid } from "./pivot/index";
import type { StatementData } from "./profit-and-loss/data";
import { Statement } from "./profit-and-loss/index";

/*
 * A year's statement, a pivot of more columns than a page shows and a table of
 * many, as a page draws them on a screen, or for a file with `?file`. Only column-parts-browser.test.ts
 * serves it.
 */
const ref = (metric: string) => ({ metric, dataset: "shop" });
const lines = statementLines({
  lines: [
    { section: "Sales and goods" },
    { metric: ref("net_sales"), base: true },
    { metric: ref("cost_of_goods"), sign: -1 },
    { metric: ref("contribution"), total: true },
  ],
});
const names = [
  "Sales and goods",
  "Net sales",
  "Cost of goods sold",
  "Contribution before marketing",
];
const months = Array.from(
  { length: 12 },
  (_, month) => `2025-${String(month + 1).padStart(2, "0")}-01`,
);
const row = (value: number) => months.map((_, month) => value + month);
const data: StatementData = {
  lines: lines.map((line, index) => ({
    ...line,
    name: names[index] ?? "",
    format: "[$€]#,##0",
    lowerIsBetter: false,
  })),
  grain: "month",
  steps: months,
  current: [null, 1_200_066, 600_066, 600_000],
  comparison: [null, 1_100_000, 500_000, 600_000],
  cells: [row(0).map(() => null), row(100_000), row(50_000), row(50_000)],
  withheld: [],
};

const BRANDS = Array.from(
  { length: 32 },
  (_, at) => `Brand number ${String(at + 1)}`,
);
const COLUMNS = Array.from(
  { length: 20 },
  (_, at) => `Metric ${String(at + 1)}`,
);
const STORES = ["Copenhagen flagship", "Aarhus"];
const brand = { locale: "en-GB", currency: "EUR" };

function Fixture() {
  return (
    <main style={{ padding: 24 }}>
      <div data-block="profit_and_loss">
        <Statement
          data={data}
          brand={brand}
          filters={{
            compare: "prior_year",
            range: { start: "2025-01-01", end: "2025-12-31" },
          }}
          folded={new Set()}
          fold={() => undefined}
        />
      </div>
      <div data-block="table">
        <FittedTable>
          <table className="print-table">
            <thead>
              <tr>
                <th scope="col">Store</th>
                {COLUMNS.map((column) => (
                  <th key={column} scope="col" className="print-num">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Aarhus</th>
                {COLUMNS.map((column) => (
                  <td key={column} className="print-num">
                    123.456,78&nbsp;€
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </FittedTable>
      </div>
      <div data-block="pivot">
        <PivotGrid
          pivot={{
            rows: "dim_stores.store_name",
            columns: "dim_products.brand",
            heat: true,
          }}
          metric="net_sales"
          cells={STORES.flatMap((r, at) =>
            BRANDS.map((c, column) => ({ r, c, v: 1000 * at + column })),
          )}
          partial={false}
          truncated={false}
          totals={{
            rows: STORES.map((r) => ({ r, v: 20_000 })),
            columns: BRANDS.map((c) => ({ c, v: 4000 })),
            grand: [{ v: 40_000 }],
          }}
          format={(value) => pivotText(value, null, brand)}
        />
      </div>
    </main>
  );
}

const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
const router = createRouter({
  routeTree: createRootRoute({ component: Fixture }),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
createRoot(root).render(
  <QueryClientProvider client={new QueryClient()}>
    <FileLayout value={new URLSearchParams(location.search).has("file")}>
      <RouterProvider router={router} />
    </FileLayout>
  </QueryClientProvider>,
);
