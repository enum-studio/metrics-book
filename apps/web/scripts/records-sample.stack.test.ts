// @vitest-environment node
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { request } from "@playwright/test";
import {
  readSampleQuery,
  sampleOrderKey,
  sampleQueryRequest,
  SAMPLE_RANGE,
} from "./records-sample.ts";
import { startStack } from "./check-ui-stack.ts";

let stack: Awaited<ReturnType<typeof startStack>> | undefined;
beforeAll(async () => {
  stack = await startStack(fileURLToPath(new URL("../dist", import.meta.url)));
}, 600_000);
afterAll(async () => {
  await stack?.close();
});

test("seeds a current entity record with history and offers its action", async () => {
  if (!stack) throw new Error("The records sample stack did not start");
  const client = await request.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  try {
    const overview = await client.get("/api/v1/pages/operations/orders");
    expect(overview.status()).toBe(200);
    expect(await overview.json()).toHaveProperty(
      "actions",
      expect.arrayContaining([
        expect.objectContaining({ name: "add_order_note" }),
      ]),
    );
    expect(await overview.json()).toHaveProperty(
      "record_types",
      expect.arrayContaining([
        expect.objectContaining({
          name: "order_note",
          key: "fct_orders_base__orders.order_id",
        }),
        expect.objectContaining({ name: "annotation" }),
      ]),
    );
    const orders = await client.post(
      "/api/v1/query",
      sampleQueryRequest(stack.baseURL),
    );
    const rows = await readSampleQuery(orders);
    expect(orders.status()).toBe(200);
    expect(sampleOrderKey(rows)).toBe(stack.orderKey);
    expect(rows.fields).toEqual(["key", "status", "sales"]);
    const total = await client.post(
      "/api/v1/query",
      sampleQueryRequest(stack.baseURL, {
        dataset: "ecommerce_sales",
        aql: `explore { measures { sales: total_net_sales_excl_vat } filters { ${SAMPLE_RANGE} } }`,
        input: {
          conditions: [],
          dateDrills: [],
          sorts: [],
          filters: [
            {
              field: "fct_orders_base__orders.order_id",
              operator: "is",
              values: [sampleOrderKey(rows)],
            },
          ],
        },
      }),
    );
    const count = await readSampleQuery(total);
    expect(total.status()).toBe(200);
    expect(count.rows[0]?.[count.fields.indexOf("sales")]).toBe(
      rows.rows[0]?.[rows.fields.indexOf("sales")],
    );
    const current = await client.get(
      `/api/v1/records/order_note?keys=${String(stack.orderKey)}`,
    );
    expect(current.status()).toBe(200);
    expect(await current.json()).toMatchObject({
      records: [
        {
          key: stack.orderKey,
          fields: { note: "Delivery confirmed." },
          version: 2,
        },
      ],
    });
    const history = await client.get(
      "/api/v1/records/order_note/3c915fc3-c5f6-4df0-9d40-027f6eab71cb/history",
    );
    expect(history.status()).toBe(200);
    expect(await history.json()).toMatchObject({
      records: [
        { version: 1, fields: { note: "Delivery requested." } },
        { version: 2 },
      ],
    });
    const entity = await client.get(
      `/api/v1/pages/operations/${String(stack.orderKey)}`,
    );
    expect(entity.status()).toBe(200);
    expect(await entity.json()).toMatchObject({
      parameter: {
        dimension: "fct_orders_base__orders.order_id",
        value: stack.orderKey,
      },
    });
    expect(await entity.json()).toHaveProperty(
      "sections",
      expect.arrayContaining([
        expect.objectContaining({
          title: "Notes and history",
          blocks: ["order_note", "order_follow_up"].map((type) => ({
            records: {
              type,
              history: true,
              exports: ["present", "markdown", "pdf", "pptx", "png"],
            },
          })),
        }),
      ]),
    );
  } finally {
    await client.dispose();
  }
});
