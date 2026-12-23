import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import type { ShowDataset, ShowField } from "../semantic/types.js";
import type { DatasetJoins } from "./dataset-joins.js";
import { queryLists } from "./query.js";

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
  ({ measures, filter, breakdown, together }) => {
    const found = queryLists(
      definition(),
      joins,
      asked(measures, filter, breakdown),
      [],
    );
    if (together) expect(found).toBeUndefined();
    else {
      expect(found?.kind).toBe("apart");
      // Each group is then right on its own.
      const groups = found?.kind === "apart" ? found.groups : [];
      expect(groups.flat().sort()).toEqual([...measures].sort());
      for (const group of groups)
        expect(
          queryLists(definition(), joins, asked(group, filter, breakdown), []),
        ).toBeUndefined();
    }
  },
);

it("names a measure whose own parts count one thing two ways", () => {
  const { measure, filter } = shop.mixed;
  expect(
    queryLists(definition(), joins, asked([measure], filter), []),
  ).toStrictEqual({ kind: "mixed", measure, model: "dates" });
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
    groups: [[`sales_to_date | ${window}`], [`rent | ${window}`]],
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
