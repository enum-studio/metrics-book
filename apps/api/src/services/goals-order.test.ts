import { describe, expect, it } from "vitest";
import type { GoalNode, GoalsAnswer } from "./goals-shapes.js";
import { orderGoals, planOrder, type GoalOrder } from "./goals-order.js";
import SHARED from "../../test/goals-order-cases.json" with { type: "json" };

type Numbers = Partial<
  Pick<
    GoalNode,
    "so_far" | "target_to_date" | "pace" | "gap" | "landing" | "unavailable"
  >
>;
function goal(
  name: string,
  numbers: Numbers = {},
  metric: Partial<GoalNode["metric"]> = {},
  children: GoalNode[] = [],
  level: string | null = null,
): GoalNode {
  return {
    so_far: null,
    target_to_date: null,
    full_target: null,
    pace: null,
    gap: null,
    landing: null,
    last_year: null,
    status: null,
    unavailable: false,
    metric: {
      key: `shop.${name}`,
      dataset: "shop",
      name,
      label: null,
      unit: "count",
      format: "#,##0",
      direction: "higher_is_better",
      owner: null,
      ...metric,
    },
    target: { kind: level === null ? "budget" : "level", level, change: null },
    split: null,
    children,
    ...numbers,
  };
}
const row = (value: string, numbers: Numbers = {}) => ({
  value,
  so_far: null,
  target_to_date: null,
  full_target: null,
  pace: null,
  gap: null,
  landing: null,
  last_year: null,
  status: null,
  ...numbers,
});
const request = (
  by: GoalOrder["by"],
  direction: GoalOrder["direction"] = "asc",
  gap: GoalOrder["gap"] = "percent",
): GoalOrder => ({ by, direction, gap, source: "request" });
const empty = { guardrails: [], splits: [] };
const names = (goals: GoalNode[]) => goals.map((g) => g.metric.name);
const values = (answer: Pick<GoalsAnswer, "splits">) =>
  (answer.splits[0]?.rows ?? []).map((r) => r.value);
const rebound = (splits: GoalsAnswer["splits"], metric: string) =>
  splits.map((split) => ({ ...split, metric }));

describe("ordering the rows of a goals answer", () => {
  const markets: GoalsAnswer["splits"] = [
    {
      metric: "shop.sales",
      dimension: "market",
      budgeted: true,
      unavailable: false,
      rows: [
        row("Bahrain", {
          so_far: "144",
          target_to_date: "114",
          pace: "1.26",
          gap: "30",
        }),
        row("Oman", {
          so_far: "76",
          target_to_date: "25",
          pace: "3.1",
          gap: "51",
        }),
        row("Qatar", {
          so_far: "800",
          target_to_date: "1075",
          pace: "0.74",
          gap: "-275",
        }),
        row("UAE", {
          so_far: "4845",
          target_to_date: "6252",
          pace: "0.77",
          gap: "-1407",
        }),
        row("Unknown", {}),
      ],
    },
  ];
  const tree = [goal("sales")];
  const split = (order: GoalOrder, rows = markets) =>
    values(orderGoals({ tree, ...empty, splits: rows }, order));

  it("sorts a split's rows by each number column, both ways", () => {
    expect(split(request("so_far", "desc"))).toEqual([
      "UAE",
      "Qatar",
      "Bahrain",
      "Oman",
      "Unknown",
    ]);
    expect(split(request("so_far", "asc"))).toEqual([
      "Oman",
      "Bahrain",
      "Qatar",
      "UAE",
      "Unknown",
    ]);
    expect(split(request("target", "asc"))).toEqual([
      "Oman",
      "Bahrain",
      "Qatar",
      "UAE",
      "Unknown",
    ]);
    expect(split(request("name", "desc"))).toEqual([
      "Unknown",
      "UAE",
      "Qatar",
      "Oman",
      "Bahrain",
    ]);
  });

  it("sorts progress by the pace, or by the gap when it reads absolute", () => {
    expect(split(request("progress", "asc"))).toEqual([
      "Qatar",
      "UAE",
      "Bahrain",
      "Oman",
      "Unknown",
    ]);
    expect(split(request("progress", "asc", "absolute"))).toEqual([
      "UAE",
      "Qatar",
      "Bahrain",
      "Oman",
      "Unknown",
    ]);
  });

  it("puts a row with no value last whichever way it sorts", () => {
    expect(split(request("so_far", "asc")).at(-1)).toBe("Unknown");
    expect(split(request("so_far", "desc")).at(-1)).toBe("Unknown");
  });

  it("opens a split furthest behind first when the plan says gap", () => {
    expect(split(planOrder("gap", "percent"))).toEqual([
      "Qatar",
      "UAE",
      "Bahrain",
      "Oman",
      "Unknown",
    ]);
    expect(split(planOrder("gap", "absolute"))).toEqual([
      "UAE",
      "Qatar",
      "Bahrain",
      "Oman",
      "Unknown",
    ]);
    expect(split(planOrder("so_far", "percent"))[0]).toBe("UAE");
    expect(split(planOrder("name", "percent"))[0]).toBe("Bahrain");
  });

  it("reads behind the other way for a lower-is-better metric", () => {
    const cost = [goal("cost", {}, { direction: "lower_is_better" })];
    const rows = rebound(markets, "shop.cost");
    expect(
      values(
        orderGoals(
          { tree: cost, ...empty, splits: rows },
          planOrder("gap", "percent"),
        ),
      ),
    ).toEqual(["Oman", "Bahrain", "UAE", "Qatar", "Unknown"]);
  });

  it("measures an in-band metric by its distance from the band", () => {
    const band = [goal("band", {}, { direction: "in_band" })];
    const rows = rebound(markets, "shop.band");
    expect(
      values(
        orderGoals(
          { tree: band, ...empty, splits: rows },
          planOrder("gap", "absolute"),
        ),
      )[0],
    ).toBe("UAE");
  });

  it("applies a plan's split_sort to splits only, never to the goals", () => {
    const goals = [goal("sales", { so_far: "1" }), goal("a", { so_far: "2" })];
    const out = orderGoals(
      { tree: goals, ...empty, splits: markets },
      planOrder("so_far", "percent"),
    );
    expect(names(out.tree)).toEqual(["sales", "a"]);
    expect(values(out)[0]).toBe("UAE");
  });

  it("sorts siblings among themselves and keeps each parent's children under it", () => {
    const tree = [
      goal("root", { so_far: "9" }, {}, [
        goal("b", { so_far: "5" }, {}, [
          goal("z", { so_far: "1" }),
          goal("y", { so_far: "2" }),
        ]),
        goal("a", { so_far: "7" }),
      ]),
    ];
    const out = orderGoals(
      { tree, ...empty, splits: [] },
      request("so_far", "desc"),
    );
    expect(names(out.tree)).toEqual(["root"]);
    const children = out.tree[0]?.children ?? [];
    expect(names(children)).toEqual(["a", "b"]);
    expect(names(children[1]?.children ?? [])).toEqual(["y", "z"]);
  });

  it("leaves siblings in their order for a number whose units differ", () => {
    const tree = [
      goal("orders", { so_far: "5", pace: "0.9", gap: "-1" }),
      goal(
        "rate",
        { so_far: "0.1", pace: "1.1", gap: "0.01" },
        { unit: "ratio", format: "0.0%" },
      ),
      goal("visits", { so_far: "2", pace: "1", gap: "0" }),
    ];
    const by = (order: GoalOrder) =>
      names(orderGoals({ tree, ...empty, splits: [] }, order).tree);
    expect(by(request("so_far", "asc"))).toEqual(["orders", "rate", "visits"]);
    expect(by(request("progress", "asc", "absolute"))).toEqual([
      "orders",
      "rate",
      "visits",
    ]);
    // The pace is a ratio and the name is text: both always compare.
    expect(by(request("progress", "asc"))).toEqual([
      "orders",
      "visits",
      "rate",
    ]);
    expect(by(request("name", "desc"))).toEqual(["visits", "rate", "orders"]);
  });

  it("sorts guardrails as one level and a level goal's target by its level", () => {
    const guardrails = [
      goal("a", {}, {}, [], "30"),
      goal("b", {}, {}, [], "10"),
    ];
    const out = orderGoals(
      { tree: [], guardrails, splits: [] },
      request("target", "asc"),
    );
    expect(names(out.guardrails)).toEqual(["b", "a"]);
  });

  it("does not change the rows it orders", () => {
    const input = structuredClone(markets);
    orderGoals({ tree, ...empty, splits: input }, request("so_far", "desc"));
    expect(input).toEqual(markets);
  });
});

