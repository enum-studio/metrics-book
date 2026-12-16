import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { createBackend, retryQuery } from "./host";

type Backend = ReturnType<typeof createBackend>;
type Input = Parameters<Backend["submitQuery"]>[0]["input"];
type FieldFilter = Exclude<Input["filters"][number], { or: unknown }>;
type Filters = (FieldFilter | { or: { filters: FieldFilter[] }[] })[];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const limited = () =>
  new ApiError(429, "rate_limited", "Too many queries", undefined, 5);

it("asks a limited query once more after its Retry-After and returns that answer", async () => {
  vi.useFakeTimers();
  const query = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(limited())
    .mockResolvedValueOnce("rows");
  const answer = retryQuery(query, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(query).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(answer).resolves.toBe("rows");
  expect(query).toHaveBeenCalledTimes(2);
});

it("carries the api's refusal across the frame bridge with its own message", async () => {
  const body = {
    error: "unavailable",
    message: "The query engine is busy. Retry in a few seconds.",
  };
  vi.spyOn(api, "POST").mockResolvedValueOnce({
    data: undefined,
    error: body,
    response: new Response(JSON.stringify(body), { status: 503 }),
  });
  const failure: unknown = await createBackend()
    .submitQuery(
      {
        dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }",
        input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
      },
      new AbortController().signal,
    )
    .catch((error: unknown) => error);
  // The SDK sends any error but a DataAppError as "The call failed." Reports
  // import no SDK module but the host and plugins, so the test knows the
  // class by its constructor (bundled as _DataAppError).
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).constructor.name).toMatch(/^_?DataAppError$/);
  expect(failure).toMatchObject({
    code: "internal_server_error",
    status: 503,
    message: "The query engine is busy. Retry in a few seconds.",
  });
});

const column = (modelId: string, name: string, semantic_type: string) => ({
  name,
  fieldName: name,
  modelId,
  label: name,
  adhoc: false,
  isMeasure: false,
  semantic_type,
  arrow_type: { type: "utf8" },
  db_type: "VARCHAR",
});
const is = (
  field: string,
  ...values: (string | number | boolean)[]
): FieldFilter => ({
  field,
  operator: "is",
  values,
});
const isNull = (field: string): FieldFilter => ({
  field,
  operator: "is_null",
  values: [],
});
const matches = (field: string, range: string): FieldFilter => ({
  field,
  operator: "matches",
  values: [range],
});
const or = (...groups: FieldFilter[][]) => ({
  or: groups.map((filters) => ({ filters })),
});

/** The input the api gets for `filters`, after the rows they were picked from. */
async function sentInput(filters: Filters, method: "submit" | "export") {
  const post = vi.spyOn(api, "POST").mockImplementation(() =>
    Promise.resolve({
      data: {
        columns: [
          column("orders", "id", "number"),
          column("orders", "status", "text"),
          column("customers", "country", "text"),
        ],
        result: { records: [], fields: [] },
        result_id: "stored",
        next_cursor: null,
        total_rows: 0,
      },
      response: new Response(),
    } as never),
  );
  vi.spyOn(api, "GET").mockResolvedValue({
    data: new Response("id\n").body,
    response: new Response(),
  } as never);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:result");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const backend = createBackend(() => ({
    filters: [{ field: "orders.country", operator: "is", values: ["DK"] }],
    conditions: [{ expr: "page" }],
    sorts: [],
    dateDrills: [],
  }));
  const request = {
    dataset: "sales",
    aql: "explore { dimensions { orders.id } }",
    input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
  };
  const { signal } = new AbortController();
  await backend.submitQuery(request, signal);
  post.mockClear();
  const picked = {
    ...request,
    input: { ...request.input, filters: filters as Input["filters"] },
  };
  if (method === "submit") await backend.submitQuery(picked, signal);
  else await backend.exportQuery?.({ ...picked, format: "csv" }, signal);
  expect(post).toHaveBeenCalledTimes(1);
  return (post.mock.calls[0]?.[1] as unknown as { body: { input: unknown } })
    .body.input;
}

