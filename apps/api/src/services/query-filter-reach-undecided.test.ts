import { describe, expect, it } from "vitest";
import type { ShowDataset, ShowField } from "../semantic/types.js";
import type { RelationshipAnswer } from "./catalog-shapes.js";
import { expectLinearCost } from "../../test/linear-cost.js";
import { filterReaches, metricLeaves, picksDays } from "./query.js";

// filterReaches answers undefined, which settles as warnings_not_checked,
// wherever its reading of a definition could differ from anfra's compile.
// Each case below is decided by exactly one guard: delete it and the reading
// returns a definite answer, or never returns, and the case fails. Nothing
// here compiles; query-filter-reach.test.ts proves the decided constructs on
// the pinned anfra.

const field = (
  name: string,
  role: ShowField["role"],
  definition?: string,
): ShowField => ({
  fqn: name,
  name,
  role,
  type: "number",
  hidden: false,
  ...(definition === undefined ? {} : { definition }),
});

const shown = (metrics: Record<string, string>): ShowDataset => ({
  kind: "dataset",
  fqn: "sales",
  name: "sales",
  models: [
    {
      fqn: "orders",
      name: "orders",
      fields: [
        field("channel", "dimension"),
        field("date_id", "dimension"),
        field("amount", "measure", "sum(orders.raw_amount)"),
      ],
    },
    {
      fqn: "dates",
      name: "dates",
      fields: [field("date_id", "dimension"), field("month", "dimension")],
    },
    {
      fqn: "returns",
      name: "returns",
      fields: [
        field("reason", "dimension"),
        field("cost", "measure", "sum(returns.raw_cost)"),
      ],
    },
    {
      fqn: "rates",
      name: "rates",
      fields: [field("rate", "dimension")],
    },
  ],
  metrics: Object.entries(metrics).map(([name, definition]) =>
    field(name, "metric", definition),
  ),
});

const relationships: RelationshipAnswer[] = [
  {
    from: { model: "orders", field: "date_id" },
    to: { model: "dates", field: "date_id" },
    cardinality: "many_to_one",
    active: true,
    direction: "one_way",
  },
];
const dimensions = new Map<string, boolean | null>();

const decide = (
  definition: string,
  filter: string,
  uncatalogued: string[][] = [],
  extra: Record<string, string> = {},
) =>
  filterReaches(
    shown({ m: definition, ...extra }),
    relationships,
    dimensions,
    "m",
    filter,
    uncatalogued.map(([a = "", b = ""]) => ({
      name: null,
      models: [a, b],
      active: true,
    })),
  );

it("decides a plain measure, so each undecided case below is its guard's", () => {
  expect(decide("orders.amount", "orders.channel")).toBe(true);
  expect(decide("orders.amount", "dates.month")).toBe(true);
  expect(decide("orders.amount", "returns.reason")).toBe(false);
  expect(
    decide("orders.amount | of_all(orders.channel)", "orders.channel"),
  ).toBe(false);
});

describe("leaves undecided", () => {
  it.each([
    ["keep_grains in pipe form", "orders.amount | keep_grains(orders.channel)"],
    [
      "keep_grains in function form",
      "keep_grains(orders.amount, orders.channel)",
    ],
    [
      "dimensionalize in pipe form",
      "orders.amount | dimensionalize(orders.channel)",
    ],
    [
      "dimensionalize in function form",
      "dimensionalize(orders.amount, orders.channel)",
    ],
    [
      "with_relationships naming an undeclared relationship",
      "with_relationships(orders.amount, orders.channel > returns.reason)",
    ],
    ["an empty pipe, as in ||", "orders.amount || returns.cost"],
    [
      "a pipe with text after its call",
      "orders.amount | where(orders.channel == 'web') returns.cost",
    ],
    [
      "a pipe whose name is not followed by (",
      "orders.amount | foo returns.cost()",
    ],
    ["of_all of an expression", "orders.amount | of_all(orders.channel + 1)"],
    ["of_all of a bare model", "orders.amount | of_all(orders)"],
    ["exclude_grains of a bare model", "exclude_grains(orders.amount, orders)"],
  ])("%s", (_, definition) => {
    expect(
      metricLeaves(shown({ m: definition }), "m", relationships),
    ).toBeUndefined();
    expect(decide(definition, "orders.channel")).toBeUndefined();
  });

  it("a circular reference", () => {
    expect(
      metricLeaves(shown({ a: "b", b: "a" }), "a", relationships),
    ).toBeUndefined();
    expect(
      decide("a", "orders.channel", [], { a: "b", b: "a" }),
    ).toBeUndefined();
  });

  it("a filter field that is a measure", () => {
    expect(decide("orders.amount", "orders.amount")).toBeUndefined();
  });

  it("a field whose reach meets a join the catalog leaves out", () => {
    // A many_to_many join of orders and rates: anfra joins it, the catalog
    // records only its models, so no definite false.
    expect(decide("orders.amount", "rates.rate")).toBe(false);
    expect(
      decide("orders.amount", "rates.rate", [["orders", "rates"]]),
    ).toBeUndefined();
    // The join touches dates, which a filter on dates.month reaches.
    expect(
      decide("orders.amount", "dates.month", [["dates", "rates"]]),
    ).toBeUndefined();
    // A join among models the field never reaches leaves the answer decided.
    expect(decide("orders.amount", "dates.month", [["returns", "rates"]])).toBe(
      true,
    );
  });
});

