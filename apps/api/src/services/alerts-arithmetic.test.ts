import { numeric } from "./metric-values-data.js";
import { expect, it } from "vitest";
import {
  alertGroups,
  alertPeriod,
  comparisonPeriod,
  type AlertValue,
} from "./alerts-arithmetic.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";

const current: AlertValue[] = [{ by: { country: "DK" }, value: "110" }];
const previous: AlertValue[] = [{ by: { country: "DK" }, value: "100" }];
const evaluate = (
  when: CatalogAlertRule["when"],
  value = current,
  compared = previous,
) => alertGroups(when, value, compared);

it.each([
  ["+10%", "110", true],
  ["+10%", "90", false],
  ["-5%", "95", true],
  ["-5%", "110", false],
  ["±10%", "90", true],
  ["±10%", "110", true],
  ["±10%", "99", false],
])("evaluates %s against 100 at %s", (change, value, triggered) => {
  expect(
    evaluate({ change, against: "prior_period" }, [
      { by: { country: "DK" }, value },
    ])[0]?.triggered,
  ).toBe(triggered);
});

it("does not compute change from zero or missing groups", () => {
  for (const compared of [[], [{ by: { country: "DK" }, value: "0" }]]) {
    expect(
      evaluate(
        { change: "+10%", against: "prior_period" },
        current,
        compared,
      )[0],
    ).toMatchObject({ change: null, triggered: false });
  }
  expect(
    evaluate({ change: "-5%", against: "prior_period" }, [], previous),
  ).toEqual([
    {
      by: { country: "DK" },
      value: null,
      compared: "100",
      change: null,
      triggered: false,
    },
  ]);
});

it("matches groups by dimensions rather than row order and preserves decimal values", () => {
  const result = evaluate(
    { change: "-5%", against: "prior_period" },
    [{ by: { country: "SE" }, value: "95.000000000001" }, ...current],
    [...previous, { by: { country: "SE" }, value: "200" }],
  );
  expect(
    result.map((group) => [group.by.country, group.value, group.triggered]),
  ).toEqual([
    ["DK", "110", false],
    ["SE", "95.000000000001", true],
  ]);
});

it("uses strict bounds and handles null values", () => {
  expect(evaluate({ above: 110 })[0]?.triggered).toBe(false);
  expect(evaluate({ above: 109 })[0]?.triggered).toBe(true);
  expect(evaluate({ below: 111 })[0]?.triggered).toBe(true);
  expect(evaluate({ below: 110 })[0]?.triggered).toBe(false);
  expect(
    evaluate({ below: 110 }, [{ by: {}, value: null }])[0]?.triggered,
  ).toBe(false);
});

it.each([
  ["day", "monday", "2026-03-01T12:00:00Z", "2026-02-28", "2026-03-01"],
  ["month", "monday", "2026-03-01T00:00:00Z", "2026-02-01", "2026-03-01"],
  ["week", "monday", "2026-11-24T12:00:00Z", "2026-11-16", "2026-11-23"],
  ["week", "sunday", "2026-11-24T12:00:00Z", "2026-11-15", "2026-11-22"],
] as const)(
  "takes the last complete %s",
  (grain, weekStarts, asOf, start, end) => {
    expect(alertPeriod(grain, weekStarts, new Date(asOf))).toEqual({
      start,
      end,
    });
  },
);

it.each([
  ["day", "2025-02-28", "2025-03-01", "2024-02-28", "2024-02-29"],
  ["week", "2025-02-24", "2025-03-03", "2024-02-26", "2024-03-04"],
  ["month", "2025-02-01", "2025-03-01", "2024-02-01", "2024-03-01"],
] as const)(
  "compares one complete %s across leap years",
  (grain, start, end, previousStart, previousEnd) => {
    expect(comparisonPeriod({ start, end }, grain, "prior_year")).toEqual({
      start: previousStart,
      end: previousEnd,
    });
  },
);

it.each([
  ["+10%", "3.29999999999999999999", false],
  ["+10%", "3.3", true],
  ["+10%", "3.30000000000000000001", true],
  ["-10%", "2.69999999999999999999", true],
  ["-10%", "2.7", true],
  ["-10%", "2.70000000000000000001", false],
  ["±10%", "3.29999999999999999999", false],
  ["±10%", "3.3", true],
  ["±10%", "3.30000000000000000001", true],
  ["±10%", "2.69999999999999999999", true],
  ["±10%", "2.7", true],
  ["±10%", "2.70000000000000000001", false],
])("compares %s exactly at %s against 3", (change, value, triggered) => {
  const [group] = alertGroups(
    { change, against: "prior_period" },
    [{ by: {}, value }],
    [{ by: {}, value: "3" }],
  );
  expect(group?.triggered).toBe(triggered);
});

