import { expect, it } from "vitest";
import { refuseMissingValues } from "./page-filter-values.js";
import type { PageAnswer } from "./pages.js";
import type { QueryAnswer } from "./query.js";
import { ServiceError } from "./service-error.js";

const COUNTRY = "customers.country";
const page = {
  filters: ["country"],
  filter_definitions: [
    { name: "country", kind: "dimension", dimension: COUNTRY, default: "SE" },
  ],
  sections: [
    {
      blocks: [
        {
          kpi_tiles: {
            metrics: [
              { dataset: "sales", metric: "net_sales" },
              { dataset: "visits", metric: "sessions" },
            ],
          },
        },
      ],
    },
  ],
  value_names: { [COUNTRY]: { names: { DK: "Denmark" } } },
} as unknown as PageAnswer;

type Values = readonly string[] | "refused" | "masked" | "down" | "none";

/** What each dataset holds of the field; "none" has no such field. */
function reads(held: Record<string, Values>, type = "text") {
  const asked: { dataset: string; values: readonly unknown[] | undefined }[] =
    [];
  return {
    asked,
    dataset: (name: string) =>
      Promise.resolve({
        dimensions: [],
        models:
          held[name] === "none"
            ? []
            : [{ name: "customers", fields: [{ name: "country" }] }],
        truncated: false,
      } as unknown as Awaited<
        ReturnType<Parameters<typeof refuseMissingValues>[2]["dataset"]>
      >),
    query: (
      query: Parameters<Parameters<typeof refuseMissingValues>[2]["query"]>[0],
    ) => {
      const [filter] = query.input?.filters ?? [];
      const among =
        filter !== undefined && "values" in filter ? filter.values : undefined;
      asked.push({ dataset: query.dataset, values: among });
      const values = held[query.dataset] ?? [];
      if (values === "refused" || values === "down")
        return Promise.reject(
          new ServiceError(
            values === "down" ? 503 : 403,
            values === "down" ? "unavailable" : "masked_field_filter",
            "No.",
          ),
        );
      const found =
        typeof values === "string"
          ? []
          : values.filter((each) => among?.includes(each) ?? true);
      return Promise.resolve({
        result: { fields: ["value"], records: found.map((each) => [each]) },
        columns: [{ name: "value", semantic_type: type }],
        ...(values === "masked" && { masked_fields: [{ field: "value" }] }),
      } as unknown as QueryAnswer<string | null>);
    },
    refused: (error: unknown) =>
      error instanceof ServiceError && error.status < 429,
  };
}
const check = (from: ReturnType<typeof reads>, country: string | string[]) =>
  refuseMissingValues(page, { country }, from).then(
    () => null,
    (error: unknown) => error,
  );

it("refuses a value no row has, with some that work and where they all are", async () => {
  const from = reads({ sales: ["DK", "SE"], visits: ["DK"] });
  expect(await check(from, ["Atlantis"])).toMatchObject({
    status: 400,
    code: "pages.filter_value_unknown",
    message: 'The filter country has no value "Atlantis" that you may see.',
    field: "filters.country",
    value: "Atlantis",
    suggestion:
      'Pass filters: {"country":["DK"]}, or another of: DK, SE. For all values, query explore { dimensions { customers.country } } on sales.',
  });
});

it.each(["dk", "Denmark", " DK"])(
  "names the stored value %j stands for",
  async (given) => {
    expect(await check(reads({ sales: ["DK", "SE"] }), given)).toMatchObject({
      suggestion: 'Pass filters: {"country":["DK"]}.',
    });
  },
);

it("names only what is missing among several values", async () => {
  expect(
    await check(reads({ sales: ["DK", "SE"] }), ["DK", "Atlantis"]),
  ).toMatchObject({ value: "Atlantis" });
});

it("takes a value that any dataset of the page has, and asks the next only for what is missing", async () => {
  const from = reads({ sales: ["DK"], visits: ["NO"] });
  expect(await check(from, ["DK", "NO"])).toBeNull();
  expect(from.asked).toEqual([
    { dataset: "sales", values: ["DK", "NO"] },
    { dataset: "visits", values: ["NO"] },
  ]);
  const first = reads({ sales: ["DK"], visits: ["DK"] });
  expect(await check(first, ["DK"])).toBeNull();
  expect(first.asked).toHaveLength(1);
});

it("asks nothing for no value, or for the one the page opens on", async () => {
  const from = reads({ sales: [] });
  for (const country of ["", [], "SE", ["SE"]])
    expect(await check(from, country)).toBeNull();
  expect(from.asked).toEqual([]);
});

it.each(["refused", "masked", "none"] as const)(
  "leaves the answer to the blocks where the values are %s",
  async (held) => {
    const from = reads({ sales: held, visits: held });
    expect(await check(from, ["Atlantis"])).toBeNull();
  },
);

it("asks the data where the dataset's list of fields was cut and lacks the filter's", async () => {
  const from = reads({ sales: ["DK"], visits: ["DK"] });
  const { dataset } = from;
  from.dataset = async (name) => ({
    ...(await dataset(name)),
    models: [],
    truncated: true,
  });
  expect(await check(from, ["Atlantis"])).toMatchObject({ value: "Atlantis" });
  expect(await check(from, ["DK"])).toBeNull();
});

it("does not take an outage for a missing value", async () => {
  expect(await check(reads({ sales: "down" }), ["DK"])).toMatchObject({
    status: 503,
  });
});

it("compares a number only by whether any row has it, since 7 may read 7.0", async () => {
  // The fake holds the number as it is asked for, and answers it as stored.
  const from = reads({ sales: ["7"] }, "number");
  const { query } = from;
  from.query = async (input) => {
    const answer = await query(input);
    return {
      ...answer,
      result: {
        ...answer.result,
        records: answer.result.records.map(() => ["7.0"]),
      },
    };
  };
  expect(await check(from, ["7"])).toBeNull();
  expect(await check(from, ["8"])).toMatchObject({ value: "8" });
});
