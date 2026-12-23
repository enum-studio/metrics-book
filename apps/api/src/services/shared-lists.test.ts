import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { expectLinearCost } from "../../test/linear-cost.js";
import type { ShowDataset, ShowField } from "../semantic/types.js";
import type { DatasetJoins } from "./dataset-joins.js";
import { measuresApart, queryLists } from "./query.js";
import {
  fieldsNamed,
  listGroups,
  metricsTogether,
  WorkBudget,
  WorkSpent,
} from "./shared-lists.js";

// The cases the pinned anfra is held to in
// apps/cli/tests/semantic_rules/test_shared_lists_against_anfra.py: the rule
// keeps apart what anfra answers wrong together, and nothing else.
const shop = z
  .object({
    models: z.record(
      z.string(),
      z.object({ columns: z.record(z.string(), z.string()) }),
    ),
    joins: z.array(
      z.object({
        name: z.string().optional(),
        from: z.string(),
        to: z.string(),
        active: z.boolean(),
      }),
    ),
    metrics: z.record(z.string(), z.string()),
    cases: z.array(
      z.object({
        why: z.string(),
        measures: z.array(z.string()),
        filter: z.string().nullable(),
        breakdown: z.string().nullable(),
        together: z.boolean(),
        cautious: z.boolean().optional(),
      }),
    ),
    mixed: z.object({ measure: z.string(), filter: z.string() }),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL("../../test/shared-lists-cases.json", import.meta.url),
        "utf8",
      ),
    ),
  );

const field = (
  name: string,
  role: ShowField["role"],
  definition: string,
): ShowField => ({
  name,
  fqn: name,
  role,
  type: "number",
  hidden: false,
  definition,
});
const definition = (metrics = shop.metrics): ShowDataset => ({
  kind: "dataset",
  fqn: "shop",
  name: "shop",
  models: Object.entries(shop.models).map(([name, { columns }]) => ({
    name,
    fqn: name,
    fields: Object.keys(columns).map((column) =>
      field(column, "dimension", `{{ #SOURCE.${column} }}`),
    ),
  })),
  metrics: Object.entries(metrics).map(([name, aql]) =>
    field(name, "metric", aql),
  ),
});
const end = (path: string) => {
  const [model = "", column = ""] = path.split(".");
  return { model, field: column };
};
const joins: Pick<DatasetJoins, "value" | "uncatalogued"> = {
  value: shop.joins
    .filter(({ name }) => name === undefined)
    .map(({ from, to, active }) => ({
      name: `${from}>${to}`,
      from: end(from),
      to: end(to),
      cardinality: "many_to_one",
      active,
      direction: "one_way",
    })),
  uncatalogued: shop.joins.flatMap(({ name, from, to, active }) =>
    name === undefined
      ? []
      : [{ name, models: [end(from).model, end(to).model], active }],
  ),
};
/** A measure without the name the query gives it. */
const bare = (measure: string) => measure.replace(/^\w+: /, "");
const asked = (
  measures: readonly string[],
  filter: string | null,
  breakdown: string | null = null,
) =>
  `explore { ${breakdown === null ? "" : `dimensions { part: ${breakdown} } `}measures { ${measures
    .map((measure, at) => `m${String(at)}: ${measure}`)
    .join(
      ", ",
    )} } filters { dates.day >= @2026-11-01${filter === null ? "" : `, ${filter}`} } }`;

it.each(shop.cases)(
  "$why: together $together",
  ({ measures, filter, breakdown, together, cautious }) => {
    const found = queryLists(
      definition(),
      joins,
      asked(measures, filter, breakdown),
      [],
    );
    if (together && !cautious) expect(found).toBeUndefined();
    else {
      expect(found?.kind).toBe("apart");
      // Each group is then right on its own.
      const groups = found?.kind === "apart" ? found.groups : [];
      expect(groups.flat().map(bare).sort()).toEqual([...measures].sort());
      for (const group of groups)
        expect(
          queryLists(
            definition(),
            joins,
            asked(group.map(bare), filter, breakdown),
            [],
          ),
        ).toBeUndefined();
    }
  },
);

