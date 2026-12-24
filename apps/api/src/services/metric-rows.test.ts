import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { ShowDataset } from "../semantic/types.js";
import type { MetricAnswer, PolicyTagNote } from "./catalog-shapes.js";
import type { Field } from "./metric-rows-layout.js";
import { NO_CHOICE } from "./metric-rows-layout.js";
import { auditedFilters, createMetricRows } from "./metric-rows.js";
import { type RowsAnswer, rowsInput } from "./metric-rows-shapes.js";
import type { ResultTally } from "./query-results-store.js";
import type { LeaveOut, LeftOut } from "./row-sieve.js";
import type { QueryAnswer, QueryService } from "./query.js";
import type { ServiceCode } from "./codes.js";
import { ServiceError } from "./service-error.js";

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
  format: null,
  hidden: false,
  primary_key: false,
  calculated: false,
  reads: [],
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
  staff: [
    field("staff_id", { primary_key: true }),
    field("salary", { type: "number", tags: [{ ...PII, mask: "null" }] }),
    field("hired", { type: "date", tags: [PII] }),
    field("email", { tags: [PII] }),
    field("badge", {
      tags: [{ name: "pii", description: null, masked: false }],
    }),
    field("left", { type: "date", locked: true }),
    // total_salary | dimensionalize(staff.staff_id)
    field("pay_total", { type: "number", calculated: true, tags: [PII] }),
  ],
  lines: [
    field("line_id", { primary_key: true }),
    field("stock_id", { hidden: true }),
    field("units", { type: "number" }),
  ],
  stock: [
    field("stock_id", { primary_key: true }),
    field("place", { label: "Place" }),
  ],
};
const METRICS = {
  sales: "sum(orders.amount)",
  customers: "count_distinct(orders.customer_id)",
  headcount: "count(staff.staff_id)",
  paid: "count(staff.salary)",
  pay_levels: "count_distinct(staff.pay_total)",
  refund: "min(orders.amount) * -1",
  lowest: "min(orders.amount)",
  first_day: "min(orders.day)",
  per_order: "safe_divide(sales, count(orders.order_id))",
  units: "sum(lines.units)",
  average_units: "avg(lines.units)",
  line_count: "count(lines.line_id)",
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
    clear = [],
    lists = [],
    open = true,
    direction = "two_way",
    uncounted = false,
    unlisted = false,
  }: {
    type?: "number" | "date";
    /** Every masked tag on a model the plan touches; none is behind the value. */
    masked?: string[];
    tally?: Partial<ResultTally>;
    /** Metrics whose definition this reader may not see. */
    hidden?: string[];
    /** The list's columns that came masked. */
    maskedFields?: string[];
    /** Its columns that came in the clear under a masked tag, as a total does. */
    clear?: string[];
    /** What each list answers, in turn, beside `tally`: a refusal, or how many rows. */
    lists?: (
      ServiceError | (Partial<ResultTally> & { more?: boolean; left?: LeftOut })
    )[];
    /** Whether the reader may open the entity page. */
    open?: boolean;
    direction?: "one_way" | "two_way";
    /** Whether a count of the rows is refused beside the number. */
    uncounted?: boolean | ServiceCode;
    /** Whether the other model's column is a hidden field. */
    unlisted?: boolean;
  } = {},
) {
  const ran: Ran[] = [];
  const minted: string[] = [];
  /** Which rows each list left out. */
  const leaving: LeaveOut[] = [];
  const chosenFor: string[] = [];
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
    if (uncounted && aql.includes("rows: "))
      return Promise.reject(
        new ServiceError(
          403,
          uncounted === true ? "masked_field_use" : uncounted,
          "No.",
        ),
      );
    if (options?.tally === undefined) return Promise.resolve(answered(figures));
    const next = lists.shift() ?? {};
    if (next instanceof ServiceError) return Promise.reject(next);
    const { more = false, left = { rows: 0, keys: 0 }, ...own } = next;
    leaving.push(options.tally.leaveOut);
    if (maskedFields.length === 0)
      options.tally.read(
        {
          rows: 2,
          keys: 2,
          sum: "2",
          size: "2",
          average: "1",
          median: "1",
          lowest: "1",
          highest: "1",
          ...tally,
          ...own,
        },
        left,
      );
    // A query masks every plain column whose field is masked.
    const plain = MODELS[aql.includes("staff.") ? "staff" : "orders"].filter(
      ({ name, tags }) =>
        aql.includes(`.${name}`) &&
        tags.some((tag) => tag.masked) &&
        !clear.includes(name),
    );
    return Promise.resolve({
      ...answered({}, [...maskedFields, ...plain.map(({ name }) => name)]),
      has_more: more,
    });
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
            measures: {},
            fields: fields.map((each) =>
              each.name === "place" ? { ...each, hidden: unlisted } : each,
            ),
          })),
          relationships: [
            {
              from: { model: "lines", field: "stock_id" },
              to: { model: "stock", field: "stock_id" },
              active: true,
              cardinality: "many_to_one",
              direction,
            },
          ],
          row_scoped: false,
          truncated: false,
          unsure_joins: [],
          interval_joins: [],
        }),
      definitionHidden: (_principal, { metrics }) =>
        Promise.resolve(metrics.some((name) => hidden.includes(name))),
    },
    queries: {
      queryDataset,
      definitionOf: () =>
        Promise.resolve({
          name: "shop",
          models: Object.entries(MODELS).map(([name, fields]) => ({
            name,
            fields: fields.map((each) => ({ ...each, role: "dimension" })),
          })),
          metrics: Object.entries(METRICS).map(([name, definition]) => ({
            name,
            definition,
          })),
        } as unknown as ShowDataset),
    },
    links: {
      mint: (id) => {
        minted.push(id);
        return Promise.resolve({ url: "/csv", expiresAt: "2026-12-17" });
      },
    },
    choice: {
      ...NO_CHOICE,
      columns: (model, metric) => {
        chosenFor.push(metric);
        return model === "lines" ? ["stock.place", "lines.units"] : undefined;
      },
      named: (label) =>
        label === "stock.place"
          ? { page: "stock/[stock_id]", key: "stock.stock_id", label }
          : undefined,
      open: (_principal, pages) => Promise.resolve(new Set(open ? pages : [])),
    },
    openRead: () => Promise.resolve({ kind: "prepaid_read" }),
  });
  return {
    ran,
    minted,
    leaving,
    chosenFor,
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

  it("leaves out a 0 where it adds nothing, and an empty value everywhere", async () => {
    for (const [metric, value, leaveOut] of [
      ["sales", "2", "zero"],
      ["headcount", "2", "zero"],
      ["customers", "2", "zero"],
      ["average_units", "1", "empty"],
      ["lowest", "1", "empty"],
    ] as const) {
      const { read, leaving } = rowsOf(
        { value, rows: "2" },
        { lists: [{ left: { rows: 3, keys: 3 } }] },
      );
      const { rows } = await read(metric);
      expect(leaving[0], metric).toBe(leaveOut);
      expect(rows, metric).toMatchObject({ total: 5, listed: 2, left_out: 3 });
    }
  });

  it("asks which columns are chosen for the metric, not for its part", async () => {
    const { read, chosenFor } = rowsOf({ value: "1", part: "2" });
    await read("per_order");
    expect(new Set(chosenFor)).toEqual(new Set(["shop.per_order"]));
  });

  it("neither sorts nor filters by a masked thing it counts", async () => {
    const { read, ran } = rowsOf(
      { value: "2" },
      // One row stood for the orders without a customer, and added 0.
      { masked: ["pii"], lists: [{ left: { rows: 1, keys: 1 } }] },
    );
    const answer = await read("customers");
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(answer.rows).toMatchObject({ total: 3, listed: 2, left_out: 1 });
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

describe("a column of another model", () => {
  const shown = (answer: RowsAnswer) =>
    answer.rows?.columns.flatMap((each) => (each.shown ? [each.name] : []));

  it("is listed, with its page where the reader may open it", async () => {
    const answer = await rowsOf({ value: "2", rows: "2" }).read("units");
    expect(answer.status).toBe("adds_up");
    expect(shown(answer)).toEqual(["place", "units", "units_2"]);
    expect(answer.rows).toMatchObject({
      dropped_columns: [],
      unchecked_columns: [],
    });
    const link = { page: "stock/[stock_id]", key: "stock_id" };
    expect(answer.rows?.columns[0]?.link).toEqual(link);
    const closed = rowsOf({ value: "2", rows: "2" }, { open: false });
    expect((await closed.read("units")).rows?.columns[0]?.link).toBeNull();
  });

  it("goes where its join takes rows away, which are then all listed", async () => {
    for (const [metric, figures, status] of [
      ["units", { value: "2", rows: "3" }, "adds_up"],
      // Nothing else tells that an average lost a row.
      ["average_units", { value: "1", rows: "3" }, "summary"],
    ] as const) {
      const { read, ran } = rowsOf(figures, {
        lists: [
          { rows: 2, keys: 2 },
          { rows: 3, keys: 3 },
        ],
      });
      const answer = await read(metric);
      expect(answer).toMatchObject({ status, reason: null });
      expect(answer.rows).toMatchObject({
        listed: 3,
        hidden_columns: [],
        dropped_columns: ["Place"],
        unchecked_columns: [],
      });
      expect(shown(answer)).not.toContain("place");
      expect(ran).toHaveLength(3);
      expect(ran[0]?.aql).toContain("rows: count(lines.line_id)");
      expect(ran[1]?.aql).toContain("stock.place");
      expect(ran[2]?.aql).not.toContain("stock.");
    }
  });

  it("stays where the rows it seems to lack only add nothing", async () => {
    const { read, ran } = rowsOf(
      { value: "2", rows: "5" },
      { lists: [{ left: { rows: 3, keys: 3 } }] },
    );
    const answer = await read("units");
    expect(answer.rows).toMatchObject({ total: 5, dropped_columns: [] });
    expect(shown(answer)).toContain("place");
    expect(ran).toHaveLength(2);
  });

  it("is checked by a count's own value, and stays where no row was lost", async () => {
    const { read, ran } = rowsOf({ value: "3" }, { tally: { sum: "2" } });
    const answer = await read("line_count");
    // Both lists hold two rows, so the count is what counts one twice.
    expect(answer).toMatchObject({
      status: "differs",
      rows: { dropped_columns: [] },
    });
    expect(shown(answer)).toContain("place");
    expect(ran[0]?.aql).not.toContain("rows:");
  });

  it("stays and is said to be unchecked past the cap", async () => {
    const { read, ran } = rowsOf(
      { value: "9", rows: "60000" },
      { lists: [{ rows: 50_000, keys: 50_000, more: true }] },
    );
    const answer = await read("units");
    expect(answer).toMatchObject({
      status: "capped",
      rows: { dropped_columns: [], unchecked_columns: ["Place"] },
    });
    expect(ran).toHaveLength(2);
  });

  it.each([
    ["a tag refuses the count", "masked_field_use"],
    ["it cannot stand beside the number", "measures_not_together"],
  ] as const)("stays and is said to be unchecked where %s", async (_, code) => {
    const { read, ran } = rowsOf({ value: "2" }, { uncounted: code });
    expect(await read("units")).toMatchObject({
      status: "adds_up",
      value: "2",
      rows: { dropped_columns: [], unchecked_columns: ["Place"] },
    });
    expect(ran[0]?.aql).toContain("rows: ");
    expect(ran[1]?.aql).toBe("explore { measures { value: units } }");
    expect(ran).toHaveLength(3);
  });

  it("is never named as left out or unchecked where it is hidden", async () => {
    const lists = [
      { rows: 2, keys: 2 },
      { rows: 3, keys: 3 },
    ];
    const none = {
      hidden_columns: [],
      dropped_columns: [],
      unchecked_columns: [],
    };
    const lost = rowsOf({ value: "2", rows: "3" }, { lists, unlisted: true });
    expect((await lost.read("units")).rows).toMatchObject(none);
    expect(lost.ran[2]?.aql).not.toContain("stock.");
    const uncounted = rowsOf(
      { value: "2" },
      { uncounted: true, unlisted: true },
    );
    expect((await uncounted.read("units")).rows).toMatchObject(none);
    expect(uncounted.ran[2]?.aql).toContain("stock.place");
  });

  it("goes where the rows could not be counted and only the list without it adds up", async () => {
    const made = rowsOf(
      { value: "3" },
      {
        uncounted: true,
        lists: [{}, { rows: 3, keys: 3, sum: "3", size: "3" }],
      },
    );
    expect(await made.read("units")).toMatchObject({
      status: "adds_up",
      rows: { listed: 3, dropped_columns: ["Place"], unchecked_columns: [] },
    });
    // The number twice and the rows twice: the most one click costs.
    expect(made.ran).toHaveLength(4);
    // It stays where the list without it has no more rows, and is checked then.
    const same = rowsOf({ value: "3" }, { uncounted: true });
    const answer = await same.read("units");
    expect(answer).toMatchObject({
      status: "differs",
      rows: { dropped_columns: [], unchecked_columns: [] },
    });
    expect(shown(answer)).toContain("place");
  });

  it.each(["invalid_query", "unrelated_dimensions"] as const)(
    "costs no one the list where anfra refuses its join: %s",
    async (code) => {
      const no = () => new ServiceError(400, code, "No.");
      const { read, ran } = rowsOf(
        { value: "2", rows: "2" },
        { lists: [no()] },
      );
      const answer = await read("units");
      expect(answer).toMatchObject({
        status: "adds_up",
        rows: { hidden_columns: ["Place"], dropped_columns: [] },
      });
      expect(ran[2]?.aql).not.toContain("stock.");
      // anfra's own words reach the caller where the rows themselves fail.
      const broken = rowsOf({ value: "2", rows: "2" }, { lists: [no(), no()] });
      await expect(broken.read("units")).rejects.toMatchObject({ code });
      expect(broken.ran).toHaveLength(3);
      const plain = rowsOf({ value: "2" }, { lists: [no()] });
      await expect(plain.read("sales")).rejects.toMatchObject({ code });
      expect(plain.ran).toHaveLength(2);
    },
  );

  it("is not counted over a one-way join, which loses nothing", async () => {
    const { read, ran } = rowsOf({ value: "2" }, { direction: "one_way" });
    expect((await read("units")).rows).toMatchObject({
      dropped_columns: [],
      unchecked_columns: [],
    });
    expect(ran[0]?.aql).not.toContain("rows:");
    expect(ran).toHaveLength(2);
  });

  it("is left out where the query refuses it, and the rows are asked for again", async () => {
    const refused = () => new ServiceError(403, "forbidden", "No.");
    const { read, ran } = rowsOf(
      { value: "2", rows: "2" },
      { lists: [refused()] },
    );
    const answer = await read("units");
    expect(answer).toMatchObject({
      status: "adds_up",
      rows: { hidden_columns: ["Place"], dropped_columns: [] },
    });
    expect(ran[2]?.aql).not.toContain("stock.");
    // The rows themselves are refused as before.
    const closed = rowsOf(
      { value: "2", rows: "2" },
      { lists: [refused(), refused()] },
    );
    expect(await closed.read("units")).toMatchObject({
      status: "none",
      rows: null,
      reason: { code: "row_rules" },
    });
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

// The query lets a condition on a total over a masked column pass where its tag
// allows that total. A list picked by one would name the people who have it.
describe("a list picked by a filter", () => {
  const day = ["2026-08-01", "2026-08-31"];
  it.each([
    [
      "a masked column",
      { field: "staff.salary", operator: "is", values: [52000] },
    ],
    ["a masked total", { field: "staff.pay_total", operator: "is_not_null" }],
    [
      "a masked date",
      { field: "staff.hired", operator: "between", values: day },
    ],
    [
      "a locked date",
      { field: "staff.left", operator: "between", values: day },
    ],
  ])("is refused for %s, and its number with it", async (_, filter) => {
    const { read, ran, minted } = rowsOf({ value: "1" });
    const open = { field: "staff.badge", operator: "is", values: ["b1"] };
    expect(await read("headcount", { filters: [open, filter] })).toMatchObject({
      status: "none",
      value: null,
      part: { value: null },
      rows: null,
      reason: { code: "masked_filter" },
    });
    expect(ran).toHaveLength(1);
    expect(minted).toEqual([]);
  });

  it("is refused for a measure, and for a field the catalog does not show", async () => {
    for (const at of ["staff.total_salary", "payroll.grade"]) {
      const { read, ran, minted } = rowsOf({ value: "1" });
      const filters = [{ field: at, operator: "is", values: [52000] }];
      const answer = await read("headcount", { filters });
      expect(answer).toMatchObject({
        status: "none",
        rows: null,
        reason: { code: "conditional" },
      });
      expect(answer.reason?.message).toContain(at);
      expect(ran).toHaveLength(1);
      expect(minted).toEqual([]);
    }
  });

  it("is refused where the count itself leaves out a masked empty value", async () => {
    const { read, ran } = rowsOf({ value: "2" });
    expect(await read("paid")).toMatchObject({
      status: "none",
      reason: { code: "masked_filter", tag: { name: "pii" } },
    });
    expect(ran).toHaveLength(1);
  });
});

describe("a masked field that holds a total", () => {
  it("is no column and no key, beside the hashed and the open ones", async () => {
    const { read, ran, minted } = rowsOf({ value: "2" }, { masked: ["pii"] });
    const answer = await read("headcount");
    expect(answer.status).toBe("adds_up");
    expect(answer.rows?.columns.map(({ name, mask }) => [name, mask])).toEqual([
      ["staff_id", null],
      ["headcount", null],
      ["hired", "sha256"],
      ["email", "sha256"],
      ["badge", null],
    ]);
    expect(answer.rows?.hidden_columns).toContain("pay_total");
    expect(ran[1]?.aql).not.toContain("pay_total");
    expect(minted).toHaveLength(1);
    expect(await read("pay_levels")).toMatchObject({
      status: "none",
      reason: { code: "masked_key", tag: { name: "pii" } },
    });
  });

  it("gives no rows and no CSV where one comes in the clear after all", async () => {
    const { read, minted } = rowsOf(
      { value: "2" },
      { masked: ["pii"], clear: ["email"] },
    );
    expect(await read("headcount")).toMatchObject({
      status: "none",
      rows: null,
      reason: { code: "masked_value", tag: { name: "pii" } },
    });
    expect(minted).toEqual([]);
  });
});

it("names the one part a metric is worked out from, with its own value", async () => {
  const { read } = rowsOf({ value: "-1", part: "1" });
  expect(await read("refund")).toMatchObject({
    metric: { name: "refund" },
    value: "-1",
    parts: [{ name: "amount", label: "Lowest of amount", listed: true }],
    part: { name: "amount", label: "Lowest of amount", value: "1" },
    status: "summary",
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
