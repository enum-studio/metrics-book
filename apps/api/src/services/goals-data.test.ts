import { expect, it } from "vitest";
import { definitionDigest } from "./definition-digest.js";
import {
  GoalDecimal,
  MAX_GOAL_LOOKUPS,
  allSettledOrFirstFailure,
  goalArithmetic,
  goalLookups,
  goalPeriod,
  goalRows,
  lastYear,
  paceStatus,
  visibleGoalTree,
} from "./goals-data.js";
import type { GoalDirection, PlanNode, StatusRules } from "./goals-shapes.js";

const rules: StatusRules = {
  at_risk: "0.98",
  off_track: "0.93",
  band: { on_track: "0.03", at_risk: "0.08" },
};
const now = new Date("2026-11-30T23:59:00Z");
it("includes nested team plans in the API's definition digest", () => {
  const entry = {
    path: "goals/2026/marketing.yml",
    type: "blob",
    mode: "100644",
    sha: "a".repeat(40),
  };
  expect(definitionDigest([entry])).not.toBe(
    definitionDigest([{ ...entry, sha: "b".repeat(40) }]),
  );
});
it("retains finite digits beyond 36 places after rational cancellation", () => {
  const tiny = `0.${"0".repeat(49)}1`;
  expect(
    GoalDecimal.of(tiny)
      .multiply(GoalDecimal.of("3"))
      .divide(GoalDecimal.of("3"))
      .text(),
  ).toBe(tiny);
});
it.each([
  [undefined, "2026-Q4", "2026-10-01", "2026-12-31"],
  ["2026", "2026", "2026-01-01", "2026-12-31"],
  ["2026-Q1", "2026-Q1", "2026-01-01", "2026-03-31"],
  ["2024-02", "2024-02", "2024-02-01", "2024-02-29"],
])("parses %s as an inclusive UTC window", (input, key, start, end) => {
  expect(goalPeriod(input, Number(key.slice(0, 4)), now)).toEqual({
    key,
    start,
    end,
  });
});
it.each([
  "2026-Q0",
  "2026-Q5",
  "2026-00",
  "2026-13",
  "2027",
  "2026-2",
  "2026-02-01",
  "2026-11extra",
])("refuses invalid plan period %s", (input) => {
  expect(() => goalPeriod(input, 2026, now)).toThrow("Choose a period");
});
it("clamps leap-day comparisons without moving into March", () => {
  expect(lastYear("2024-02-29")).toBe("2023-02-28");
  expect(lastYear("2024-03-31")).toBe("2023-03-31");
});
const statuses: [GoalDirection, string, string][] = [
  ["higher_is_better", "0.98", "on_track"],
  ["higher_is_better", "0.979999999999999999999", "at_risk"],
  ["higher_is_better", "0.93", "at_risk"],
  ["higher_is_better", "0.929999999999999999999", "off_track"],
  ["lower_is_better", "1.02", "on_track"],
  ["lower_is_better", "1.020000000000000000001", "at_risk"],
  ["lower_is_better", "1.07", "at_risk"],
  ["lower_is_better", "1.070000000000000000001", "off_track"],
  ["in_band", "0.97", "on_track"],
  ["in_band", "1.03", "on_track"],
  ["in_band", "1.030000000000000000001", "at_risk"],
  ["in_band", "0.92", "at_risk"],
  ["in_band", "1.08", "at_risk"],
  ["in_band", "1.080000000000000000001", "off_track"],
];
it.each(statuses)(
  "classifies %s pace %s at exact boundaries",
  (direction, pace, expected) => {
    expect(paceStatus(GoalDecimal.of(pace), direction, rules)).toBe(expected);
  },
);
const budget: Pick<PlanNode, "direction" | "target"> = {
  direction: "higher_is_better",
  target: { kind: "budget", value: null },
};
it("computes G2 budget pace and landing without binary rounding", () => {
  expect(
    goalArithmetic(budget, rules, {
      so_far: "9007199254740993.01",
      target_to_date: "9007199254740993.01",
      full_target: "18014398509481986.02",
      last_year: "8000000000000000.01",
    }),
  ).toEqual({
    so_far: "9007199254740993.01",
    target_to_date: "9007199254740993.01",
    full_target: "18014398509481986.02",
    last_year: "8000000000000000.01",
    pace: "1.000000",
    gap: "0",
    landing: "18014398509481986.02",
    status: "on_track",
  });
});
it("gives the gap as so far minus target to date, exact and signed", () => {
  const read = (so_far: string | null, target_to_date: string | null) =>
    goalArithmetic(budget, rules, {
      so_far,
      target_to_date,
      full_target: null,
      last_year: null,
    }).gap;
  expect(read("5", "10")).toBe("-5");
  expect(read("12.5", "10")).toBe("2.5");
  expect(read("9007199254740993.01", "9007199254740992")).toBe("1.01");
  expect(read("0", "0")).toBe("0");
  expect(read(null, "10")).toBeNull();
  expect(read("5", null)).toBeNull();
});
it("measures a level goal's gap against the level and a change goal's against last year's target window", () => {
  const level = goalArithmetic(
    { direction: "lower_is_better", target: { kind: "level", value: "0.05" } },
    rules,
    {
      so_far: "0.051",
      target_to_date: null,
      full_target: null,
      last_year: null,
    },
  );
  expect(level.gap).toBe("0.001");
});
it("measures a change goal's gap against last year's value times one plus the change", () => {
  const change = (so_far: string, last_year: string, value: string) =>
    goalArithmetic(
      {
        direction: "higher_is_better",
        target: { kind: "vs_last_year", value },
      },
      rules,
      { so_far, target_to_date: last_year, full_target: null, last_year },
    );
  // The target is last year's window times one plus the change: 100 and +10%
  // asks for 110.
  expect(change("104", "100", "0.10")).toMatchObject({
    target_to_date: "110",
    gap: "-6",
  });
  expect(change("115.5", "100", "0.10").gap).toBe("5.5");
  expect(change("90", "100", "-0.10").gap).toBe("0");
  expect(
    goalArithmetic(
      {
        direction: "higher_is_better",
        target: { kind: "vs_last_year", value: "0.10" },
      },
      rules,
      { so_far: "5", target_to_date: null, full_target: null, last_year: null },
    ).gap,
  ).toBeNull();
});
it("uses exact pace in landing even when its wire division repeats", () => {
  const result = goalArithmetic(budget, rules, {
    so_far: "1",
    target_to_date: "3",
    full_target: "6",
    last_year: null,
  });
  expect(result.pace).toBe(`0.${"3".repeat(36)}`);
  expect(result.landing).toBe("2");
});
it("uses the governed ratio for a level and never invents a landing", () => {
  expect(
    goalArithmetic(
      {
        direction: "lower_is_better",
        target: { kind: "level", value: "0.05" },
      },
      rules,
      {
        so_far: "0.051",
        target_to_date: null,
        full_target: null,
        last_year: "0.06",
      },
    ),
  ).toMatchObject({
    target_to_date: "0.05",
    full_target: null,
    pace: "1.020000",
    gap: "0.001",
    landing: null,
    status: "on_track",
  });
});
it("applies a change to both prior-year target windows", () => {
  expect(
    goalArithmetic(
      {
        direction: "higher_is_better",
        target: { kind: "vs_last_year", value: "0.10" },
      },
      rules,
      {
        so_far: "100",
        target_to_date: "100",
        full_target: "200",
        last_year: "100",
      },
    ),
  ).toMatchObject({
    target_to_date: "110",
    full_target: "220",
    landing: "200",
    status: "off_track",
  });
});
it.each([null, "0"])(
  "leaves zero or missing target %s without a verdict",
  (target_to_date) => {
    expect(
      goalArithmetic(budget, rules, {
        so_far: "1",
        target_to_date,
        full_target: "10",
        last_year: null,
      }),
    ).toMatchObject({ pace: null, landing: null, status: null });
  },
);
it("moves readable descendants through several hidden parents", () => {
  type Node = { metric: string; children: Node[] };
  const tree: Node[] = [
    {
      metric: "hidden",
      children: [
        {
          metric: "visible",
          children: [
            { metric: "hidden2", children: [{ metric: "leaf", children: [] }] },
          ],
        },
        { metric: "sibling", children: [] },
      ],
    },
  ];
  expect(
    visibleGoalTree(tree, new Set(["visible", "leaf", "sibling"])),
  ).toEqual([
    { metric: "visible", children: [{ metric: "leaf", children: [] }] },
    { metric: "sibling", children: [] },
  ]);
  expect(visibleGoalTree(tree, new Set())).toEqual([]);
});