it("names a measure whose own parts count one thing two ways", () => {
  const { measure, filter } = shop.mixed;
  expect(
    queryLists(definition(), joins, asked([measure], filter), []),
  ).toStrictEqual({ kind: "mixed", measure });
  // A condition of its own does it too, and one beside it does not.
  const one = "shops.shop == 'A'";
  expect(
    queryLists(
      definition(),
      joins,
      asked([`${measure} | where(${one})`], null),
      [],
    )?.kind,
  ).toBe("mixed");
});

it("leaves a measure the filter cannot reach beside one it can", () => {
  // Measured on anfra 0.28.0 and 0.29.0: rent stays 330, sales to date 2,100.
  const apart = {
    ...joins,
    value: joins.value?.filter(({ from }) => from.model !== "rents"),
  };
  const both = asked(["rent", "sales_to_date"], "shops.shop == 'A'");
  expect(queryLists(definition(), apart, both, [])).toBeUndefined();
  expect(queryLists(definition(), joins, both, [])?.kind).toBe("apart");
});

describe("a definition whose switch or parts this reading may place wrong", () => {
  const off = "with_relationships(relationship(orders.day > dates.day, false))";
  const when = (condition: string) =>
    `case(when: ${condition} | ${off}, then: 1, else: 0)`;
  // anfra applies the switch to spend alone, or hides or moves what follows.
  it.each([
    ["a comparison", when("sales > spend")],
    ...["and", "or", "in", "is", "like", "ilike", "match", "matches"].map(
      (word) => [
        `${word} before a bracket`,
        when(`(sales > 1) ${word} (spend > 1)`),
      ],
    ),
    ["a name inside a sum", `sales + x: spend | ${off}`],
    ["a backslash before a quote", "count_if(shops.town == 'a\\') + spend"],
    ["a comment ended by a carriage return", "sales // note\r + spend"],
    [
      "a switch with a call handed to a function",
      "eval(sales, with_relationships(day(orders.day) > dates.day, 'orders_until'))",
    ],
    [
      "a condition and a switch handed to a function",
      "eval(sales, where(orders.amount > 1) | with_relationships('orders_until'))",
    ],
    ["a comment ended by a line separator", "sales // note\u2028 + spend"],
    ["code in a text", "count_if(shops.town == '${spend}')"],
    ["a cast", "sales::number + spend"],
    ["a statement", "metric z = spend; z + sales"],
    ["an explore block", "explore { measures { c: spend } } | sum(c)"],
  ])("is not read: %s", (_, form = "") => {
    const shown = definition({ ...shop.metrics, form });
    expect(
      queryLists(
        shown,
        joins,
        asked(["form", "rent"], "shops.shop == 'A'"),
        [],
      ),
    ).toStrictEqual({ kind: "unread", measures: ["form"] });
  });

  it("holds for the query's own text, and still finds what is wrong in it", () => {
    for (const end of ["shops.town == 'a\\'", "orders.amount > 1 // note\r"]) {
      const filter = `shops.shop == 'A', ${end}`;
      const ask = (...measures: string[]) =>
        queryLists(definition(), joins, asked(measures, filter), []);
      expect(ask("sales", "spend")).toStrictEqual({
        kind: "unread",
        measures: [],
      });
      expect(ask("sales_to_date", "rent")?.kind).toBe("apart");
    }
    // A comment that hides the second measure, beside joins of the query's own.
    expect(
      queryLists(
        definition(),
        joins,
        "explore { relationships { } measures { a: sales_to_date // note\r, b: rent\n } filters { shops.shop == 'A' } }",
        [],
      ),
    ).toStrictEqual({
      kind: "unread",
      measures: ["sales_to_date // note\r, b: rent"],
    });
  });
});

it("counts a structured filter and a row rule like a filter in the text", () => {
  const aql =
    "explore { measures { sales_to_date, rent } filters { dates.is_past } }";
  expect(queryLists(definition(), joins, aql, [])).toBeUndefined();
  expect(queryLists(definition(), joins, aql, ["shops.town"])?.kind).toBe(
    "apart",
  );
});

