import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { ShowDataset } from "../semantic/types.js";
import type { MetricAnswer, PolicyTagNote } from "./catalog-shapes.js";
import type { Field } from "./metric-rows-layout.js";
import { auditedFilters, createMetricRows } from "./metric-rows.js";
import { rowsInput } from "./metric-rows-shapes.js";
import type { ResultTally } from "./query-results-store.js";
import type { QueryAnswer, QueryService } from "./query.js";

// The queries a list is made of, and what is said of their answers. What they
// answer on real data is proved in metric-rows_security_test.ts.
const PII: PolicyTagNote = {
  name: "pii",
  description: null,
  masked: true,
  mask: "sha256",
};
const field = (name: string, rest: Partial<Field> = {}): Field => ({
  name,
  label: null,
  type: "text",
  hidden: false,
  primary_key: false,
  tags: [],
  locked: false,
  ...rest,
});
const MODELS = {
  orders: [
    field("order_id", { primary_key: true }),
    field("customer_id", { tags: [PII] }),
    field("amount", { type: "number" }),
    field("placed_at", { type: "datetime" }),
    field("day", { type: "date" }),
  ],
};
const METRICS = {
  sales: "sum(orders.amount)",
  customers: "count_distinct(orders.customer_id)",
  lowest: "min(orders.amount)",
  first_day: "min(orders.day)",
  per_order: "safe_divide(sales, count(orders.order_id))",
  last_day: "sum(orders.amount) | where(orders.day == max(orders.day))",
  last_moment:
    "sum(orders.amount) | where(orders.placed_at == max(orders.placed_at))",
};
const principal: Principal = {
  kind: "person",
  id: "rows-reader",
  client_id: null,
  via: "api",
  roles: ["viewer"],
  attributes: {},
};

type Ran = { aql: string };
function rowsOf(
  figures: Record<string, string | null>,
  {
    type = "number",
    masked = [],
    tally = {},
    hidden = [],
    maskedFields = [],
  }: {
    type?: "number" | "date";
    /** Every masked tag on a model the plan touches; none is behind the value. */
    masked?: string[];
    tally?: Partial<ResultTally>;
    /** Metrics whose definition this reader may not see. */
    hidden?: string[];
    /** The list's columns that came masked. */
    maskedFields?: string[];
  } = {},
) {
  const ran: Ran[] = [];
  const answered = (
    record: Record<string, string | null>,
    fields: string[] = [],
  ) =>
    ({
      result_id: "1",
      total_rows: 1,
      next_cursor: null,
      has_more: false,
      columns: Object.keys(record).map((name) => ({
        name,
        semantic_type: type,
      })),
      result: { fields: Object.keys(record), records: [Object.values(record)] },
      masked_fields: fields.map((name) => ({
        field: name,
        tag: "pii",
        mask: "sha256",
      })),
    }) as unknown as QueryAnswer;
  const queryDataset: QueryService["queryDataset"] = (
    _principal,
    { aql },
    options,
  ) => {
    ran.push({ aql });
    options?.onMasking?.({ masked, unmasked: [], catalog: "" }, () => []);
    if (options?.tally === undefined) return Promise.resolve(answered(figures));
    if (maskedFields.length === 0)
      options.tally.read({
        rows: 2,
        keys: 2,
        adding: 2,
        sum: "2",
        average: "1",
        median: "1",
        lowest: "1",
        highest: "1",
        ...tally,
      });
    return Promise.resolve(answered({}, maskedFields));
  };
  const service = createMetricRows({
    catalog: {
      getMetric: (_principal, { name }) =>
        Promise.resolve({
          id: `metric:shop.${name}`,
          name,
          label: null,
          dataset: "shop",
          format: null,
          values: null,
        } as unknown as MetricAnswer),
      rowSchema: () =>
        Promise.resolve({
          models: Object.entries(MODELS).map(([name, fields]) => ({
            name,
            label: null,
            fields,
          })),
          relationships: [],
          truncated: false,
        }),
      definitionHidden: (_principal, { metrics }) =>
        Promise.resolve(metrics.some((name) => hidden.includes(name))),
    },
    queries: {
      queryDataset,
      definitionOf: () =>
        Promise.resolve({
          name: "shop",
          models: Object.keys(MODELS).map((name) => ({ name, fields: [] })),
          metrics: Object.entries(METRICS).map(([name, definition]) => ({
            name,
            definition,
          })),
        } as unknown as ShowDataset),
    },
    links: {
      mint: () => Promise.resolve({ url: "/csv", expiresAt: "2026-12-17" }),
    },
    openRead: () => Promise.resolve({ kind: "prepaid_read" }),
  });
  return {
    ran,
    read: (metric: keyof typeof METRICS, input: object = {}) =>
      service.read(principal, metric, rowsInput.parse(input)),
  };
}