it.each([
  ["3.29999999999999999999", false, true],
  ["3.3", false, false],
  ["3.30000000000000000001", true, false],
])("compares absolute bounds exactly at %s", (value, above, below) => {
  expect(
    alertGroups({ above: 3.3 }, [{ by: {}, value }], [])[0]?.triggered,
  ).toBe(above);
  expect(
    alertGroups({ below: 3.3 }, [{ by: {}, value }], [])[0]?.triggered,
  ).toBe(below);
});

it.each([
  ["-0.10000000000000000001", true],
  ["-0.1", false],
  ["0", false],
  ["3.3", false],
  ["3.30000000000000000001", true],
  [null, false],
])("compares an expected range exactly at %s", (value, triggered) => {
  const [group] = alertGroups(
    { outside: "expected" },
    [{ by: {}, value }],
    [],
    { min: "-0.1", max: "3.3" },
  );
  expect(group).toMatchObject({
    value,
    compared: null,
    change: null,
    triggered,
  });
});

it("preserves the weekday and seven-day length of a prior-year week", () => {
  expect(
    comparisonPeriod(
      { start: "2026-11-16", end: "2026-11-23" },
      "week",
      "prior_year",
    ),
  ).toEqual({ start: "2025-11-17", end: "2025-11-24" });
});

it("keeps a missing current group quiet in canonical dimension order", () => {
  expect(
    alertGroups(
      { change: "-10%", against: "prior_period" },
      [{ by: { channel: "direct" }, value: "3" }],
      [
        { by: { channel: "direct" }, value: "3" },
        { by: { channel: "affiliate" }, value: "1" },
      ],
    ),
  ).toEqual([
    {
      by: { channel: "affiliate" },
      value: null,
      compared: "1",
      change: null,
      triggered: false,
    },
    {
      by: { channel: "direct" },
      value: "3",
      compared: "3",
      change: 0,
      triggered: false,
    },
  ]);
});

it.each(["NaN", "Infinity", "-Infinity", null])(
  "treats %s as no value",
  (value) => {
    const normalized = numeric(value);
    expect(normalized).toBeNull();
    expect(
      alertGroups({ above: 0 }, [{ by: {}, value: normalized }], [])[0],
    ).toMatchObject({ value: null, triggered: false });
  },
);
it("compares exponent notation and negative bases exactly", () => {
  expect(
    alertGroups(
      { change: "+10%", against: "prior_period" },
      [{ by: {}, value: "-2.7e0" }],
      [{ by: {}, value: "-3" }],
    )[0],
  ).toMatchObject({ change: 0.1, triggered: true });
});

it.each([
  ["50", false, false],
  ["50.01", true, false],
  ["80", true, false],
  ["100", true, false],
  ["100.0000001", false, true],
  ["120", false, true],
])(
  "tiles two bands with no gap and no overlap at %s",
  (value, warning, critical) => {
    const groups = (when: CatalogAlertRule["when"]) =>
      alertGroups(when, [{ by: {}, value }], [])[0]?.triggered;
    expect(groups({ above: 50, at_most: 100 })).toBe(warning);
    expect(groups({ above: 100 })).toBe(critical);
  },
);

it("bounds a below band from below with an inclusive at_least", () => {
  const groups = (value: string) =>
    alertGroups({ below: 50, at_least: 10 }, [{ by: {}, value }], [])[0]
      ?.triggered;
  expect([groups("50"), groups("49.9"), groups("10"), groups("9.9")]).toEqual([
    false,
    true,
    true,
    false,
  ]);
});

it("leaves out a group whose by values are all empty only when asked", () => {
  const rows: AlertValue[] = [
    { by: { partner: null }, value: "9" },
    { by: { partner: "" }, value: "9" },
    { by: { partner: "A" }, value: "9" },
  ];
  expect(alertGroups({ above: 5 }, rows, [])).toHaveLength(3);
  const kept = alertGroups({ above: 5 }, rows, [], undefined, true);
  expect(kept.map((group) => group.by)).toEqual([{ partner: "A" }]);
  expect(
    alertGroups({ above: 5 }, [{ by: {}, value: "9" }], [], undefined, true),
  ).toHaveLength(1);
});