it("keeps split gaps, gives budget-only values zero actuals and never spreads totals", () => {
  const cells = (rows: [string, string | null, string | null][]) =>
    new Map(
      rows.map(([member, actual, plan]) => [
        member,
        new Map([
          ["shop.sales", actual],
          ["shop.plan_sales", plan],
        ]),
      ]),
    );
  const windows = {
    actual: cells([
      ["DK", "100", "90"],
      ["SE", "30", null],
      ["NO", null, "20"],
    ]),
    before: cells([
      ["DK", "80", null],
      ["SE", "20", null],
    ]),
    full: cells([
      ["DK", "150", "180"],
      ["SE", "40", null],
      ["NO", null, "40"],
    ]),
    prior_full: cells([]),
  };
  const node: PlanNode = { metric: "shop.sales", ...budget, children: [] };
  windows.actual.set(
    "FI",
    new Map([
      ["shop.sales", null],
      ["shop.plan_sales", null],
      ["shop.orders", "1"],
    ]),
  );
  expect(goalRows(node, rules, windows, true, true, true)).toMatchObject([
    {
      value: "DK",
      so_far: "100",
      target_to_date: "90",
      full_target: "180",
      last_year: "80",
      status: "on_track",
    },
    {
      value: "NO",
      so_far: "0",
      target_to_date: "20",
      full_target: "40",
      last_year: null,
      status: "off_track",
    },
    {
      value: "SE",
      so_far: "30",
      target_to_date: null,
      full_target: null,
      pace: null,
      gap: null,
      landing: null,
      status: null,
    },
  ]);
  const unbudgeted = goalRows(node, rules, windows, false, true, true);
  expect(
    unbudgeted.every(
      (row) =>
        row.target_to_date === null &&
        row.pace === null &&
        row.gap === null &&
        row.landing === null &&
        row.status === null,
    ),
  ).toBe(true);
  expect(unbudgeted.find((row) => row.value === "DK")).toMatchObject({
    so_far: "100",
    last_year: "80",
  });
  expect(
    goalRows(node, rules, windows, true, true, false).find(
      (row) => row.value === "NO",
    )?.so_far,
  ).toBeNull();
});