describe("the queries of a list", () => {
  it("sorts empty values last, whichever way it goes", async () => {
    const sum = rowsOf({ value: "2" });
    expect((await sum.read("sales")).status).toBe("adds_up");
    expect(sum.ran[1]?.aql).toContain(
      "sorts { sales desc nulls last, order_id asc }",
    );
    const lowest = rowsOf({ value: "1" });
    await lowest.read("lowest");
    expect(lowest.ran[1]?.aql).toContain("sorts { lowest asc nulls last,");
  });

  it("neither sorts nor filters by a masked thing it counts", async () => {
    const { read, ran } = rowsOf(
      { value: "2" },
      // One row stands for the orders without a customer.
      { masked: ["pii"], tally: { rows: 3, keys: 3, adding: 2 } },
    );
    const answer = await read("customers");
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(answer.rows?.listed).toBe(3);
    expect(ran[1]?.aql).not.toMatch(/sorts|filters/u);
  });

  it("holds a latest number to its day, and refuses one read at a moment", async () => {
    const day = rowsOf({ value: "2", pin_0: "2026-08-31" });
    expect(await day.read("last_day")).toMatchObject({
      status: "adds_up",
      held_to: { field: "orders.day", value: "2026-08-31" },
    });
    expect(day.ran[1]?.aql).toContain("orders.day == @2026-08-31");
    const moment = rowsOf({ value: "2", pin_0: "2026-08-31T12:30:00.000Z" });
    expect(await moment.read("last_moment")).toMatchObject({
      status: "none",
      value: "2",
      reason: { code: "not_modelled" },
    });
    expect(moment.ran).toHaveLength(1);
  });

  it("is no longer than a query a caller may send", async () => {
    const { read, ran } = rowsOf({ value: "2" });
    const filters = [
      {
        field: "orders.order_id",
        operator: "is",
        values: Array.from({ length: 11 }, () => "x".repeat(10_000)),
      },
    ];
    await expect(read("sales", { filters })).rejects.toMatchObject({
      status: 400,
      code: "metric_rows.invalid",
      field: "filters",
    });
    expect(ran).toEqual([]);
  });
});

describe("what has no list", () => {
  it("is a number built on a definition withheld from the reader", async () => {
    const { read, ran } = rowsOf({ value: "2" }, { hidden: ["sales"] });
    const answer = await read("per_order");
    expect(answer).toMatchObject({
      status: "none",
      value: null,
      parts: [{ name: "per_order", listed: false }],
      reason: { code: "definition_hidden" },
    });
    expect(JSON.stringify(answer)).not.toContain("sales");
    expect(ran).toEqual([]);
  });

  it("is a first day, which no amounts come to", async () => {
    const { read, ran } = rowsOf({ value: "2026-08-01" }, { type: "date" });
    expect(await read("first_day")).toMatchObject({
      status: "none",
      value: "2026-08-01",
      reason: { code: "not_modelled" },
    });
    expect(ran).toHaveLength(1);
  });

  it("is a value that came masked, which is not added up", async () => {
    const { read } = rowsOf({ value: "2" }, { maskedFields: ["sales"] });
    expect(await read("sales")).toMatchObject({
      status: "none",
      rows: null,
      reason: { code: "masked_value", tag: { name: "pii" } },
    });
  });
});

describe("the filters an audit row keeps", () => {
  const fields = new Map([
    ["orders.note", field("note")],
    ["orders.customer_id", field("customer_id", { tags: [PII] })],
  ]);
  const is = (at: string, values: string[]) =>
    ({ field: at, operator: "is", values }) as const;

  it("cuts a value between characters and keeps none Postgres refuses", () => {
    const [kept] = auditedFilters(
      [is("orders.note", [`${"a".repeat(199)}\u{1F600}b`, "\uD83D\0"])],
      fields,
    );
    expect(kept).toEqual({
      field: "orders.note",
      operator: "is",
      values: [`${"a".repeat(199)}\u{1F600}`, "��"],
    });
  });

  it("keeps at most 100 values in one row, and says how many there were", () => {
    const many = Array.from({ length: 30 }, (_, index) => String(index));
    const kept = auditedFilters(
      Array.from({ length: 7 }, () => is("orders.note", many)),
      fields,
    );
    const sizes = kept.map((each) =>
      "values" in each ? each.values.length : 0,
    );
    expect(sizes).toEqual([20, 20, 20, 20, 20, 0, 0]);
    expect(kept.every((each) => "count" in each && each.count === 30)).toBe(
      true,
    );
  });

  it("leaves out the values of a tagged field and of one nobody knows", () => {
    for (const at of ["orders.customer_id", "orders.unlisted"])
      expect(auditedFilters([is(at, ["c1"])], fields)).toEqual([
        { field: at, operator: "is", count: 1 },
      ]);
  });
});
