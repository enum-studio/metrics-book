import { createRoot } from "react-dom/client";
import { pivotText } from "@metrics-book/charts/page-queries";
import type { PivotCell } from "./data";
import { PivotGrid } from "./index";
import "../../../styles.css";

/*
 * One pivot of a dozen month columns with totals, drawn in a frame as wide as
 * a phone's page and in a wide one. Only pivot-narrow-browser.test.ts serves
 * it.
 */
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const STORES = ["Copenhagen flagship", "Aarhus", "Online store"];
const cells: PivotCell[] = STORES.flatMap((store, row) =>
  MONTHS.flatMap((month, column) =>
    // The online store has no sales in January: an empty cell.
    row === 2 && column === 0
      ? []
      : [{ r: store, c: month, v: 1000 * (row + 1) + 137 * column }],
  ),
);
const totals = {
  rows: STORES.map((store, row) => ({ r: store, v: 20_000 * (row + 1) })),
  columns: MONTHS.map((month, column) => ({ c: month, v: 4000 + column })),
  grand: [{ v: 120_000 }],
};
const pivot = {
  rows: "dim_stores.store_name",
  columns: "dim_dates.month_name",
  heat: true,
};
const grid = (short?: (value: number) => string) => (
  <PivotGrid
    pivot={pivot}
    metric="net_sales"
    cells={cells}
    partial={false}
    truncated={false}
    totals={totals}
    short={short}
    format={(value) =>
      pivotText(value, null, { locale: "en", currency: "EUR" })
    }
  />
);

const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <main style={{ padding: 16 }}>
    <div data-frame="narrow" style={{ maxWidth: 343 }}>
      {grid()}
    </div>
    <div data-frame="wide" style={{ maxWidth: 1000, marginTop: 32 }}>
      {/* Short numbers, each with its full one as a hidden text. */}
      {grid((value) => `${String(Math.round(value / 1000))}K`)}
    </div>
  </main>,
);