it("uses every day of the previous full February after a leap year", () => {
  const period = goalPeriod("2025-02", 2025, now);
  const prior = goalPeriod(period.key.replace(/^\d{4}/u, "2024"), 2024, now);
  expect(prior).toEqual({
    key: "2024-02",
    start: "2024-02-01",
    end: "2024-02-29",
  });
});
it.each([
  ["higher_is_better", "0.9", "on_track"],
  ["higher_is_better", "0.8", "at_risk"],
  ["higher_is_better", "0.799999999999", "off_track"],
  ["lower_is_better", "1.1", "on_track"],
  ["lower_is_better", "1.2", "at_risk"],
  ["in_band", "1.1", "on_track"],
  ["in_band", "1.2", "at_risk"],
] as const)(
  "uses custom thresholds for %s at %s",
  (direction, pace, status) => {
    expect(
      paceStatus(GoalDecimal.of(pace), direction, {
        at_risk: "0.9",
        off_track: "0.8",
        band: { on_track: "0.1", at_risk: "0.2" },
      }),
    ).toBe(status);
  },
);

/**
 * A catalog whose lookups each hold one of `connections` connections, as
 * catalog.getMetric holds one for its snapshot. A lookup that finds none free
 * fails as the pool's two-second wait does, and the read answers 503.
 */
function catalogPool(connections: number) {
  const seen = { open: 0, peak: 0, keys: [] as string[] };
  const lookUp = async (key: string) => {
    seen.keys.push(key);
    if (seen.open >= connections)
      throw new Error("timeout exceeded when trying to connect");
    seen.open += 1;
    seen.peak = Math.max(seen.peak, seen.open);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    seen.open -= 1;
    return !key.startsWith("hidden.");
  };
  return { seen, lookUp };
}

it("looks up a plan with more goals than catalog connections a few at a time", async () => {
  // The public demo's company plan asks for about 20 lookups: 13 goals, the
  // plans of its budget goals and both plan roots.
  const keys = Array.from(
    { length: 20 },
    (_, i) => `sales.metric_${String(i)}`,
  );
  const { seen, lookUp } = catalogPool(MAX_GOAL_LOOKUPS);
  const visible = goalLookups(lookUp);
  const answers = await Promise.all([
    ...keys.map((key) => visible(key)),
    visible("hidden.metric"),
    // A key asked again shares the first lookup.
    visible("sales.metric_0"),
  ]);
  expect(answers).toEqual([...keys.map(() => true), false, true]);
  expect(seen.peak).toBe(MAX_GOAL_LOOKUPS);
  expect(seen.keys.toSorted()).toEqual([...keys, "hidden.metric"].toSorted());
});

it("starts no waiting lookup once one has failed", async () => {
  const started: string[] = [];
  const visible = goalLookups(async (key) => {
    started.push(key);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (key === "sales.a") throw new Error("catalog unavailable");
    return true;
  }, 2);
  const outcomes = await Promise.allSettled(
    ["sales.a", "sales.b", "sales.c", "sales.d"].map((key) => visible(key)),
  );
  expect(started).toEqual(["sales.a", "sales.b"]);
  expect(outcomes.map((outcome) => outcome.status)).toEqual([
    "rejected",
    "fulfilled",
    "rejected",
    "rejected",
  ]);
  await expect(visible("sales.e")).rejects.toThrow("catalog unavailable");
});

it("answers a failed read only after every started lookup has finished", async () => {
  const finished: string[] = [];
  const visible = goalLookups(async (key) => {
    // sales.a fails at once; sales.b, already started, is still running.
    if (key === "sales.a") throw new Error("catalog unavailable");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    finished.push(key);
    return true;
  }, 2);
  const read = allSettledOrFirstFailure(
    ["sales.a", "sales.b", "sales.c"].map((key) => visible(key)),
  );
  await expect(read).rejects.toThrow("catalog unavailable");
  // Promise.all would have answered before sales.b wrote its audit row.
  expect(finished).toEqual(["sales.b"]);
});

it("answers every value in order when no lookup fails", async () => {
  await expect(
    allSettledOrFirstFailure([Promise.resolve(1), Promise.resolve(2)]),
  ).resolves.toEqual([1, 2]);
});
