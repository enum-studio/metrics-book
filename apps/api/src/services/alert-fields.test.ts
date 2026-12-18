import { expect, it } from "vitest";
import {
  AlertFilterValueError,
  alertFilters,
  filterClauses,
} from "./alert-fields.js";
import { alertRule } from "./alert-rule.js";

const COUNTRY = "fct_orders_base__orders.shipping_country_code";
const CHANNEL = "fct_orders_base__orders.channel";

it("writes each filter value as its field's type takes it, one value as == and several as in", () => {
  const IS_TEST = "fct_orders_base__orders.is_test";
  const ITEMS = "fct_orders_base__orders.items";
  const DAY = "fct_orders_base__orders.order_date";
  const types = new Map<string, string | null>([
    [COUNTRY, "text"],
    [IS_TEST, "truefalse"],
    [ITEMS, "number"],
    [DAY, "date"],
  ]);
  expect(
    filterClauses(
      [
        { field: COUNTRY, values: ["DK"] },
        { field: CHANNEL, values: ["web", "it's \\ $x", 3, true] },
        { field: IS_TEST, values: [false, "true"] },
        { field: ITEMS, values: [3, "-2.5"] },
        { field: DAY, values: ["2026-12-01"] },
      ],
      types,
    ),
  ).toEqual([
    `${COUNTRY} == 'DK'`,
    // A field the catalog does not type is text: a number is quoted.
    `${CHANNEL} in ['web', 'it\\'s \\\\ \\$x', '3', 'true']`,
    `${IS_TEST} in [false, true]`,
    `${ITEMS} in [3, -2.5]`,
    `${DAY} == @2026-12-01`,
  ]);
  expect(
    filterClauses([{ field: DAY, values: ["2024-02-29"] }], types),
  ).toEqual([`${DAY} == @2024-02-29`]);
  for (const [field, value] of [
    [IS_TEST, "no"],
    [IS_TEST, 1],
    [ITEMS, "three"],
    [ITEMS, true],
    [DAY, "1 Dec"],
    [DAY, "2026-02-29"],
    [DAY, "2024-04-31T00:00:00Z"],
    [DAY, "2024-13-01"],
  ] as const)
    expect(() => filterClauses([{ field, values: [value] }], types)).toThrow(
      AlertFilterValueError,
    );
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
    [{ field: COUNTRY, values: ["D\u200BK"] }],
    [{ field: COUNTRY, values: ["\u202EDK"] }],
    [{ field: COUNTRY, values: ["DK\uFE0F"] }],
    [{ field: COUNTRY, values: ["DK\u3164"] }],
    [{ field: COUNTRY, values: ["DK\u{E0041}"] }],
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
  expect(
    alertFilters.safeParse([
      { field: COUNTRY, values: ["Côte d\u2019Ivoire", "a\u00A0b"] },
    ]).success,
  ).toBe(true);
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
