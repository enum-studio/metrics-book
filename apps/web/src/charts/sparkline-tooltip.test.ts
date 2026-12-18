import { calendarDate } from "../shell/dates";
import { expect, it } from "vitest";
import {
  placeTooltip,
  pointLines,
  rangeSummary,
  stepIndex,
  tooltipElement,
} from "./sparkline-tooltip";

const brand = { locale: "en-GB", currency: "EUR" };
const viewport = { width: 400, height: 600 };
const size = { width: 100, height: 40 };

it("centres the tooltip over the point and above it", () => {
  // The box starts at 50, 200; the pointer is 60 in and 16 down.
  expect(
    placeTooltip({
      point: [60, 16],
      box: { left: 50, top: 200 },
      size,
      viewport,
    }),
  ).toEqual([60 - 50, 16 - 40 - 12]);
});

it("flips below the point when there is no room above", () => {
  const [, top] = placeTooltip({
    point: [60, 16],
    box: { left: 50, top: 10 },
    size,
    viewport,
  });
  expect(top).toBe(16 + 12);
});

it("clamps inside the window at both sides", () => {
  const left = placeTooltip({
    point: [2, 16],
    box: { left: 0, top: 200 },
    size,
    viewport,
  });
  expect(left[0]).toBe(4);
  const right = placeTooltip({
    point: [8, 16],
    box: { left: 390, top: 200 },
    size,
    viewport,
  });
  // Window edge minus the margin, as an offset from the box.
  expect(right[0] + 390).toBe(400 - 100 - 4);
});

it.each([
  [null, "ArrowRight", 0],
  [null, "ArrowLeft", 4],
  [2, "ArrowRight", 3],
  [4, "ArrowRight", 4],
  [0, "ArrowLeft", 0],
  [2, "Home", 0],
  [2, "End", 4],
  [2, "a", null],
] as const)("steps from %s on %s to %s", (current, key, expected) => {
  expect(stepIndex(current, key, 5)).toBe(expected);
});

it("steps nowhere without points", () => {
  expect(stepIndex(null, "ArrowRight", 0)).toBeNull();
});

it("words a point as its period then its formatted value", () => {
  const [date, value] = pointLines({
    category: "2026-09-07",
    name: "Sales",
    value: 1234.5,
    dateGrain: "week",
    format: "[$€]#,##0.00",
    brand,
  });
  expect(date).toMatch(/7/);
  expect(date).toMatch(/2026/);
  expect(value).toBe("Sales: €1,234.50");
});

it("shows a missing value as the format's empty text, not zero", () => {
  const [, line] = pointLines({
    category: "2026-09-07",
    name: "Sales",
    value: null,
    format: "#,##0",
    brand,
  });
  expect(line).not.toMatch(/: 0$/);
});

it("builds the tooltip from text nodes, never markup", () => {
  const element = tooltipElement(["<b>7 Sep</b>", "Sales: 1"]);
  expect(element.querySelector("b")).toBeNull();
  expect(element.textContent).toBe("<b>7 Sep</b>Sales: 1");
  expect(element.children).toHaveLength(2);
});

it("summarises the graph's range for a screen reader", () => {
  expect(
    rangeSummary({
      label: "Sales over the period",
      categories: ["2026-09-07", "2026-09-14", "2026-09-21"],
      values: [10, null, 4],
      dateGrain: "week",
      format: "#,##0",
      brand,
    }),
  ).toMatch(/^Sales over the period: .+ to .+, from 10 to 4, low 4, high 10$/);
});

it("keeps the plain label when no point has a value", () => {
  expect(
    rangeSummary({
      label: "Sales over the period",
      categories: ["2026-09-07"],
      values: [null],
      format: "#,##0",
      brand,
    }),
  ).toBe("Sales over the period");
});

it("gives a step that holds part of its days beside its date, not on the end of the range", () => {
  expect(
    rangeSummary({
      label: "Renewal rate over the period",
      categories: ["2026-10-26", "2026-11-02", "2026-11-30"],
      values: [0.768, 0.9, 0.698],
      dateGrain: "week",
      format: "0.0%",
      brand,
      toDate: { category: "2026-11-30", words: "to date" },
    }),
  ).toBe(
    `Renewal rate over the period: ${calendarDate("2026-10-26", "week")} to ${calendarDate("2026-11-30", "week")} to date, from 76.8% to 69.8%, low 69.8%, high 90.0%`,
  );
});

it("puts no brackets around words that bring their own", () => {
  expect(
    rangeSummary({
      label: "Sales over the period",
      categories: ["2026-11-23", "2026-11-30"],
      values: [10, 4],
      dateGrain: "week",
      format: "#,##0",
      brand,
      toDate: { category: "2026-11-30", words: "(1 of 7 days)" },
    }),
  ).toContain(`${calendarDate("2026-11-30", "week")} (1 of 7 days), from`);
});
