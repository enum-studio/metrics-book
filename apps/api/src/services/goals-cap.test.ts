import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { GoalPlan, PlanNode } from "./goals-shapes.js";
import type { MetricAnswer } from "./catalog-shapes.js";
import { MAX_GOAL_LOOKUPS } from "./goals-data.js";
import { createGoalsService } from "./goals.js";
import { measuresApart, openPrepaidRead, payPrepaidBatch } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import type { ServiceCode } from "./codes.js";
import { ServiceError } from "./service-error.js";
import type { MeasureGroups } from "./shared-lists.js";
import { goalsAnswer } from "../../test/goals-answers.js";

const ROOT = "sales.total_net";
const LEFT = "sales.left_total";
const RIGHT = "sales.right_total";
const DATES: Record<string, string> = {
  [ROOT]: "root_date",
  [LEFT]: "left_date",
  [RIGHT]: "right_date",
};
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
const later = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A limiter whose every token arrives a macrotask late, so a payment is always still pending when a sibling starts. */
function slowLimiter() {
  const taken = { count: 0 };
  const limiter = {
    async take() {
      taken.count += 1;
      await later();
      return { allowed: true as const };
    },
  } as unknown as RateLimiter;
  return { limiter, taken };
}

function service(
  maxQueries: number,
  limiter: RateLimiter,
  more: {
    date?: string;
    measureGroups?: MeasureGroups;
    /** A goal whose queries are refused, with the code. */
    refused?: { metric: string; code: ServiceCode };
    /** Refuses a query of both these goals and names one query for each. */
    apart?: readonly [string, string];
  } = {},
) {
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
              date: more.date ?? DATES[name],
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
      ...(more.measureGroups && { measureGroups: more.measureGroups }),
      queryDataset: (_: Principal, input: { aql: string }) => {
        aqls.push(input.aql);
        if (more.refused && input.aql.includes(more.refused.metric))
          return Promise.reject(
            new ServiceError(400, more.refused.code, "refused"),
          );
        if (more.apart?.every((metric) => input.aql.includes(metric))) {
          const [, measures = ""] =
            /measures \{ (.*?) \}/u.exec(input.aql) ?? [];
          const later = more.apart[1];
          const written = measures.split(/, (?=\w+: )/u);
          return Promise.reject(
            measuresApart(
              [
                written.filter((each) => !each.includes(later)),
                written.filter((each) => each.includes(later)),
              ],
              {},
              input.aql,
            ),
          );
        }
        const answer = goalsAnswer(input.aql, "2026-11-20");
        return Promise.resolve({
          ...answer,
          columns: answer.result.fields.map((name) => ({
            name,
            isMeasure: name !== "member",
          })),
          warnings: [],
        });
      },
    } as never,
    limiter,
    records: {} as never,
    now: () => new Date("2026-11-30T12:00:00Z"),
    maxQueries,
  });
  return { goals, aqls };
}

it("runs no more than maxQueries queries when sibling goals query at once", async () => {
  // Learn how many queries run before the siblings start: the first window query of a child names its date.
  const probe = service(1000, slowLimiter().limiter);
  await probe.goals(caller, { year: 2026 });
  const firstChild = probe.aqls.findIndex((aql) =>
    aql.includes("left_date >="),
  );
  expect(firstChild).toBeGreaterThan(0);
  // Both siblings reach the cap check together with exactly one slot left.
  const cap = firstChild + 1;
  const { goals, aqls } = service(cap, slowLimiter().limiter);
  await expect(goals(caller, { year: 2026 })).rejects.toMatchObject({
    status: 400,
    code: "goals.too_many_queries",
    rule: `A goals read runs at most ${String(cap)} queries.`,
  });
  // The sibling that won the last slot may still be paying; let it finish, then count.
  await later();
  await later();
  expect(aqls.length).toBeLessThanOrEqual(cap);
});

it("reads goals apart that one query would answer wrong, with the same answer", async () => {
  const { limiter } = slowLimiter();
  const together = service(1000, limiter, { date: "day" });
  const whole = await together.goals(caller, { year: 2026 });
  const both = (aql: string) =>
    aql.includes("left_total") && aql.includes("right_total");
  expect(together.aqls.some(both)).toBe(true);
  const fields = new Set<string>();
  const apart = service(1000, limiter, {
    date: "day",
    measureGroups: () =>
      Promise.resolve((measures, narrowed) => {
        for (const field of narrowed) fields.add(field);
        return [
          measures.filter((each) => each !== "right_total"),
          measures.filter((each) => each === "right_total"),
        ].filter((group) => group.length > 0);
      }),
  });
  expect(await apart.goals(caller, { year: 2026 })).toStrictEqual(whole);
  expect(apart.aqls.some(both)).toBe(false);
  expect(apart.aqls.some((aql) => aql.includes("right_total"))).toBe(true);
  expect([...fields]).toStrictEqual(["day"]);
});

it("asks for goals apart when the query service refuses them together, inside its bound", async () => {
  const { limiter } = slowLimiter();
  const together = service(1000, limiter, { date: "day" });
  const whole = await together.goals(caller, { year: 2026 });
  const options = {
    date: "day",
    apart: ["left_total", "right_total"],
  } as const;
  const split = service(1000, limiter, options);
  expect(await split.goals(caller, { year: 2026 })).toStrictEqual(whole);
  // Each refused query and the two that take its place count toward the cap.
  await expect(
    service(split.aqls.length - 1, limiter, options).goals(caller, {
      year: 2026,
    }),
  ).rejects.toMatchObject({ code: "goals.too_many_queries" });
});

