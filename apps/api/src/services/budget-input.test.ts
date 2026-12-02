import { expect, it } from "vitest";
import { checkBudgetItems, checkBudgetValue } from "./budget-input.js";
import type { BudgetItem } from "./record-store.js";

it.each([
  "9".repeat(140_000),
  `0.${"1".repeat(140_000)}`,
  `${"9".repeat(20)}.${"1".repeat(19)}`,
])(
  "refuses oversized integer or fractional input before numeric conversion",
  (value) => {
    expect(() => {
      checkBudgetValue(value);
    }).toThrow(
      expect.objectContaining({
        code: "records.field_out_of_range",
        field: "value",
      }),
    );
  },
);

it("admits exact precision text and leaves scale and range to PostgreSQL", () => {
  expect(() => {
    checkBudgetValue("12345678901234567890.12");
  }).not.toThrow();
  expect(() => {
    checkBudgetValue(`-${"9".repeat(34)}.1234`);
  }).not.toThrow();
  expect(() => {
    checkBudgetValue("1.123");
  }).not.toThrow();
  expect(() => {
    checkBudgetValue(123);
  }).toThrow(expect.objectContaining({ code: "records.field_type" }));
});

const target: BudgetItem = {
  attach_metric: "net_sales",
  attach_grain: "month",
  attach_from: "2027-01-01",
  attach_to: "2027-01-31",
  fields: { value: "100" },
};
it("names both indexes for a duplicate total or canonical split target", () => {
  for (const narrow of [undefined, { country: "DK" }]) {
    const item = { ...target, ...(narrow && { narrow }) };
    expect(() => {
      checkBudgetItems([item, { ...item, fields: { value: "200" } }]);
    }).toThrow(
      expect.objectContaining({
        code: "actions.batch_duplicate",
        field: "items[1]",
        value: 1,
        rule: expect.stringContaining("items[0]") as unknown,
      }),
    );
  }
  expect(() => {
    checkBudgetItems([
      { ...target, narrow: { country: "DK", channel: "web" } },
      { ...target, narrow: { channel: "web", country: "DK" } },
    ]);
  }).toThrow(expect.objectContaining({ code: "actions.batch_duplicate" }));
});

it("keeps different metrics, periods and split values distinct", () => {
  expect(() => {
    checkBudgetItems([
      target,
      { ...target, attach_metric: "orders" },
      { ...target, attach_from: "2027-02-01", attach_to: "2027-02-28" },
      { ...target, narrow: { country: "DK" } },
      { ...target, narrow: { country: "SE" } },
    ]);
  }).not.toThrow();
});