it("reads a measure's own condition, and a window its caller gives it", () => {
  const window = "where(dates.day >= @2026-11-01, shops.town == 'X')";
  expect(
    queryLists(
      definition(),
      joins,
      `explore { measures { a: sales_to_date | ${window}, b: rent | ${window} } }`,
      [],
    ),
  ).toStrictEqual({
    kind: "apart",
    groups: [[`a: sales_to_date | ${window}`], [`b: rent | ${window}`]],
  });
});

it("says which measure it cannot read, and leaves a lone one alone", () => {
  const shown = definition({
    ...shop.metrics,
    unread: "sum(orders.amount) | with_relationships('no_such_join')",
  });
  expect(
    queryLists(shown, joins, asked(["unread", "rent"], null), []),
  ).toStrictEqual({ kind: "unread", measures: ["unread"] });
  expect(queryLists(shown, joins, asked(["unread"], null), [])).toBeUndefined();
});

it("does not guess which of several explores a measure is in", () => {
  const { measures, filter } = shop.cases[0] ?? { measures: [], filter: null };
  expect(
    queryLists(
      definition(),
      joins,
      `${asked(measures.slice(0, 1), filter)} ${asked(measures.slice(1), filter)}`,
      [],
    )?.kind,
  ).toBe("unread");
});

it("reads a join over a range the same whichever side is written first", () => {
  const turned = {
    ...joins,
    uncatalogued: joins.uncatalogued?.map(({ models: [a, b], ...rest }) => ({
      ...rest,
      models: [b, a] as [string, string],
    })),
  };
  for (const { measures, filter, breakdown } of shop.cases) {
    const aql = asked(measures, filter, breakdown);
    expect(queryLists(definition(), turned, aql, [])).toStrictEqual(
      queryLists(definition(), joins, aql, []),
    );
  }
});

it("does not take a word in quotes for a field", () => {
  const aql = `explore { measures { a: rent, b: sales_to_date } filters { dates.day >= @2026-11-01, ad_spend.shop == 'shops.shop' } }`;
  expect(queryLists(definition(), joins, aql, [])?.kind).toBeUndefined();
  expect(
    queryLists(definition(), joins, asked(["rent", "sales_to_date"], null), [
      "dates.is_past and ad_spend.shop == 'shops.shop'",
    ]),
  ).toBeUndefined();
});

it("reads the metrics a query defines for itself", () => {
  const explore = `explore { measures { a, b } filters { shops.shop == 'A' } }`;
  expect(
    queryLists(
      definition(),
      joins,
      `metric a = rent; metric b = sales_to_date; ${explore}`,
      [],
    ),
  ).toStrictEqual({ kind: "apart", groups: [["a"], ["b"]] });
  // A name nobody defines is not taken for a measure without joins.
  expect(queryLists(definition(), joins, explore, [])).toStrictEqual({
    kind: "unread",
    measures: ["a", "b"],
  });
});

it("asks for no joins where no measure switches one", () => {
  const unread = {};
  const { filter } = shop.cases[0] ?? { filter: null };
  expect(
    queryLists(definition(), unread, asked(["spend", "sales"], filter), []),
  ).toBeUndefined();
  expect(
    queryLists(definition(), unread, asked(["spend", "rent"], filter), []),
  ).toStrictEqual({ kind: "unread", measures: ["rent"] });
});

