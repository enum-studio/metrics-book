import { expect, it } from "vitest";
import {
  changedSince,
  asHeld,
  chosenFilters,
  namesText,
  narrowersOf,
  outsideOf,
  parentModels,
  type Chosen,
} from "./narrowing";
import type { ShellFilter } from "./filters";

const join = (
  from: string,
  to: string,
  {
    active = true,
    cardinality = "many_to_one",
    direction = "one_way",
  }: {
    active?: boolean;
    cardinality?: "many_to_one" | "one_to_one";
    direction?: "one_way" | "two_way";
  } = {},
) => ({
  from: { model: from },
  to: { model: to },
  active,
  cardinality,
  direction,
});

// lines > orders > markets, lines > products > categories.
const JOINS = [
  join("lines", "orders", { direction: "two_way" }),
  join("orders", "markets"),
  join("lines", "products"),
  join("products", "categories"),
  join("orders", "dates", { active: false }),
  join("products", "stock", {
    cardinality: "one_to_one",
    direction: "two_way",
  }),
];
const field = (model: string, ...names: string[]) => ({
  name: model,
  fields: names.map((name) => ({ name })),
});
const DATASET = {
  dimensions: [],
  models: [
    field("lines", "size"),
    field("orders", "channel"),
    field("markets", "region"),
    field("products", "category", "subcategory"),
    field("categories", "name"),
    field("dates", "day"),
    field("stock", "shelf"),
  ],
  relationships: JOINS,
};
const filter = (
  dimension: string,
  more: Partial<ShellFilter> = {},
): ShellFilter => ({
  name: dimension,
  kind: "dimension",
  dimension,
  ...more,
});
const chosen = (...fields: string[]): Chosen[] =>
  fields.map((each) => ({ name: each, field: each, values: ["x"] }));
const narrows = (target: ShellFilter, ...fields: string[]) =>
  narrowersOf(DATASET, target, chosen(...fields)).map(({ name }) => name);

it("reaches a model's parents along many to one, through active joins only", () => {
  expect([...parentModels(JOINS, "lines")].sort()).toEqual([
    "categories",
    "lines",
    "markets",
    "orders",
    "products",
    "stock",
  ]);
  expect([...parentModels(JOINS, "markets")]).toEqual(["markets"]);
});

it("narrows by the same model and by a parent, never from the many side", () => {
  expect(narrows(filter("products.subcategory"), "products.category")).toEqual([
    "products.category",
  ]);
  // On one model the two narrow each other.
  expect(narrows(filter("products.category"), "products.subcategory")).toEqual([
    "products.subcategory",
  ]);
  expect(narrows(filter("products.category"), "categories.name")).toEqual([
    "categories.name",
  ]);
  // A child, a fact under both, and a two-way join read back narrow nothing.
  expect(narrows(filter("categories.name"), "products.category")).toEqual([]);
  expect(
    narrows(filter("markets.region"), "orders.channel", "lines.size"),
  ).toEqual([]);
  expect(narrows(filter("orders.channel"), "lines.size")).toEqual([]);
  expect(narrows(filter("products.category"), "orders.channel")).toEqual([]);
  expect(narrows(filter("orders.channel"), "dates.day")).toEqual([]);
});

it("narrows nothing where the filter is switched off, names itself or is not in the dataset", () => {
  expect(
    narrows(
      filter("products.subcategory", { narrowed: false }),
      "products.category",
    ),
  ).toEqual([]);
  expect(
    narrows(filter("products.subcategory"), "products.subcategory"),
  ).toEqual([]);
  expect(narrows(filter("products.subcategory"), "products.colour")).toEqual(
    [],
  );
  expect(narrows(filter("calendar"), "products.category")).toEqual([]);
});

it("never narrows the filter another is under, nor anything above that", () => {
  const category = filter("products.category", { under: "categories.name" });
  const subcategory = filter("products.subcategory", {
    under: "products.category",
  });
  const declared = [filter("categories.name"), category, subcategory];
  // The page lists only the lowest: the chain is read from all of them.
  const by = chosenFilters(
    [subcategory],
    { "products.subcategory": ["x"] },
    declared,
  );
  expect(by[0]?.above).toEqual(["products.category", "categories.name"]);
  expect(narrowersOf(DATASET, category, by)).toEqual([]);
  // Any other filter is still narrowed by it.
  expect(narrowersOf(DATASET, filter("lines.size"), by)).toEqual(by);
});

it("compares a number filter by value, and keeps long ids apart", () => {
  const list = { values: ["4.50", "7.00"], by: ["category"], whole: true };
  expect(asHeld("4.50", ["4.5"], true)).toBe("4.5");
  expect(outsideOf(["4.5", "7"], { ...list, numeric: true }).marked).toEqual(
    [],
  );
  expect(outsideOf(["4.6"], { ...list, numeric: true }).marked).toEqual([
    "4.6",
  ]);
  // Text is compared as written.
  expect(outsideOf(["4.5"], list).marked).toEqual(["4.5"]);
  for (const [a, b] of [
    ["100000000000", "100000000001"],
    ["12345678901234567", "12345678901234568"],
  ] as const)
    expect(asHeld(a, [b], true)).toBe(a);
  expect(asHeld("12345678901234567.50", ["12345678901234567.5"], true)).toBe(
    "12345678901234567.5",
  );
});

it("takes only the filters the reader changed after this one, still at that value", () => {
  const changes = new Map([
    ["subcategory", { values: ["Pilates"], order: 1 }],
    ["category", { values: ["Pools"], order: 2 }],
  ]);
  const now = [
    { name: "category", field: "products.category", values: ["Pools"] },
    { name: "subcategory", field: "products.subcategory", values: ["Pilates"] },
  ];
  expect([...changedSince(changes, "subcategory", now)]).toEqual(["category"]);
  expect([...changedSince(changes, "category", now)]).toEqual([]);
  // A link or Back puts another value there: nothing the reader did.
  expect([
    ...changedSince(changes, "subcategory", [
      { name: "category", field: "products.category", values: ["Yoga"] },
    ]),
  ]).toEqual([]);
});

it("joins names as a sentence reads them", () => {
  expect(namesText(["Category"])).toBe("Category");
  expect(namesText(["Category", "Brand"])).toBe("Category and Brand");
  expect(namesText(["Market", "Category", "Brand"])).toBe(
    "Market, Category and Brand",
  );
});
