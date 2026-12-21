import { expect, it } from "vitest";
import { columnsOf } from "@metrics-book/charts/page-queries";
import { countColumns, withZeroCounts } from "./counts";

const TAGS = {
  orders: ["unit:count", "rollup:sum"],
  customers: ["unit:count", "rollup:distinct"],
  members: ["unit:count", "rollup:last"],
  weight: ["unit:quantity", "rollup:sum"],
  net_sales: ["unit:money", "rollup:sum"],
  return_rate: ["unit:rate", "rollup:rate"],
};

it("takes the columns that count over a period, and none withheld or beside a change", () => {
  const columns = columnsOf({
    rows: "shop.store",
    columns: Object.keys(TAGS).map((metric) => ({ metric, dataset: "shop" })),
  });
  expect(countColumns(columns, TAGS, () => false)).toEqual([
    "orders",
    "customers",
  ]);
  expect(countColumns(columns, TAGS, ({ name }) => name === "orders")).toEqual([
    "customers",
  ]);
  expect(countColumns(columns, undefined, () => false)).toEqual([]);
});

it("fills a missing count only where the row holds another", () => {
  const counts = ["orders", "customers"];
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
