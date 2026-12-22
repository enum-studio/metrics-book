import { tableQuery } from "@metrics-book/charts/page-queries";
import { beforeAll, expect, it } from "vitest";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";

// A table over orders, whose primary key is the order, that opens the page of
// the customer: every customer is one row, with all of the customer's orders.
const ORDERS = "fct_orders_base__orders";
const CUSTOMER = `${ORDERS}.customer_id`;
const ORDER = `${ORDERS}.order_id`;
const METRIC = "number_of_orders";
const COLUMN = { metric: METRIC, dataset: "ecommerce_sales" };
const SCHEMA = {
  models: [
    {
      name: ORDERS,
      fields: [
        { name: "order_id", primary_key: true },
        { name: "customer_id" },
      ],
    },
  ],
  dimensions: [],
};
const viewer: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};

const text = (value: unknown) => {
  if (typeof value !== "string") throw new Error("Not a key");
  return value;
};

let engine: SemanticEngine;
beforeAll(async () => {
  engine = (await warmAnfraFixture()).engine;
}, 300_000);

const read = async (aql: string) =>
  (
    await engine.query(viewer, {
      dataset: "ecommerce_sales",
      aql,
      answerMaxBytes: 32 * 1024 * 1024,
    })
  ).result.records;

const table = async (inputs: Record<string, unknown>, entity: boolean) => {
  const query = tableQuery({ dataset: "ecommerce_sales", ...inputs }, SCHEMA, {
    entity,
    anonymous: false,
    date: null,
    range: { start: "2026-01-01", end: "2026-12-31" },
  });
  if (!query) throw new Error("The table has no query");
  return { ...query, records: await read(query.aql) };
};

const LINK = "customers/[customer]";
it.each([
  ["the row's link", false, { link: LINK, columns: [COLUMN] }],
  [
    "the row's link, on an entity page",
    true,
    { link: LINK, columns: [COLUMN] },
  ],
  [
    "a column's link",
    false,
    { columns: [{ dimension: CUSTOMER, link: LINK }, COLUMN] },
  ],
  [
    "a column's link, on an entity page",
    true,
    { columns: [{ dimension: CUSTOMER, link: LINK }, COLUMN] },
  ],
])(
  "totals each customer's orders in one row, opened by %s",
  async (_name, entity, inputs) => {
    const { key, aliases, records } = await table(
      { rows: CUSTOMER, ...inputs },
      entity,
    );
    expect(key).toBe(CUSTOMER);
    expect(aliases.map(({ name }) => name)).toEqual([CUSTOMER]);
    const totals = new Map(
      records.map(([customer, orders]) => [customer, Number(orders)]),
    );
    expect(totals.size).toBe(records.length);
    // Counted again one order at a time, for the customer with the most.
    const [customer, most] = [...totals]
      .filter(([id]) => typeof id === "string")
      .reduce((top, next) => (next[1] > top[1] ? next : top));
    expect(most).toBeGreaterThan(1);
    const single = await read(
      `explore { dimensions { order: ${ORDER} } measures { orders: ${METRIC} } filters { ${CUSTOMER} == '${text(customer)}' } }`,
    );
    expect(single.length).toBeGreaterThan(1);
    expect(
      single.reduce((sum, [, orders]) => sum + Number(orders ?? 0), 0),
    ).toBe(most);
  },
);

it("keeps one row per order beside the customer a column opens", async () => {
  const { key, aliases, records } = await table(
    {
      rows: ORDER,
      columns: [
        { dimension: `${ORDERS}.sales_channel`, link: LINK, key: CUSTOMER },
        COLUMN,
      ],
    },
    false,
  );
  expect(key).toBe(ORDER);
  const at = (name: string) =>
    aliases.findIndex((alias) => alias.name === name);
  expect(at(CUSTOMER)).toBeGreaterThan(-1);
  const orders = records.map((row) => row[at(ORDER)]);
  expect(new Set(orders).size).toBe(orders.length);
  // The key in the address is the customer of that order.
  const [row] = records.filter((each) => each[at(CUSTOMER)] !== null);
  expect(
    await read(
      `explore { dimensions { customer: ${CUSTOMER} } filters { ${ORDER} == '${text(row?.[at(ORDER)])}' } }`,
    ),
  ).toEqual([[row?.[at(CUSTOMER)]]]);
});