it("says so where an explore cannot be told from the rest", () => {
  const shown = definition({
    ...shop.metrics,
    unread: "sum(orders.amount) | with_relationships('no_such_join')",
  });
  const none = { kind: "unread", measures: [] };
  const pipe = (measures: string) =>
    `unique(shops.shop) | select(shops.shop, ${measures}) | filter(shops.shop == 'A')`;
  expect(
    queryLists(shown, joins, pipe("r: rent, s: sales_to_date"), []),
  ).toStrictEqual(none);
  expect(queryLists(shown, joins, pipe("unread, rent"), [])).toStrictEqual(
    none,
  );
  for (const end of ["", ";"])
    expect(
      queryLists(
        shown,
        joins,
        `metric own = spend | where(ad_spend.shop == 'A'); ${pipe("rent, own")}${end}`,
        [],
      ),
    ).toBeUndefined();
  // A comment before a line of code hides none of it.
  const twice = "(sales_to_date + rent) | where(shops.shop == 'A')";
  for (const text of [
    `sales // metric day\n == ${twice}`,
    `metric a // metric b\n= sales; ${twice}`,
  ])
    expect(queryLists(shown, joins, text, [])).toStrictEqual(none);
  expect(
    queryLists(
      shown,
      joins,
      `${asked(["spend"], null)} ${asked(["rent"], null)}`,
      [],
    ),
  ).toBeUndefined();
  // Which explore the filter is in decides, and that is not read.
  expect(
    queryLists(
      shown,
      joins,
      `${asked(["sales_and_rent"], null)} ${asked(["spend"], "shops.shop == 'A'")}`,
      [],
    )?.kind,
  ).toBe("unread");
  // A query's own joins change where every measure starts.
  expect(
    queryLists(
      shown,
      joins,
      `explore { relationships { orders.ship_shop > shops.shop } measures { every_shop, shops_spending } filters { dates.is_past } }`,
      [],
    )?.kind,
  ).toBe("unread");
});

it("follows a dimension to the model it is taken from", () => {
  const shown = definition();
  const taken = (definition: string) => ({
    ...shown,
    models: shown.models?.map((model) =>
      model.name === "ad_spend"
        ? {
            ...model,
            fields: [...model.fields, field("town", "dimension", definition)],
          }
        : model,
    ),
  });
  const aql = asked(["rent", "sales_to_date"], "ad_spend.town == 'X'");
  expect(queryLists(taken("shops.town"), joins, aql, [])?.kind).toBe("apart");
  // A word in quotes or in a comment is no field.
  for (const sql of [
    "case when {{ #SOURCE.town }} = 'shops.town' then 1 end",
    "{{ #SOURCE.town }} -- see shops.town",
  ])
    expect(queryLists(taken(sql), joins, aql, [])).toBeUndefined();
});

