import { isObject } from "../../api/src/semantic/parse.ts";
import type { APIResponse } from "@playwright/test";
import type { operations } from "../src/api/schema.d.ts";
import { segmentDimension } from "../src/pages/blocks/table/aql.ts";

export async function readSampleQuery(
  response: Pick<APIResponse, "ok" | "status" | "text" | "json">,
) {
  if (!response.ok())
    throw new Error(
      `The sample order query answered ${String(response.status())}: ${await response.text()}`,
    );
  return sampleResult(await response.json());
}

// dev_build.sh fixes the sample history's last day, so live dates can be empty.
export const SAMPLE_DAY = "2026-10-24";
export const SAMPLE_RANGE = `dim_ecommerce_high_level__dates.calendar_date >= @2026-01-01, dim_ecommerce_high_level__dates.calendar_date <= @${SAMPLE_DAY}`;

export function sampleOrderQuery() {
  const segment = segmentDimension(
    "fct_orders_base__orders.fulfillment_status",
    "status",
  );
  return {
    dataset: "ecommerce_sales",
    aql: `${segment.declaration}\nexplore { dimensions { key: fct_orders_base__orders.order_id, status: ${segment.reference} } measures { sales: total_net_sales_excl_vat } filters { ${SAMPLE_RANGE} } sorts { sales desc, key asc } }`,
    limit: 50_000,
    page_size: 1000,
  };
}

export function sampleQueryRequest(
  baseURL: string,
  data: NonNullable<
    operations["query"]["requestBody"]
  >["content"]["application/json"] = sampleOrderQuery(),
) {
  return { headers: { Origin: new URL(baseURL).origin }, data };
}

export function sampleResult(body: unknown) {
  if (
    !isObject(body) ||
    !isObject(body.result) ||
    !Array.isArray(body.result.fields) ||
    !Array.isArray(body.result.records) ||
    typeof body.total_rows !== "number"
  )
    throw new Error("The sample query did not answer rows and a total");
  const records: unknown[] = body.result.records;
  const fields: unknown[] = body.result.fields;
  return {
    total: body.total_rows,
    fields: fields.map((field) => {
      if (typeof field !== "string")
        throw new Error("The sample query field is not a name");
      return field;
    }),
    rows: records.map((row) => {
      if (!Array.isArray(row))
        throw new Error("The sample query row is not an array");
      return Array.from<unknown>(row);
    }),
  };
}

export function sampleOrderKey(
  sample: ReturnType<typeof sampleResult>,
): string {
  const row = sample.rows[0];
  if (row === undefined)
    throw new Error("The sample order query returned no row");
  const index = sample.fields.indexOf("key");
  if (index < 0)
    throw new Error(
      `The sample order query has no key field (fields: ${sample.fields.join(", ")})`,
    );
  const key = row[index];
  if (typeof key !== "string")
    throw new Error(
      `The sample order key must be text; received ${key === null ? "null" : typeof key}`,
    );
  return key;
}