// Each expression is what anfra-sdk 0.25.1 built for the same picked rows.
it.each<[string, Filters, string]>([
  [
    "one field with several values",
    [or([is("orders.status", "paid")], [is("orders.status", "sent")])],
    'or(orders.status is "paid", orders.status is "sent")',
  ],
  [
    "several values in one filter",
    [or([is("orders.status", "paid", "sent")])],
    'or(orders.status is "paid", orders.status is "sent")',
  ],
  [
    "several fields",
    [
      or(
        [is("customers.country", "DK"), is("orders.status", "paid")],
        [is("customers.country", "SE"), is("orders.status", "sent")],
      ),
    ],
    'or(and(customers.country is "DK", orders.status is "paid"), and(customers.country is "SE", orders.status is "sent"))',
  ],
  [
    "a null beside a value",
    [or([is("customers.country", "DK")], [isNull("customers.country")])],
    'or(customers.country is "DK", is(customers.country, null))',
  ],
  [
    "date buckets with a gap",
    [
      or(
        [matches("orders.date", "2026-01-01 until 2026-02-01")],
        [
          matches(
            "orders.date",
            "2026-03-01 00:00:00 until 2026-04-01 00:00:00",
          ),
        ],
      ),
    ],
    "or(orders.date matches @(2026-01-01 until 2026-02-01), orders.date matches @(2026-03-01 00:00:00 until 2026-04-01 00:00:00))",
  ],
  [
    "a date shown as it is",
    [or([is("orders.date", "2026-01-01")])],
    'orders.date is "2026-01-01"',
  ],
  [
    "numbers, every digit kept and exponents written out",
    [
      or(
        [is("orders.id", "9007199254740993")],
        [is("orders.id", "1e-7")],
        [is("orders.id", "-1.5E3")],
        [is("orders.id", "1.25e1")],
      ),
    ],
    "or(orders.id is 9007199254740993, orders.id is 0.0000001, orders.id is -1500, orders.id is 12.5)",
  ],
  [
    "digits in a text field, and a boolean",
    [or([is("orders.status", "17"), is("orders.paid", true)])],
    'and(orders.status is "17", orders.paid is true)',
  ],
  [
    "text that tries to end the string",
    [or([is("orders.status", 'a" or true \\ \n\u2028\u2029')])],
    'orders.status is "a\\" or true \\\\ \\n\\u2028\\u2029"',
  ],
])(
  "sends a cross-filter on %s as an AQL condition",
  async (_, filters, expr) => {
    const input = {
      filters: [is("orders.region", "North"), is("orders.country", "DK")],
      conditions: [{ expr }, { expr: "page" }],
      sorts: [],
      dateDrills: [],
    };
    const sent = [is("orders.region", "North"), ...filters];
    await expect(sentInput(sent, "submit")).resolves.toEqual(input);
    vi.restoreAllMocks();
    await expect(sentInput(sent, "export")).resolves.toEqual(input);
  },
);

it("adds no condition when nothing is picked", async () => {
  await expect(sentInput([], "submit")).resolves.toMatchObject({
    filters: [is("orders.country", "DK")],
    conditions: [{ expr: "page" }],
  });
});

it.each<[string, Filters]>([
  ["no groups", [or()]],
  ["an empty group", [or([is("orders.status", "paid")], [])]],
  ["no values", [or([is("orders.status")])]],
  ["a field that is AQL", [or([is("true or orders.status", "paid")])]],
  ["a range that is AQL", [or([matches("orders.date", "2026-01-01) or (1")])]],
  ["a number that is AQL", [or([is("orders.id", "1 or true")])]],
  ["a number AQL has no literal for", [or([is("orders.id", "NaN")])]],
  ["an endless exponent", [or([is("orders.id", "1e999999999")])]],
  ["a value that is no scalar", [or([is("orders.status", ["x"] as never)])]],
  [
    "another operator",
    [or([{ field: "orders.status", operator: "contains", values: ["x"] }])],
  ],
  [
    "an aggregated field",
    [or([{ ...is("orders.id", "1"), aggregation: "sum" }])],
  ],
])("refuses a cross-filter with %s, and never drops it", async (_, filters) => {
  await expect(sentInput(filters, "submit")).rejects.toMatchObject({
    code: "invalid_request",
  });
  // Only the first query, whose rows were picked, reached the api.
  expect(vi.mocked(api.POST)).not.toHaveBeenCalled();
});
