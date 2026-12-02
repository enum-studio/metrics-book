import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { GoalPlan, PlanNode } from "./goals-shapes.js";
import type { MetricAnswer } from "./catalog-shapes.js";
import { createGoalsService } from "./goals.js";
import type { RateLimiter } from "./rate-limit.js";
import { goalsAnswer } from "../../test/goals-answers.js";

const ROOT = "sales.total_net";
const LEFT = "sales.left_total";
const RIGHT = "sales.right_total";
const caller: Principal = {
  kind: "person",
  id: "person-1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
};
const node = (metric: string, children: PlanNode[] = []): PlanNode => ({
  metric,
  direction: "higher_is_better",
  target: { kind: "vs_last_year", value: "0.1" },
  children,
});
const plan: GoalPlan = {
  year: 2026,
  team: null,
  title: "Plan",
  objective: "Grow",
  root: ROOT,
  file: "goals/2026.yml",
  // Each child reads its own date column, so each is a batch of its own and a sibling of the other.
  tree: node(ROOT, [node(LEFT), node(RIGHT)]),
  guardrails: [],
  status: {
    at_risk: "0.98",
    off_track: "0.93",
    band: { on_track: "0.03", at_risk: "0.08" },
  },
};

/** Every metric shares one calendar date; the facts of ROOT and LEFT end on their own days. */
const FRESH: Record<string, string | undefined> = {
  [ROOT]: "root_fact",
  [LEFT]: "left_fact",
  [RIGHT]: undefined,
};
const LAST_FACT: Record<string, string> = {
  root_fact: "2026-11-10",
  left_fact: "2026-11-12",
  root_date: "2026-12-31",
};

function service() {
  const aqls: string[] = [];
  const goals = createGoalsService({
    pages: { goals: [plan], record_types: [] } as never,
    catalog: {
      forPrincipal: () => ({
        getMetric: (_: Principal, { name }: { name: string }) =>
          Promise.resolve({
            name: name.split(".")[1],
            label: name,
            format: null,
            tags: [],
            dataset: "sales",
            values: {
              date: "root_date",
              freshness_date: FRESH[name],
              matures_after_days: 0,
              breakdowns: {},
            },
          } as unknown as MetricAnswer),
      }),
    } as never,
    datasets: {
      names: () => ["sales"],
      attributes: () => Promise.resolve({}),
    },
    authorizer: {
      authorize: (_p: unknown, _a: unknown, resources: unknown[]) =>
        Promise.resolve(resources.map(() => true)),
    } as never,
    audit: { record: () => Promise.resolve() },
    queries: {
      queryDataset: (_: Principal, input: { aql: string }) => {
        aqls.push(input.aql);
        const probe = /through: max\((\w+)\)/u.exec(input.aql);
        // The calendar runs to the end of the budget, past yesterday.
        return Promise.resolve(
          goalsAnswer(input.aql, LAST_FACT[probe?.[1] ?? ""] ?? null),
        );
      },
    } as never,
    limiter: {
      take: () => Promise.resolve({ allowed: true as const }),
    } as unknown as RateLimiter,
    records: {} as never,
    now: () => new Date("2026-11-30T12:00:00Z"),
  });
  return { goals, aqls };
}

it("reads freshness from the fact's own date, not the calendar", async () => {
  const { goals, aqls } = service();
  await goals(caller, { year: 2026 });
  const probes = aqls.flatMap((aql) => [
    ...aql.matchAll(/through: max\(\w+\)/gu),
  ]);
  // ROOT and LEFT have their own freshness fields; RIGHT falls back to the date.
  expect(probes.map((match) => match[0]).sort()).toEqual(
    [
      "through: max(left_fact)",
      "through: max(root_date)",
      "through: max(root_fact)",
    ].sort(),
  );
});

it("ends the actuals window on the last fact day, not yesterday", async () => {
  const { goals, aqls } = service();
  const answer = await goals(caller, { year: 2026 });
  // The goal period ends on the shared earliest through date; the calendar's
  // last day (2026-12-31) would have been clamped to yesterday, 2026-11-29.
  expect(answer.period.through).toBe("2026-11-10");
  // The first round, with the probe, assumes data to yesterday; the reread
  // asks each batch's so-far windows to the earliest fact day, and no later.
  const reread = aqls.filter((aql) => !aql.includes("through:"));
  expect(reread.length).toBe(3);
  for (const aql of reread) expect(aql).not.toContain("<= @2026-11-29");
  expect(reread.some((aql) => aql.includes("<= @2026-11-10"))).toBe(true);
});