// Work, not time: the check runs on the event loop, on text a caller writes.
// Every scan is charged before it runs, so the charge bounds the work.
const LONG = 60 * 1024;
const long = (each: (at: number) => string, length = LONG) => {
  let text = "";
  for (let at = 0; text.length < length; at++) text += each(at);
  return text;
};
const without = (at: number) => `(z | of_all(shops.a${String(at)})) + `;
/** `of` under every pair of `count` fields left out and `count` others. */
const nested = (of: string, count: number) => {
  const each = (inner: string, field: string) =>
    Array.from(
      { length: count },
      (_, at) => `(${inner} | of_all(shops.${field}${String(at)}))`,
    ).join(" + ");
  return `metric y = ${each(of, "c")}; metric w = ${each("y", "d")}; `;
};
it.each([
  [
    "many measures",
    `explore { measures { ${long((at) => `rent+${String(at)}, `)}rent } filters { shops.shop == 'A', dates.is_past, orders.shop == 'A' } }`,
  ],
  [
    "many switches",
    `explore { measures { ${long((at) => `rent | with_relationships(relationship(orders.shop > shops.shop, ${String(at % 2 === 0)})) | where(shops.shop == '${String(at)}'), `)}rent } }`,
  ],
  [
    "metrics on metrics",
    `metric a0 = rent; ${long((at) => `metric a${String(at + 1)} = a${String(at)} + rent; `)}explore { measures { a2000, a9 } }`,
  ],
  [
    "one long word under many exclusions",
    `metric z = rent + ${"a".repeat(LONG / 2)}; explore { measures { x: ${long(without, LONG / 2)} 1, rent } }`,
  ],
  [
    "one long pipe under many exclusions",
    `metric z = rent ${"| b".repeat(LONG / 6)}; explore { measures { x: ${long(without, LONG / 2)} 1, rent } }`,
  ],
  [
    "many fields left out one by one",
    `explore { measures { ${long((at) => `rent | of_all(shops.b${String(at)}), `, LONG / 2)}rent } filters { ${long((at) => `shops.a${String(at)} == 1, `, LONG / 2)}dates.is_past } }`,
  ],
  [
    "a metric with a long name under many exclusions",
    `metric ${"n".repeat(180)} = rent; metric z = ${"n".repeat(180)}; ${nested("z", 150)}explore { measures { x: w, rent } }`,
  ],
  [
    "a metric whose name no dataset has room for",
    `metric ${"n".repeat(20_000)} = rent; metric z = ${"n".repeat(20_000)}; ${nested("z", 100)}explore { measures { x: w, rent } }`,
  ],
  [
    "many long fields left out, under many exclusions",
    `metric z = rent; ${nested("z", 60)}explore { measures { x: w | of_all(${Array.from({ length: 70 }, (_, at) => `shops.${"f".repeat(180)}${String(at)}`).join(", ")}), rent } }`,
  ],
  [
    "deep brackets",
    `explore { measures { rent, ${"(".repeat(LONG / 2)}1${")".repeat(LONG / 2)} } }`,
  ],
])("charges %s for its text, and ends at the limit", (_, aql) => {
  let spent = 0;
  let largest = 0;
  let scanned = 0;
  const match = Object.getOwnPropertyDescriptor(String.prototype, "match")
    ?.value as (this: string, pattern: unknown) => RegExpMatchArray | null;
  const matching = vi
    .spyOn(String.prototype, "match")
    .mockImplementation(function (this: string, pattern) {
      scanned += this.length;
      return match.call(this, pattern);
    });
  // A map takes as long as its keys are, and compares very long ones in full.
  let keyed = 0;
  const set = Object.getOwnPropertyDescriptor(Map.prototype, "set")?.value as (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ) => Map<unknown, unknown>;
  const setting = vi.spyOn(Map.prototype, "set").mockImplementation(function (
    this: Map<unknown, unknown>,
    key,
    value,
  ) {
    if (typeof key === "string") keyed += key.length;
    return set.call(this, key, value);
  });
  class Counted extends WorkBudget {
    override spend(steps: number) {
      spent += steps;
      largest = Math.max(largest, steps);
      super.spend(steps);
    }
  }
  const limit = 500_000;
  try {
    queryLists(definition(), joins, aql, [], new Counted(limit));
  } finally {
    matching.mockRestore();
    setting.mockRestore();
  }
  expect(keyed).toBeLessThanOrEqual(10 * spent + 10_000);
  // Each text is split into words once, whatever the contexts it is read in.
  expect(scanned).toBeLessThanOrEqual(3 * aql.length + 10_000);
  expect(scanned).toBeLessThanOrEqual(spent + 10_000);
  expect(spent).toBeGreaterThanOrEqual(aql.length);
  expect(largest).toBeLessThanOrEqual(4 * aql.length);
  expect(spent).toBeLessThanOrEqual(limit + largest);
});

it("charges what a dimension's definition names", () => {
  const shown = definition();
  const count = 300;
  const circle = {
    ...shown,
    models: shown.models?.map((model) =>
      model.name === "shops"
        ? {
            ...model,
            fields: Array.from({ length: count }, (_, at) =>
              field(
                `f${String(at)}`,
                "dimension",
                `shops.f${String((at + 1) % count)}`,
              ),
            ),
          }
        : model,
    ),
  };
  const every = Array.from(
    { length: count },
    (_, at) => `shops.f${String(at)}`,
  ).join(", ");
  const aql = asked(["rent", "spend"], null);
  const check = (limit: number) =>
    queryLists(circle, joins, aql, [every], new WorkBudget(limit));
  // Each of 300 fields leads to all 300.
  expect(check(count * count)?.kind).toBe("unread");
  expect(check(4 * count * count)).toBeUndefined();
});

it("reads a text full of open dates in time that grows with its length", () => {
  // Each `@(` was searched to the end of the text: seconds under the length cap.
  const open = (length: number) => () =>
    queryLists(
      definition(),
      joins,
      asked([`count_if(orders.day == ${"@(".repeat(length)})`], null),
      [],
      new WorkBudget(1_000_000_000),
    );
  expectLinearCost(open(2_000), open(20_000), 10);
});