describe("a ratio of ratios", () => {
  // Each level uses the one below twice, once under another context: read
  // without remembering, the walk doubles at every level.
  const ratios = (depth: number) => {
    const metrics: Record<string, string> = {
      r0: "orders.amount / returns.cost",
    };
    for (let level = 1; level <= depth; level++)
      metrics[`r${String(level)}`] =
        `(r${String(level - 1)}) / (r${String(level - 1)} | of_all(orders.channel))`;
    return shown(metrics);
  };

  it("reads each definition once per context, so cost grows with depth", () => {
    const leavesAt = (depth: number) =>
      metricLeaves(ratios(depth), `r${String(depth)}`, relationships);
    expect(leavesAt(20)?.length).toBe(4);
    expectLinearCost(
      () => leavesAt(6),
      () => leavesAt(12),
      2,
    );
  });

  it("decides as the unmemoized walk does", () => {
    const decideAt = (filter: string) =>
      filterReaches(ratios(3), relationships, dimensions, "r3", filter);
    // The plain context reaches orders.channel; of_all drops it for the other.
    expect(decideAt("orders.channel")).toBe(true);
    expect(decideAt("dates.month")).toBe(true);
    expect(decideAt("rates.rate")).toBe(false);
  });
});

describe("a filter that reaches a metric by picking days", () => {
  const model = (name: string, fields: ShowField[]) => ({
    fqn: name,
    name,
    fields,
  });
  const day = { ...field("day", "dimension"), type: "date" };
  const definition: ShowDataset = {
    kind: "dataset",
    fqn: "sales",
    name: "sales",
    models: [
      model("dates", [day, field("weekday", "dimension")]),
      model("plans", [field("tier", "dimension")]),
      model("members", [field("plan_id", "dimension"), day]),
      model("leads", [day, field("raw", "measure", "count(leads.lead_id)")]),
      model("cohorts", [
        { ...field("month", "dimension"), type: "date" },
        field("size", "measure", "sum(cohorts.raw_size)"),
      ]),
    ],
    metrics: [
      field("leads_count", "metric", "leads.raw"),
      field("members_count", "metric", "count(members.member_id)"),
      field("both", "metric", "leads.raw + count(members.member_id)"),
      field("cohort_size", "metric", "cohorts.size"),
    ],
  };
  const join = (
    from: string,
    to: string,
    direction: RelationshipAnswer["direction"] = "two_way",
  ): RelationshipAnswer => {
    const end = (word: string) => {
      const [name = "", key = ""] = word.split(".");
      return { model: name, field: key };
    };
    return {
      from: end(from),
      to: end(to),
      cardinality: "many_to_one",
      active: true,
      direction,
    };
  };
  const joins = [
    join("members.plan_id", "plans.plan_id", "one_way"),
    join("members.day", "dates.day"),
    join("leads.day", "dates.day"),
    join("dates.month", "cohorts.month"),
  ];
  const decide = (metric: string, by: string) =>
    picksDays(definition, joins, new Map(), metric, by);

  it.each([
    // A lead has no plan: every lead on a day anyone held the plan.
    ["leads_count", "plans.tier", true],
    ["members_count", "plans.tier", false],
    // One part follows the filter, as a share's does.
    ["both", "plans.tier", false],
    // The calendar's own fields are there to pick days.
    ["leads_count", "dates.weekday", false],
    ["leads_count", "dates.day", false],
    ["cohort_size", "dates.day", false],
  ])("answers for %s by %s: %s", (metric, by, picks) => {
    expect(filterReaches(definition, joins, new Map(), metric, by)).toBe(true);
    expect(decide(metric, by)).toBe(picks);
  });

  it("is no calendar where the key they share is not a date", () => {
    const shared = {
      ...definition,
      models: definition.models?.map((each) =>
        each.name === "dates"
          ? { ...each, fields: [field("day", "dimension")] }
          : each,
      ),
    };
    expect(
      picksDays(shared, joins, new Map(), "leads_count", "plans.tier"),
    ).toBe(false);
  });
});
