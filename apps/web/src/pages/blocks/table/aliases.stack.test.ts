// @vitest-environment node
import type * as apiClient from "../../../api/client";
import { resolve } from "node:path";
import { QueryClient } from "@tanstack/react-query";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startStack } from "../../../../scripts/check-ui-stack";
import { pageFilters } from "../../filters";
import { tableQuery } from "./data";

/**
 * The table block names its query outputs after their fields and, for the
 * anonymous row cap, sorts on those names. These cases ask real anfra, through
 * the real api, how it resolves such a name: an AQL keyword, a name a dataset
 * already uses for its own dimension, and a name of a dataset metric that is
 * not in the query.
 */
let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let cookie = "";

vi.mock("../../../api/client", async (importOriginal) => {
  const original = await importOriginal<typeof apiClient>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://stack.test",
      fetch: (request) => forward(request),
    }),
  };
});

async function forward(request: Request): Promise<Response> {
  if (!stack) throw new Error("The table stack did not start");
  const url = new URL(request.url);
  const target = new URL(`${url.pathname}${url.search}`, stack.baseURL);
  const headers = new Headers(request.headers);
  headers.set("cookie", cookie);
  headers.set("origin", new URL(stack.baseURL).origin);
  return fetch(target, {
    method: request.method,
    headers,
    body: request.method === "GET" ? undefined : await request.text(),
    signal: request.signal,
  });
}

beforeAll(async () => {
  stack = await startStack(resolve("dist"));
  cookie = stack.storageState.cookies
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
}, 600_000);
afterAll(async () => {
  await stack?.close();
});
beforeEach(async () => {
  await stack?.freshAllowance();
});

type Answer = {
  result: { fields: string[]; records: unknown[][] };
};

async function query(dataset: string, aql: string) {
  const response = await forward(
    new Request("http://stack.test/api/v1/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dataset, aql, limit: 20, page_size: 20 }),
    }),
  );
  const body: unknown = await response.json();
  return { status: response.status, body };
}

function column(answer: Answer, name: string) {
  const index = answer.result.fields.indexOf(name);
  expect(index, `${name} in ${answer.result.fields.join(",")}`).not.toBe(-1);
  return answer.result.records.map((record) => String(record[index]));
}

const descending = (values: string[]) =>
  [...values].sort((a, b) => b.localeCompare(a));

// Only the AQL is the anonymous table's: the request is the signed-in dev
// person's, so this proves how anfra sorts, not what a visitor may read.
it("sorts the anonymous table's AQL on its own output names, keyword included", async () => {
  const answer = await new QueryClient().query(
    tableQuery(
      {
        rows: "fct_orders_base__orders.order",
        columns: [
          "fct_orders_base__orders.fulfillment_status",
          { metric: "number_of_orders", dataset: "ecommerce_sales" },
        ],
      },
      // The sample holds the 1,095 days up to the day before it was built, so
      // last calendar year is always a whole year of orders, 1 January too.
      pageFilters(
        [{ name: "period", kind: "period" }],
        { period: "last_year" },
        { today: new Date().toISOString().slice(0, 10), weekStarts: "monday" },
      ),
      null,
      undefined,
      "anonymous",
    ),
  );
  expect(answer.rows.length).toBeGreaterThan(1);
  const keys = answer.rows.map((row) =>
    String(row["fct_orders_base__orders.order"]),
  );
  expect(keys).toEqual(descending(keys));
}, 120_000);

it("sorts on outputs named desc and date", async () => {
  const { status, body } = await query(
    "ecommerce_sales",
    "explore { dimensions { desc: fct_orders_base__orders.order, date: fct_orders_base__orders.order_created_date } measures { number_of_orders: number_of_orders } sorts { desc desc, date asc } }",
  );
  expect(status, JSON.stringify(body)).toBe(200);
  const keys = column(body as Answer, "desc");
  expect(keys).toEqual(descending(keys));
}, 120_000);

it("sorts on an output named like a dataset-level dimension", async () => {
  const { status, body } = await query(
    "ecommerce_customers",
    "explore { dimensions { calendar_month_start_date: fct_orders_base__orders.order } measures { number_of_new_customers: number_of_new_customers } sorts { calendar_month_start_date desc } }",
  );
  expect(status, JSON.stringify(body)).toBe(200);
  const keys = column(body as Answer, "calendar_month_start_date");
  expect(keys.every((key) => key.startsWith("ord_"))).toBe(true);
  expect(keys).toEqual(descending(keys));
}, 120_000);

it("sorts on an output named like a dataset metric outside the query", async () => {
  const { status, body } = await query(
    "ecommerce_sales",
    "explore { dimensions { total_net_sales_excl_vat: fct_orders_base__orders.order } measures { number_of_orders: number_of_orders } sorts { total_net_sales_excl_vat desc } }",
  );
  expect(status, JSON.stringify(body)).toBe(200);
  const keys = column(body as Answer, "total_net_sales_excl_vat");
  expect(keys.every((key) => key.startsWith("ord_"))).toBe(true);
  expect(keys).toEqual(descending(keys));
}, 120_000);
