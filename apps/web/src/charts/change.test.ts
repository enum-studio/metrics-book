import { expect, it } from "vitest";
import { pointTooltip, verdict } from "./change";

const BRAND = { locale: "en-GB", currency: "EUR" };

it("puts the value, last year and the change with its verdict in a point's tooltip", () => {
  expect(
    pointTooltip({
      date: "9 Nov 2026",
      name: "Net sales",
      value: 1200,
      previous: 1000,
      comparisonLabel: "Last year",
      format: "[$€]#,##0",
      brand: BRAND,
      direction: "higher",
    }),
  ).toBe(
    "9 Nov 2026\nNet sales: €1,200\nLast year: €1,000\nChange: +20.0%, better",
  );
  expect(
    pointTooltip({
      date: "9 Nov 2026",
      name: "Returns",
      value: 1200,
      previous: 1000,
      comparisonLabel: "Previous period",
      format: "#,##0",
      brand: BRAND,
      direction: "lower",
    }),
  ).toBe(
    "9 Nov 2026\nReturns: 1,200\nPrevious period: 1,000\nChange: +20.0%, worse",
  );
});

it("leaves out the change without a comparison value, and the verdict without a direction", () => {
  expect(
    pointTooltip({
      date: "9 Nov 2026",
      name: "Net sales",
      value: 1200,
      comparisonLabel: "Last year",
      format: "#,##0",
      brand: BRAND,
      direction: "higher",
    }),
  ).toBe("9 Nov 2026\nNet sales: 1,200");
  expect(
    pointTooltip({
      date: "9 Nov 2026",
      name: "Net sales",
      value: 1200,
      previous: null,
      comparisonLabel: "Last year",
      format: "#,##0",
      brand: BRAND,
      direction: "higher",
    }),
  ).toBe("9 Nov 2026\nNet sales: 1,200\nLast year: No value");
  expect(verdict(0.2, null)).toBeNull();
  expect(verdict(0, "higher")).toBe("flat");
  expect(verdict(-0.2, "lower")).toBe("better");
});
