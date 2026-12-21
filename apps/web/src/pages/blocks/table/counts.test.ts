import { expect, it } from "vitest";
import { columnsOf } from "@metrics-book/charts/page-queries";
import { countColumns, NO_COUNTS, withZeroCounts } from "./counts";

const TAGS = {
  orders: ["unit:count", "rollup:sum"],
  customers: ["unit:count", "rollup:distinct"],
  members: ["unit:count", "rollup:last"],
  weight: ["unit:quantity", "rollup:sum"],
  net_sales: ["unit:money", "rollup:sum"],
  return_rate: ["unit:rate", "rollup:rate"],
};

it("takes the columns that count over a period, and none withheld", () => {
  const columns = columnsOf({
    rows: "shop.store",
    columns: Object.keys(TAGS).map((metric) => ({ metric, dataset: "shop" })),
  });
  expect(countColumns(columns, TAGS, () => false)).toEqual({
    counted: ["orders", "customers"],
    filled: ["orders", "customers"],
  });
  expect(countColumns(columns, TAGS, ({ name }) => name === "orders")).toEqual({
    counted: ["customers"],
    filled: ["customers"],
  });
  expect(countColumns(columns, undefined, () => false)).toEqual(NO_COUNTS);
});

it("reads a count that shows its change as a sign the row was counted, and leaves its own cell", () => {
  const columns = columnsOf({
    rows: "shop.store",
    columns: [
      { metric: "orders", dataset: "shop", change: "percent" },
      { metric: "customers", dataset: "shop" },
    ],
  });
  const counts = countColumns(columns, TAGS, () => false);
  expect(withZeroCounts({ orders: 3, customers: null }, counts)).toEqual({
    orders: 3,
    customers: 0,
  });
  expect(withZeroCounts({ orders: null, customers: 2 }, counts)).toEqual({
    orders: null,
    customers: 2,
  });
});

it("fills a missing count only where the row holds another", () => {
  const names = ["orders", "customers"];
  const counts = { counted: names, filled: names };
  expect(
    withZeroCounts({ orders: 3, customers: null, net_sales: null }, counts),
  ).toEqual({ orders: 3, customers: 0, net_sales: null });
  // A zero is a count: the row was counted.
  expect(withZeroCounts({ orders: 0 }, counts)).toEqual({
    orders: 0,
    customers: 0,
  });
  expect(withZeroCounts({ orders: null, customers: "" }, counts)).toEqual({
    orders: null,
    customers: "",
  });
});