it("gives up, and says so, once the budget is spent", () => {
  const aql = asked(["rent", "spend"], null);
  expect(
    queryLists(definition(), joins, aql, [], new WorkBudget(aql.length + 1)),
  ).toStrictEqual({ kind: "unread", measures: [] });
});

it("keeps a group's lists as one, whatever its size", () => {
  const budget = new WorkBudget(10_000);
  const same = new Map([["shops\0dates", new Set(["rent"])]]);
  const other = new Map([["shops\0dates", new Set(["orders"])]]);
  const measures = Array.from({ length: 2_000 }, (_, at) => at);
  expect(
    listGroups(measures, (at) => (at === 7 ? other : same), "apart", budget),
  ).toHaveLength(2);
  expect(() =>
    listGroups(
      measures,
      (at) => new Map([["shops\0dates", new Set([String(at)])]]),
      "apart",
      budget,
    ),
  ).toThrow(WorkSpent);
});

it("names only fields of models the dataset has", () => {
  expect([
    ...fieldsNamed(["shops.shop == 1 and other.x == 2.5"], new Set(["shops"])),
  ]).toStrictEqual(["shops.shop"]);
});

it("leaves metrics together where nobody can be asked", async () => {
  const failing = () => Promise.reject(new Error("anfra is away"));
  const apart = () =>
    Promise.resolve((measures: readonly string[]) =>
      measures.map((each) => [each]),
    );
  const metrics = ["rent", "sales"];
  expect(await metricsTogether(undefined, "shop", metrics, [])).toStrictEqual([
    metrics,
  ]);
  expect(await metricsTogether(failing, "shop", metrics, [])).toStrictEqual([
    metrics,
  ]);
  expect(await metricsTogether(apart, "shop", metrics, [])).toStrictEqual([
    ["rent"],
    ["sales"],
  ]);
});

it("names the numbers as a page's reader knows them", () => {
  const shown = definition();
  const labelled = {
    metrics: shown.metrics?.map((metric) =>
      metric.name === "rent" ? { ...metric, label: "Rent" } : metric,
    ),
  };
  const message = (groups: string[][]) =>
    measuresApart(groups, labelled).message;
  expect(message([["m0: rent"], ["m1: sales_to_date"]])).toBe(
    "Rent and sales_to_date cannot be shown together yet. Each number is right when it is asked for on its own.",
  );
  const hidden = {
    metrics: labelled.metrics?.map((metric) => ({ ...metric, hidden: true })),
  };
  expect(measuresApart([["a: rent"], ["b: spend"]], hidden).message).toContain(
    "rent and spend cannot be shown",
  );
  // A long formula goes by the name its query gives it, a hidden metric never.
  const long = `where(${"dates.day >= @2026-11-01 and ".repeat(4)}dates.is_past)`;
  expect(
    measuresApart(
      [[`a: sum(orders.amount) | ${long}`], [`m1: rent | ${long}`]],
      hidden,
    ).message,
  ).toContain("a and rent cannot be shown");
  // The same metric in two of a page's windows is one number to its reader.
  const windows = [
    ["a: rent | where(dates.day >= @2026-11-01)"],
    ["b: rent | where(dates.day < @2026-11-01)"],
  ];
  expect(message(windows)).toContain(
    "Two numbers called Rent cannot be shown together yet.",
  );
  // Rent and spend share a query here, so they are not said to clash.
  expect(message([["a: rent", "s: spend"], windows[1] ?? []])).toContain(
    "Not all of these numbers can be shown together yet: Rent, spend.",
  );
  expect(
    message([
      ["a: spend", "b: sales"],
      [
        "c: rent | where(dates.day >= @2026-11-01)",
        "d: rent | where(dates.day < @2026-11-01)",
      ],
    ]),
  ).toContain(
    "Not all of these numbers can be shown together yet: spend, sales, Rent.",
  );
});
