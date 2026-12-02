import { expect, it } from "vitest";
import type { CatalogBlock } from "../access/page-catalog.js";
import { exportCatalogDatasets, withParameter } from "./page-export-scope.js";

const described = ["customers", "orders", "payroll"];
const domains = (
  [
    ["domain:sales.fulfillment", "orders"],
    ["domain:finance", "payroll"],
    ["domain:sales", "hidden"],
  ] as const
).map(([area, dataset]) => ({
  name: area,
  metrics: [{ dataset, name: "count", label: null, tier: null }],
}));
const cases: [CatalogBlock, string[]][] = [
  [{ areas: { areas: ["sales"] } }, ["customers", "orders"]],
  [{ metrics: { area: "finance" } }, ["customers", "payroll"]],
  [{ metric_list: {} }, described],
  [{ glossary: {} }, described],
  [{ prose: { text: "Ordinary text" } }, ["customers"]],
];
it.each(cases)("limits catalog datasets for %o", async (block, expected) => {
  expect(
    await exportCatalogDatasets([block], ["customers"], described, () =>
      Promise.resolve({ domains }),
    ),
  ).toEqual(expected);
});

it.each(["C-1", "a$&b", "x$`y", "$'", "$1"])(
  "fills the page parameter with %s literally",
  (value) => {
    expect(withParameter("customers/[customer]", "customer", value)).toBe(
      `customers/${value}`,
    );
  },
);

it("fills only the first parameter segment, as page resolution reads it", () => {
  expect(withParameter("[customer]/[customer]", "customer", "C-1")).toBe(
    "C-1/[customer]",
  );
});
