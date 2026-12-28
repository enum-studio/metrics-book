import { describe, expect, it } from "vitest";
import type { CatalogBlock } from "../access/page-catalog.js";
import {
  exportCatalogDatasets,
  permitsAttachment,
  withParameter,
} from "./page-export-scope.js";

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
  [{ prose: { text: "See [[count]]." } }, described],
  [{ prose: { text: "See [it](/catalog/metrics/orders/count)." } }, described],
  [{ prose: { text: "See [it](/pages/orders)." } }, ["customers"]],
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

it("keeps a key with a slash in one segment", () => {
  expect(
    withParameter("customers/[customer]/orders", "customer", "AE:12/3 b"),
  ).toBe("customers/AE:12%2F3 b/orders");
});

it("fills only the first parameter segment, as page resolution reads it", () => {
  expect(withParameter("[customer]/[customer]", "customer", "C-1")).toBe(
    "C-1/[customer]",
  );
});

describe("permitsAttachment", () => {
  const scope = {
    metric: "net_sales",
    from: "2026-01-01",
    to: "2026-12-31",
    narrow: { "orders.channel": ["web"] },
  };
  const ask = (extra: Record<string, string> = {}) =>
    new URLSearchParams({
      metric: "net_sales",
      from: "2026-01-01",
      to: "2026-12-31",
      "narrow.orders.channel": "web",
      ...extra,
    });

  it("permits the trend's own notes read, which asks for narrower notes too", () => {
    expect(permitsAttachment(ask(), scope)).toBe(true);
    expect(permitsAttachment(ask({ include_narrower: "true" }), scope)).toBe(
      true,
    );
  });

  it("refuses any other include_narrower, key or value", () => {
    expect(permitsAttachment(ask({ include_narrower: "false" }), scope)).toBe(
      false,
    );
    const twice = ask({ include_narrower: "true" });
    twice.append("include_narrower", "true");
    expect(permitsAttachment(twice, scope)).toBe(false);
    expect(permitsAttachment(ask({ from: "2026-02-01" }), scope)).toBe(false);
    expect(
      permitsAttachment(ask({ "narrow.orders.channel": "shop" }), scope),
    ).toBe(false);
    expect(permitsAttachment(ask({ keys: "C-1" }), scope)).toBe(false);
    expect(
      permitsAttachment(ask({ include_narrower: "true", keys: "C-1" }), scope),
    ).toBe(false);
  });
});
