import { expect, it } from "vitest";
import {
  readSampleQuery,
  sampleOrderQuery,
  sampleOrderKey,
  sampleResult,
  sampleQueryRequest,
} from "./records-sample";

it("groups a declared segment dimension and sorts result aliases", () => {
  expect(sampleOrderQuery().aql).toBe(
    "dimension fct_orders_base__orders.page_segment_status = coalesce(fct_orders_base__orders.fulfillment_status, '');\nexplore { dimensions { key: fct_orders_base__orders.order_id, status: fct_orders_base__orders.page_segment_status } measures { sales: total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-01-01, dim_ecommerce_high_level__dates.calendar_date <= @2026-10-24 } sorts { sales desc, key asc } }",
  );
});

it.each([
  '{"error":"invalid_query","message":"Unknown sort column","field":"sort"}',
  "The upstream query was refused",
])(
  "reports a refused sample query as an Error with its response body: %s",
  async (body) => {
    const response = new Response(body, { status: 400 });
    await expect(
      readSampleQuery({
        ok: () => response.ok,
        status: () => response.status,
        text: () => response.text(),
        json: () => response.json(),
      }),
    ).rejects.toMatchObject({
      name: "Error",
      message: `The sample order query answered 400: ${body}`,
    });
  },
);

it("reads the key from the real query's aliased text result", () => {
  expect(
    sampleOrderKey(
      sampleResult({
        total_rows: 1,
        result: {
          fields: ["key", "status", "sales"],
          records: [["ord_0008435", "fulfilled", "908.6800"]],
        },
      }),
    ),
  ).toBe("ord_0008435");
});
it.each([
  [
    { total: 0, fields: ["key"], rows: [] },
    "The sample order query returned no row",
  ],
  [
    { total: 1, fields: ["order_id"], rows: [["7423"]] },
    "The sample order query has no key field (fields: order_id)",
  ],
  [
    { total: 1, fields: ["key"], rows: [[7423]] },
    "The sample order key must be text; received number",
  ],
  [
    { total: 1, fields: ["key"], rows: [[null]] },
    "The sample order key must be text; received null",
  ],
])(
  "distinguishes a missing row, missing alias and wrong value type",
  (sample, message) => {
    expect(() => sampleOrderKey(sample)).toThrow(new Error(message));
  },
);

it.each([1, 1000])(
  "sends a sample query with the app origin and page size %i",
  (page_size) => {
    const data = { ...sampleOrderQuery(), page_size };
    expect(
      sampleQueryRequest("http://127.0.0.1:4567/pages/sales/overview", data),
    ).toEqual({
      headers: { Origin: "http://127.0.0.1:4567" },
      data,
    });
  },
);
it("uses the same request helper for the scoped metric query", () => {
  const data: NonNullable<Parameters<typeof sampleQueryRequest>[1]> = {
    dataset: "ecommerce_sales",
    aql: "explore { measures { sales: total_net_sales_excl_vat } }",
    input: {
      conditions: [],
      dateDrills: [],
      sorts: [],
      filters: [
        {
          field: "fct_orders_base__orders.order_id",
          operator: "is",
          values: ["ord_0008435"],
        },
      ],
    },
  };
  expect(sampleQueryRequest("https://app.example.test", data)).toEqual({
    headers: { Origin: "https://app.example.test" },
    data,
  });
});
