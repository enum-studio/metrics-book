import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { GoalPlan, PlanNode } from "./goals-shapes.js";
import type { MetricAnswer } from "./catalog-shapes.js";
import { createGoalsService } from "./goals.js";
import type { RateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";
import { goalsAnswer } from "../../test/goals-answers.js";

const ROOT = "sales.total_net";
const CONFLICTED = "sales.left_total";
const SIBLING = "sales.right_total";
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
  tree: node(ROOT, [node(CONFLICTED), node(SIBLING)]),
  guardrails: [],
  status: {
    at_risk: "0.98",
    off_track: "0.93",
    band: { on_track: "0.03", at_risk: "0.08" },
  },
};

// Every query the service asks for, newest read last.
const asked: string[] = [];

function service() {
  asked.length = 0;
  return createGoalsService({
    pages: {
      goals: [plan],
      record_types: [
        {
          name: "budget",
          split_by: {
            [CONFLICTED]: ["country"],
            [SIBLING]: ["country"],
          },
        },
      ],
    } as never,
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
              date: "order_date",
              matures_after_days: 0,
              breakdowns: { country: "sales.country" },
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
      // One column per asked measure, and a member when the read is split.
      queryDataset: (_: Principal, input: { aql: string }) => {
        asked.push(input.aql);
        return Promise.resolve(goalsAnswer(input.aql, "2026-11-20"));
      },
    } as never,
    limiter: {
      take: () => Promise.resolve({ allowed: true as const }),
    } as unknown as RateLimiter,
    records: {
      listByAttachment: (
        _: Principal,
        _type: string,
        attachment: { metric: string },
      ) => {
        if (attachment.metric === "left_total")
          return Promise.reject(
            new ServiceError(
              409,
              "records.split_binding_conflict",
              "A split key binds to more than one field.",
              undefined,
              {
                field: "country",
                value: "sales.country, sales.region",
                rule: "A split key binds to one field.",
                suggestion: "Bind the key to one field.",
              },
            ),
          );
        return Promise.resolve({ records: [] });
      },
    },
    now: () => new Date("2026-11-30T12:00:00Z"),
  });
}

it("marks only the goal whose budget read hit a binding conflict unavailable, with the code", async () => {
  const answer = await service()(caller, { year: 2026 });
  const children = answer.tree[0]?.children ?? [];
  const conflicted = children.find((child) => child.metric.key === CONFLICTED);
  const sibling = children.find((child) => child.metric.key === SIBLING);
  expect(conflicted).toMatchObject({
    unavailable: true,
    unavailable_code: "records.split_binding_conflict",
    so_far: null,
    target_to_date: null,
    full_target: null,
    pace: null,
    gap: null,
    landing: null,
    last_year: null,
    status: null,
  });
  expect(sibling?.unavailable).toBe(false);
  expect(sibling).not.toHaveProperty("unavailable_code");
  expect(sibling?.so_far).toBe("100");
  expect(answer.tree[0]?.unavailable).toBe(false);
  expect(answer.tree[0]?.so_far).toBe("100");
});

it("marks a requested split of the conflicted goal unavailable with the code", async () => {
  const answer = await service()(caller, {
    year: 2026,
    split: [`${CONFLICTED}:country`, `${SIBLING}:country`],
  });
  const [first, second] = answer.splits;
  expect(first).toMatchObject({
    unavailable: true,
    unavailable_code: "records.split_binding_conflict",
    rows: [],
  });
  expect(second?.unavailable).toBe(false);
  expect(second).not.toHaveProperty("unavailable_code");
  // The conflicted goal's split reads nothing; its sibling's split does.
  const splitReads = asked.filter((aql) => aql.includes("member:"));
  expect(splitReads).toHaveLength(1);
  expect(splitReads[0]).toContain("right_total");
  expect(splitReads[0]).not.toContain("left_total");
});
