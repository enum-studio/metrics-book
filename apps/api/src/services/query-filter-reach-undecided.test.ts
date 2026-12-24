import { describe, expect, it } from "vitest";
import type { ShowDataset, ShowField } from "../semantic/types.js";
import type {
  RelationshipAnswer,
  UncataloguedJoinState,
} from "./catalog-shapes.js";
import type { JoinState } from "./dataset-joins.js";
import { expectLinearCost } from "../../test/linear-cost.js";
import {
  filterCheck,
  filterReaches,
  metricLeaves,
  picksDays,
} from "./query.js";
import { WorkBudget } from "./shared-lists.js";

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

it("carries a filter both ways across a one-to-one join, however written", () => {
  for (const [cardinality, reaches] of [
    ["one_to_one", true],
    ["many_to_one", false],
  ] as const)
    expect(
      filterReaches(
        shown({ m: "count(dates.month)" }),
        relationships.map((each) => ({ ...each, cardinality })),
        dimensions,
        "m",
        "orders.channel",
      ),
    ).toBe(reaches);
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

describe("a metric that switches its joins", () => {
  const RETURNED = "orders.date_id > dates.date_id";
  const joins = [
    { ...relationships[0], name: "order_day" },
    {
      from: { model: "returns", field: "order_id" },
      to: { model: "orders", field: "order_id" },
      cardinality: "many_to_one",
      active: false,
      direction: "one_way",
    },
  ] as JoinState[];
  const inForce = {
    name: "in_force",
    models: ["rates", "dates"],
    active: true,
  };
  const states = [inForce] as UncataloguedJoinState[];
  const says = (definition: string, filter: string, open = states) =>
    filterReaches(
      shown({ m: definition }),
      joins,
      dimensions,
      "m",
      filter,
      open,
    );
  const off = `with_relationships(relationship(${RETURNED}, false))`;

  it.each([
    ["off by its fields", off, false],
    [
      "off by its name",
      "with_relationships(relationship('order_day', false))",
      false,
    ],
    [
      "on, without a direction",
      `with_relationships(relationship(${RETURNED}, true))`,
      true,
    ],
    [
      "off inside, on outside: the inner one wins",
      `${off} | with_relationships(relationship(${RETURNED}, true))`,
      false,
    ],
  ])("reads a join switched %s", (_, pipes, reaches) => {
    expect(says(`orders.amount | ${pipes}`, "dates.month", [])).toBe(reaches);
  });

  it("reads conditions on one model, and two of them side by side", () => {
    for (const where of [
      "where(orders.channel == 'a')",
      "where(orders.channel == 'a' and orders.date_id > 1)",
      "where(orders.channel == 'a', returns.reason == 'b')",
      "where(orders.channel == 'a') | where(returns.reason == 'b')",
    ])
      expect(says(`returns.cost | ${where}`, "orders.channel", [])).toBe(false);
  });

  it("does not guess the direction of a join switched off, then on", () => {
    const again = (first: string) =>
      says(
        `orders.amount | with_relationships(${RETURNED}) | with_relationships(relationship(${RETURNED}, ${first}))`,
        "dates.month",
        [],
      );
    expect(again("false, 'two_way'")).toBeUndefined();
    expect(again("false")).toBe(true);
    expect(again("true, 'two_way'")).toBe(true);
  });

  it("applies a pipe to the arguments of the pipes before it", () => {
    const list = `dates | group(dates.month) | select(a: orders.amount) | sum(a) | ${off}`;
    expect(
      metricLeaves(shown({ m: list }), "m", joins, states)?.every((leaf) =>
        leaf.relationships.every(({ active }) => !active),
      ),
    ).toBe(true);
  });

  it.each([
    [
      "the same join twice",
      `orders.amount | with_relationships(relationship(${RETURNED}, true), relationship('order_day', false))`,
    ],
    [
      "the join written the other way round",
      "orders.amount | with_relationships(dates.date_id < orders.date_id)",
    ],
    [
      "a name no join has",
      "orders.amount | with_relationships(relationship('nowhere', false))",
    ],
    [
      "a flag that is no true or false",
      `orders.amount | with_relationships(relationship(${RETURNED}, maybe))`,
    ],
    [
      "a direction it does not know",
      `orders.amount | with_relationships(relationship(${RETURNED}, true, 'both'))`,
    ],
  ])("leaves %s undecided", (_, definition) => {
    expect(says(definition, "orders.channel")).toBeUndefined();
  });

  it("decides past a range join only where it is off, or leads nowhere", () => {
    // rates reach orders only through the range join to dates.
    expect(says("orders.amount", "rates.rate")).toBeUndefined();
    expect(
      says(
        "orders.amount | with_relationships(relationship('in_force', false))",
        "rates.rate",
      ),
    ).toBe(false);
    // Even open both ways it leads no returns filter to an order.
    expect(says("orders.amount", "returns.reason")).toBe(false);
    // Off in the dataset and on for the metric is as open as on.
    expect(
      says("orders.amount | with_relationships('in_force')", "rates.rate", [
        { ...inForce, active: false } as UncataloguedJoinState,
      ]),
    ).toBeUndefined();
  });

  it.each<[string, string, string]>([
    // The rows of a bare model decide what is listed, so a filter on them counts.
    [
      "a model whose rows are grouped",
      "orders | group(dates.month) | select(c: returns.cost) | sum(c)",
      "orders.channel",
    ],
    ["a model in a count", "returns.cost + count(orders)", "orders.channel"],
    [
      "a model in a condition",
      "returns.cost | where(returns.cost > count(orders))",
      "orders.channel",
    ],
    // A switch handed to another function, or with nothing to switch.
    [
      "a switch by name handed to a function",
      "eval(orders.amount, with_relationships('order_day', 'in_force'))",
      "returns.reason",
    ],
    [
      "a switch with a flag handed to a function",
      `orders.amount | eval(with_relationships(relationship(${RETURNED}, false), 'in_force'))`,
      "returns.reason",
    ],
    [
      "a switch by its fields handed to a function",
      `eval(orders.amount, with_relationships(${RETURNED}, 'in_force'))`,
      "returns.reason",
    ],
    ...[
      '"order_day"',
      "('order_day')",
      `(${RETURNED})`,
      `(relationship(${RETURNED}, true))`,
      '"order_day" | relationship(true)',
    ].map(
      (join) =>
        [
          `a switch written ${join} and handed to a function`,
          `eval(orders.amount, with_relationships(${join}, 'in_force'))`,
          "returns.reason",
        ] as [string, string, string],
    ),
    [
      "an exclusion handed to a function",
      "eval(returns.cost, of_all(dates.month))",
      "dates.month",
    ],
    // A pipe after a comparison applies to its right side alone.
    [
      "a switch after a comparison",
      `case(when: orders.amount > returns.cost | ${off}, then: 1, else: 0)`,
      "dates.month",
    ],
    [
      "an exclusion after a comparison",
      "case(when: orders.amount > returns.cost | of_all(dates.month), then: 1, else: 0)",
      "dates.month",
    ],
    ...[
      [
        "an and in brackets",
        `(orders.amount > 1) and (returns.cost > 1) | ${off}`,
      ],
      [
        "an or in brackets",
        `(orders.amount > 1) or (returns.cost > 1) | ${off}`,
      ],
      ["an is in brackets", `orders.amount is (returns.cost) | ${off}`],
      ["an in with brackets", `orders.amount in (returns.cost) | ${off}`],
      ["a name inside a sum", `orders.amount + x: returns.cost | ${off}`],
      [
        "an exclusion after a bracketed and",
        "(orders.amount > 1) and (returns.cost > 1) | of_all(dates.month)",
      ],
    ].map(
      ([name, when]) =>
        [
          `a switch after ${name ?? ""}`,
          `case(when: ${when ?? ""}, then: 1, else: 0)`,
          "dates.month",
        ] as [string, string, string],
    ),
    // anfra may end a text elsewhere than this reading does.
    [
      "a text with a backslash before its end",
      "count_if(orders.channel == 'a\\') + returns.cost",
      "returns.reason",
    ],
    [
      "a comment ended by a carriage return",
      "orders.amount // note\r + returns.cost",
      "returns.reason",
    ],
    [
      "a join with a call handed to a function",
      "eval(returns.cost, with_relationships(day(rates.rate) > dates.date_id, 'order_day'))",
      "orders.channel",
    ],
    [
      "a condition and a switch handed to a function",
      "eval(returns.cost, where(rates.rate > 1) | with_relationships('order_day'))",
      "orders.channel",
    ],
    [
      "a statement before the metric",
      "metric z = returns.cost; z + orders.amount",
      "rates.rate",
    ],
    // One condition over two models: anfra lists the matching rows first, and
    // a filter on either, or on a model that connects them, changes that list.
    [
      "a condition over two models",
      "returns.cost | where(returns.reason == 'a' and orders.channel == 'b')",
      "orders.channel",
    ],
    [
      "a condition over two models in brackets",
      "returns.cost | where((returns.reason == 'a') or (orders.channel == 'b'))",
      "orders.channel",
    ],
    [
      "a filter between the two models of a condition",
      "returns.cost | where(rates.rate > 1 and dates.month == 'a')",
      "orders.channel",
    ],
    [
      "a condition over two models after a list",
      "returns.cost | where(returns.reason in ['a', 'b'] and orders.channel == 'c')",
      "orders.channel",
    ],
    [
      "a condition over two models around a switch",
      "(returns.cost | with_relationships('order_day')) | where(rates.rate > 1 and dates.month == 'a')",
      "orders.channel",
    ],
    [
      "conditions on two models, one with an aggregate",
      "returns.cost | where(rates.rate > min(rates.rate), dates.month == 'a')",
      "orders.channel",
    ],
    [
      "rows grouped by fields of two models",
      "unique(rates.rate, dates.month) | select(a: returns.cost) | sum(a)",
      "orders.channel",
    ],
    [
      "a model grouped by fields of two models",
      "returns | group(rates.rate, dates.month) | select(a: returns.cost) | sum(a)",
      "orders.channel",
    ],
    ...[
      "month_num(dates.date_id) == 12",
      "never_heard_of(dates.month) == 'a'",
    ].map((compared): [string, string, string] => [
      `a condition over two models with ${compared}`,
      `returns.cost | where(${compared} and rates.rate > 1)`,
      "orders.channel",
    ]),
    [
      "a window over fields of two models",
      "window_sum(returns.cost, order: dates.month, partition: rates.rate)",
      "orders.channel",
    ],
    [
      "a rank beside a field of another model",
      "dates | where(rank(order: dates.month) == 1 and rates.rate > 1) | count(dates.date_id)",
      "orders.channel",
    ],
    [
      "a list inside a list",
      "unique(rates.rate) | select(a: count(unique(dates.month))) | avg(a)",
      "orders.channel",
    ],
    [
      "a last month inside a list",
      "unique(rates.rate) | select(a: returns.cost | where(dates.month == max(dates.month))) | sum(a)",
      "orders.channel",
    ],
    [
      "a sum over fields of two models",
      "sum(rates.rate * returns.reason)",
      "orders.channel",
    ],
    [
      "a field compared with another model's aggregate",
      "returns.cost | where(orders.channel == min(rates.rate))",
      "orders.channel",
    ],
    [
      "a date in brackets that holds a comment sign",
      "count_if(orders.date_id == @(today // )) + returns.cost",
      "returns.reason",
    ],
    [
      "a date in brackets that opens a comment",
      "count_if(orders.date_id == @(today /* )) + returns.cost",
      "returns.reason",
    ],
    [
      "a comment ended by a line separator",
      "orders.amount // note\u2028 + returns.cost",
      "returns.reason",
    ],
    [
      "code in a text",
      "count_if(orders.channel == '${returns.cost}')",
      "returns.reason",
    ],
    ...["by", "exclude", "keep", "previous", "time_spine"].map(
      (name): [string, string, string] => [
        `the function ${name}`,
        `orders.amount | ${name}(dates.month)`,
        "returns.reason",
      ],
    ),
    [
      "a function written with an exclamation mark",
      "running_total!(orders.amount, dates.month)",
      "orders.channel",
    ],
    [
      "a field with a leading ::",
      "orders.amount | of_all(::orders.channel)",
      "orders.channel",
    ],
    [
      "an explore block",
      "explore { measures { c: returns.cost } } | sum(c)",
      "orders.channel",
    ],
    [
      "a switch after an and",
      `case(when: orders.amount > 1 and returns.cost | ${off}, then: 1, else: 0)`,
      "dates.month",
    ],
    [
      "a switch without a metric",
      "orders.amount + with_relationships('order_day')",
      "returns.reason",
    ],
    [
      "a field of a model the dataset lacks",
      "orders.amount + count(elsewhere.id)",
      "returns.reason",
    ],
    ["a metric that reads no model", "1", "orders.channel"],
    // Whether the pipe after it governs a condition is not modelled.
    [
      "a condition under joins switched later",
      `returns.cost | where(returns.reason == max(orders.date_id)) | ${off}`,
      "dates.month",
    ],
    [
      "a condition under a later of_all",
      "returns.cost | where(returns.reason == max(orders.date_id)) | of_all(orders.channel)",
      "orders.channel",
    ],
    [
      "a field with a space at its dot",
      "count(orders . date_id) + returns.cost",
      "orders.channel",
    ],
    [
      "a one-to-one sign for a many-to-one join",
      "orders.amount | with_relationships(relationship(orders.date_id - dates.date_id, false))",
      "dates.month",
    ],
  ])("claims no missed filter for %s", (_, definition, filter) => {
    expect(says(definition, filter, [])).toBeUndefined();
  });

  it("does not trust an exclusion beside an open range join", () => {
    const without = "count(rates.rate) | of_all(dates.month)";
    expect(says(without, "dates.month", [])).toBe(false);
    expect(says(without, "dates.month")).toBeUndefined();
  });

  it("tells metrics that may share a filter's days", () => {
    const metrics = {
      plain: "orders.amount",
      other: "returns.cost",
      switched: `orders.amount | ${off}`,
      both: `orders.amount | with_relationships(relationship(${RETURNED}, true, 'two_way'))`,
      without: "orders.amount | of_all(dates.month)",
      // Each reads one part under the dataset's joins and one under others.
      ratio: `orders.amount / (returns.cost | ${off})`,
      mirrored: `returns.cost / (orders.amount | ${off})`,
      unread: "orders.amount | keep_grains(orders.channel)",
    };
    const share = (names: (keyof typeof metrics)[], open = states) =>
      filterCheck(shown(metrics), joins, new Map(), open).mayShareDays(names);
    expect(share(["plain", "other"])).toBe(false);
    expect(share(["switched"])).toBe(false);
    expect(share(["ratio", "mirrored"])).toBe(true);
    for (const each of ["switched", "both", "without", "unread"] as const) {
      expect(share(["plain", each]), each).toBe(true);
      // Without a range join anfra keeps them apart.
      expect(share(["plain", each], []), each).toBe(false);
    }
  });

  it("claims nothing for rows read only to pick a condition's value", () => {
    const last = "returns.cost | where(returns.reason == max(dates.month))";
    expect(says(last, "dates.date_id", [])).toBeUndefined();
    expect(says(last, "returns.reason", [])).toBe(true);
    expect(says(last, "rates.rate", [])).toBe(false);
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

describe("a list that a condition outside it narrows", () => {
  // Orders and returns share days and rates. A condition on the rates comes to
  // the days back through the returns, and anfra then lists the days from the
  // orders, so a filter on those counts.
  const join = (
    from: string,
    to: string,
    direction: "one_way" | "two_way",
  ): RelationshipAnswer => ({
    from: { model: from, field: "date_id" },
    to: { model: to, field: "date_id" },
    cardinality: "many_to_one",
    active: true,
    direction,
  });
  const reaches = (
    definition: string,
    direction: "one_way" | "two_way",
    open: UncataloguedJoinState[] = [],
    asked: Parameters<typeof filterCheck>[4] = {},
  ) =>
    filterCheck(
      shown({
        m: definition,
        daily: "unique(dates.month) | select(a: returns.cost) | avg(a)",
      }),
      [
        join("orders", "dates", "one_way"),
        join("orders", "rates", "one_way"),
        join("returns", "rates", "one_way"),
        join("returns", "dates", direction),
      ],
      dimensions,
      open,
      asked,
    ).reaches("m", "orders.channel");

  it.each([
    "daily | where(rates.rate > 1)",
    "(daily) | where(rates.rate > 1)",
    "where(daily, rates.rate > 1)",
    "unique(dates.month) | select(a: returns.cost) | avg(a) | where(rates.rate > 1)",
  ])("is undecided across a join that leads back: %s", (definition) => {
    expect(reaches(definition, "two_way")).toBeUndefined();
    expect(reaches(definition, "one_way")).toBe(false);
  });

  it("is undecided across a join the catalog leaves out", () => {
    const open: UncataloguedJoinState[] = [
      { name: "open_on", models: ["rates", "dates"], active: true },
    ];
    const definition = "daily | where(rates.rate > 1)";
    expect(reaches(definition, "one_way", open)).toBeUndefined();
  });

  it("is undecided beside another filter outside it, whichever way joins lead", () => {
    // Compiled on anfra 0.28.0: the second filter makes the first one count.
    const both = (second: string) => ({ filters: ["orders.channel", second] });
    for (const direction of ["one_way", "two_way"] as const) {
      const beside = (metric: string, second: string) =>
        reaches(metric, direction, [], both(second));
      expect(beside("daily", "rates.rate")).toBeUndefined();
      expect(beside("daily", "dates.month")).toBe(false);
      expect(beside("daily", "orders.channel")).toBe(false);
      expect(beside("returns.cost", "rates.rate")).toBe(false);
    }
  });

  it("is undecided beside a breakdown outside it, or one nobody can name", () => {
    // anfra lists the pairs of a month and a rate from the orders.
    const by = (...breakdowns: string[]) => ({
      filters: ["orders.channel"],
      breakdowns,
    });
    for (const direction of ["one_way", "two_way"] as const) {
      expect(reaches("daily", direction, [], by("rates.rate"))).toBeUndefined();
      expect(reaches("daily", direction, [], by("dates.month"))).toBe(false);
      expect(reaches("returns.cost", direction, [], by("rates.rate"))).toBe(
        false,
      );
      const unknown = { breakdowns: "unknown" } as const;
      expect(reaches("daily", direction, [], unknown)).toBeUndefined();
      expect(reaches("returns.cost", direction, [], unknown)).toBe(false);
    }
  });

  it.each([
    "rank(order: returns.cost | desc())",
    "rank(order: returns.cost | desc()) + 1",
    "window_sum(returns.cost)",
    "window_sum(returns.cost, order: dates.month)",
    "percent_of_total(returns.cost, 'grand_total')",
    "returns.cost | percent_of_total('grand_total')",
  ])("is undecided beside any breakdown for %s", (definition) => {
    // Worked out over the rows of the answer, which the filter still picks.
    const by = (breakdowns: string[] | "unknown") =>
      reaches(definition, "one_way", [], {
        filters: ["orders.channel"],
        breakdowns,
      });
    expect(by(["rates.rate"])).toBeUndefined();
    expect(by(["dates.month"])).toBeUndefined();
    expect(by("unknown")).toBeUndefined();
    expect(by([])).toBe(false);
  });

  it("still says that a breakdown does not split a rank or a share", () => {
    const splits = (field: string, breakdowns: string[] | "unknown") =>
      filterCheck(
        shown({ share: "percent_of_total(returns.cost, 'grand_total')" }),
        relationships,
        dimensions,
        [],
        { breakdowns },
      ).splits("share", field);
    expect(splits("orders.channel", ["orders.channel"])).toBe(false);
    expect(
      splits("orders.channel", ["orders.channel", "dates.month"]),
    ).toBeUndefined();
    expect(splits("orders.channel", "unknown")).toBeUndefined();
  });

  it("is decided without a condition, and without a list", () => {
    expect(reaches("daily", "two_way")).toBe(false);
    expect(reaches("returns.cost | where(rates.rate > 1)", "two_way")).toBe(
      false,
    );
  });
});

describe("the work of one check", () => {
  /** Counts what a check spends, and still stops at its limit. */
  class Counted extends WorkBudget {
    spent = 0;
    override spend(steps: number) {
      this.spent += steps;
      super.spend(steps);
    }
  }
  const definition = shown({
    a: "orders.amount / returns.cost",
    b: "a | of_all(orders.channel)",
  });
  const off: UncataloguedJoinState[] = [
    { name: "open_on", models: ["rates", "dates"], active: false },
  ];
  const check = (budget: WorkBudget) =>
    filterCheck(definition, relationships, dimensions, off, {}, budget);

  it("tells nothing past its limit, and never that a filter does nothing", () => {
    const whole = new Counted(1_000_000);
    expect(check(whole).reaches("a", "rates.rate")).toBe(false);
    const short = check(new WorkBudget(whole.spent - 1));
    expect(short.reaches("a", "rates.rate")).toBeUndefined();
    // Nor for a pair that would have been cheap.
    expect(short.reaches("a", "orders.channel")).toBeUndefined();
    expect(short.mayShareDays(["a", "b"])).toBe(true);
  });

  it("reads a metric once, however many filters ask", () => {
    const budget = new Counted(1_000_000);
    const many = check(budget);
    many.reaches("a", "returns.reason");
    const first = budget.spent;
    for (let each = 0; each < 100; each++) many.reaches("a", "returns.reason");
    expect(budget.spent - first).toBe(100);
  });

  it("keeps a field a metric excludes apart from its model's others", () => {
    const both = check(new WorkBudget(1_000_000));
    expect(both.reaches("b", "orders.date_id")).toBe(true);
    expect(both.reaches("b", "orders.channel")).not.toBe(true);
    expect(both.reaches("a", "orders.channel")).toBe(true);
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
