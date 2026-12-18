import { describe, expect, it } from "vitest";
import SHARED from "../../../api/test/goals-order-cases.json";
import type { Goal } from "./data";
import { GOAL } from "./fixture";
import { orderGoals, orderSplit, type Order } from "./order";

// The same cases run through the API's copy of the rule
// (apps/api/src/services/goals-order.test.ts): a drift in either fails one.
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
  parent?: Partial<Goal["metric"]>;
  names?: Record<string, string>;
  order: Order;
  expect: string[];
};
const CASES: Case[] = SHARED.cases as Case[];

const numbersOf = (given: Given) => ({
  so_far: given.so_far ?? null,
  target_to_date: given.target_to_date ?? null,
  full_target: null,
  pace: given.pace ?? null,
  gap: given.gap ?? null,
  landing: given.landing ?? null,
  last_year: null,
  status: null,
});

describe("the order shared with the API", () => {
  it.each(CASES.map((one) => [one.name, one] as const))("%s", (_name, one) => {
    if (one.kind === "goals") {
      const goals: Goal[] = one.rows.map((given) => ({
        ...GOAL,
        ...numbersOf(given),
        unavailable: given.unavailable ?? false,
        metric: {
          ...GOAL.metric,
          key: `shop.${given.name}`,
          name: given.name,
          label: null,
          unit: given.unit ?? "count",
          format: null,
        },
        target: {
          kind: given.level === undefined ? "budget" : "level",
          level: given.level ?? null,
          change: null,
        },
        children: [],
      }));
      expect(
        orderGoals(goals, one.order).map((goal) => goal.metric.name),
      ).toEqual(one.expect);
      return;
    }
    const parent: Goal = {
      ...GOAL,
      metric: { ...GOAL.metric, ...one.parent, label: null },
    };
    const shown = one.names ?? {};
    const rows = one.rows.map((given) => ({
      value: given.name,
      ...numbersOf(given),
    }));
    expect(
      orderSplit(
        parent,
        rows,
        one.order,
        (row) => shown[row.value] ?? row.value,
      ).map((row) => row.value),
    ).toEqual(one.expect);
  });
});