// The same cases run through the Goals page's copy of the rule
// (apps/web/src/goals/order.test.ts): a drift in either fails one of them.
type Given = {
  name: string;
  so_far?: string;
  target_to_date?: string;
  pace?: string;
  gap?: string;
  landing?: string;
  unit?: string;
  level?: string;
  unavailable?: boolean;
};
type Case = {
  name: string;
  kind: "goals" | "split";
  rows: Given[];
  parent?: Partial<GoalNode["metric"]>;
  names?: Record<string, string>;
  order: Pick<GoalOrder, "by" | "direction" | "gap">;
  expect: string[];
};
const CASES: Case[] = SHARED.cases as Case[];
const numbersOf = (given: Given): Numbers => ({
  so_far: given.so_far ?? null,
  target_to_date: given.target_to_date ?? null,
  pace: given.pace ?? null,
  gap: given.gap ?? null,
  landing: given.landing ?? null,
});

describe("the order shared with the Goals page", () => {
  it.each(CASES.map((one) => [one.name, one] as const))("%s", (_name, one) => {
    const order: GoalOrder = {
      ...(one.order as GoalOrder),
      source: "request",
    };
    if (one.kind === "goals") {
      const tree = one.rows.map((given) =>
        goal(
          given.name,
          { ...numbersOf(given), unavailable: given.unavailable ?? false },
          { unit: given.unit ?? "count" },
          [],
          given.level ?? null,
        ),
      );
      expect(names(orderGoals({ tree, ...empty }, order).tree)).toEqual(
        one.expect,
      );
      return;
    }
    const parent = {
      ...one.parent,
      key: "shop.parent",
    };
    const shown = one.names ?? {};
    const out = orderGoals(
      {
        tree: [goal("parent", {}, parent)],
        guardrails: [],
        splits: [
          {
            metric: "shop.parent",
            dimension: "market",
            field: "shop.market",
            budgeted: true,
            unavailable: false,
            rows: one.rows.map((given) => row(given.name, numbersOf(given))),
          },
        ],
      },
      order,
      (value) => shown[value] ?? value,
    );
    expect(values(out)).toEqual(one.expect);
  });
});