it.each(["total_net", "right_total"])(
  "shows the other goals where no query answers %s right",
  async (metric) => {
    const { limiter } = slowLimiter();
    const whole = await service(1000, limiter, { date: "day" }).goals(caller, {
      year: 2026,
    });
    // Nobody could sort the goals beforehand, so the merged query is refused.
    const { goals, aqls } = service(1000, limiter, {
      date: "day",
      refused: {
        metric,
        code: "measure_counts_two_ways",
      },
    });
    const answer = await goals(caller, { year: 2026 });
    const flat = (tree: typeof answer.tree): typeof answer.tree =>
      tree.flatMap((each) => [each, ...flat(each.children)]);
    const before = flat(whole.tree);
    for (const [at, goal] of flat(answer.tree).entries())
      if (goal.metric.name === metric)
        expect(goal).toMatchObject({
          so_far: null,
          unavailable: true,
          unavailable_code: "measure_counts_two_ways",
        });
      else {
        expect(goal.unavailable).toBe(false);
        expect(goal.so_far).toBe(before[at]?.so_far);
        expect(goal.so_far).not.toBeNull();
      }
    expect(answer.period).toStrictEqual(whole.period);
    expect(aqls.length).toBeLessThan(10);
  },
);

it("takes one token for the first queries of a batch, however many start together", async () => {
  const { limiter, taken } = slowLimiter();
  const receipt = await openPrepaidRead(limiter, caller);
  expect(taken.count).toBe(1);
  // The opening token covers the first batch, concurrent first queries included.
  await Promise.all(
    Array.from({ length: 4 }, () => payPrepaidBatch(receipt, caller, "a")),
  );
  expect(taken.count).toBe(1);
  // Each further batch draws exactly one more, however many queries start together.
  await Promise.all(
    Array.from({ length: 5 }, () => payPrepaidBatch(receipt, caller, "b")),
  );
  expect(taken.count).toBe(2);
  await payPrepaidBatch(receipt, caller, "b");
  expect(taken.count).toBe(2);
});

it("looks up a plan's goal metrics a few at a time, each once", async () => {
  // Twelve goals and two plan roots: more catalog lookups than the bound.
  const children = Array.from({ length: 12 }, (_, i) =>
    node(`sales.goal_${String(i)}`),
  );
  const many: GoalPlan = { ...plan, tree: node(ROOT, children) };
  const marketing: GoalPlan = {
    ...plan,
    team: "marketing",
    root: "sales.goal_0",
    tree: node("sales.goal_0"),
  };
  const seen = { open: 0, peak: 0, asked: [] as string[] };
  const goals = createGoalsService({
    pages: { goals: [many, marketing], record_types: [] } as never,
    catalog: {
      forPrincipal: () => ({
        getMetric: async (_: Principal, { name }: { name: string }) => {
          seen.asked.push(name);
          seen.open += 1;
          seen.peak = Math.max(seen.peak, seen.open);
          await later();
          seen.open -= 1;
          return {
            name: name.split(".")[1],
            label: name,
            format: null,
            tags: [],
            dataset: "sales",
            values: { date: "day", matures_after_days: 0, breakdowns: {} },
          } as unknown as MetricAnswer;
        },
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
      queryDataset: (_: Principal, input: { aql: string }) =>
        Promise.resolve(goalsAnswer(input.aql, "2026-11-20")),
    } as never,
    limiter: slowLimiter().limiter,
    records: {} as never,
    now: () => new Date("2026-11-30T12:00:00Z"),
  });
  const answer = await goals(caller, { year: 2026 });
  expect(answer.tree[0]?.children).toHaveLength(12);
  expect(seen.peak).toBe(MAX_GOAL_LOOKUPS);
  expect(seen.asked.toSorted()).toEqual(
    [ROOT, ...children.map(({ metric }) => metric)].toSorted(),
  );
});

it("lets no concurrent query of an unpaid batch run, and charges it again after a refusal", async () => {
  let allow = true;
  let takes = 0;
  const limiter = {
    take: async () => {
      takes += 1;
      await later();
      return allow
        ? { allowed: true as const }
        : { allowed: false as const, retryAfter: 3 };
    },
  } as unknown as RateLimiter;
  const receipt = await openPrepaidRead(limiter, caller);
  await payPrepaidBatch(receipt, caller, "a");
  allow = false;
  const outcomes = await Promise.allSettled([
    payPrepaidBatch(receipt, caller, "b"),
    payPrepaidBatch(receipt, caller, "b"),
  ]);
  expect(outcomes.map((outcome) => outcome.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(takes).toBe(2);
  allow = true;
  await payPrepaidBatch(receipt, caller, "b");
  expect(takes).toBe(3);
});

it("refuses a direction without a sort with the usual five fields, before any query", async () => {
  const { goals, aqls } = service(1000, slowLimiter().limiter);
  await expect(
    goals(caller, { year: 2026, direction: "desc" }),
  ).rejects.toMatchObject({
    status: 400,
    code: "goals.direction_without_sort",
    field: "direction",
    value: "desc",
    rule: "Send direction only with sort.",
    suggestion: expect.stringContaining("Add sort") as string,
  });
  expect(aqls).toHaveLength(0);
});

it("orders the sibling goals by the sort asked for and says which it applied", async () => {
  const { goals } = service(1000, slowLimiter().limiter);
  const answer = await goals(caller, {
    year: 2026,
    sort: "name",
    direction: "desc",
  });
  expect(answer.sort).toMatchObject({ by: "name", direction: "desc" });
  expect(answer.tree[0]?.children.map((child) => child.metric.key)).toEqual([
    RIGHT,
    LEFT,
  ]);
});
