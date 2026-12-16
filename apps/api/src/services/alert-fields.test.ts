import { expect, it } from "vitest";
import { alertFilters, filterClauses } from "./alert-fields.js";
import { alertRule } from "./alert-rule.js";

const COUNTRY = "fct_orders_base__orders.shipping_country_code";
const CHANNEL = "fct_orders_base__orders.channel";

it("writes each filter value through aqlLiteral, one value as == and several as in", () => {
  expect(
    filterClauses([
      { field: COUNTRY, values: ["DK"] },
      { field: CHANNEL, values: ["web", "it's \\ $x"] },
      { field: "fct_orders_base__orders.is_test", values: [false, 3] },
    ]),
  ).toEqual([
    `${COUNTRY} == 'DK'`,
    `${CHANNEL} in ['web', 'it\\'s \\\\ \\$x']`,
    "fct_orders_base__orders.is_test in [false, 3]",
  ]);
});

it("refuses filters the database would refuse, before the database sees them", () => {
  const entry = { field: COUNTRY, values: ["DK"] };
  for (const filters of [
    Array.from({ length: 6 }, (_, index) => ({
      field: `orders.f${String(index)}`,
      values: ["a"],
    })),
    [{ field: COUNTRY, values: [] }],
    [{ field: COUNTRY, values: Array.from({ length: 21 }, (_, i) => i) }],
    [{ field: COUNTRY, values: ["a\nb"] }],
    [{ field: COUNTRY, values: [null] }],
    [{ field: COUNTRY, values: ["DK", "DK"] }],
    [{ field: "Orders.country", values: ["DK"] }],
    [{ ...entry, op: "!=" }],
    [entry, entry],
  ])
    expect(
      alertFilters.safeParse(filters).success,
      JSON.stringify(filters),
    ).toBe(false);
  expect(alertFilters.safeParse([entry]).success).toBe(true);
});

it("turns a stored breakdown into one by that leaves empty values out", () => {
  const rule = alertRule(
    {
      metric: "ecommerce.net_sales",
      condition: { below: 10 },
      grain: "week",
      severity: "warning",
      filters: [{ field: COUNTRY, values: ["DK"] }],
      breakdown: CHANNEL,
    },
    "personal_x",
  );
  expect(rule).toMatchObject({
    by: [CHANNEL],
    skip_empty: true,
    filters: [{ field: COUNTRY, values: ["DK"] }],
  });
  const plain = alertRule(
    {
      metric: "ecommerce.net_sales",
      condition: { below: 10 },
      grain: "week",
      severity: "warning",
    },
    "personal_y",
  );
  expect(plain).not.toHaveProperty("by");
  expect(plain).not.toHaveProperty("filters");
});
