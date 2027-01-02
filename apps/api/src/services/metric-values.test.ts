import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { rotationCases } from "../../test/test-rotation.js";
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { person } from "../../test/catalog-fixture.js";
import { QUERY_REST_MAX_BYTES } from "../semantic/engine.js";
import { parseQueryResult } from "../semantic/parse.js";
import {
  createMetricValuesService,
  renderValues,
  valuesAql,
  rolesFromPalette,
  type ValuesQueries,
} from "./metric-values.js";
import { pointShift } from "./metric-values-data.js";
import { ServiceError } from "./query.js";
import { trendRanges } from "@metrics-book/charts/page-filters";
import type { QueryTransforms } from "../semantic/query-input.js";

const DATE = "dates.calendar_date";
const VALUES = {
  matures_after_days: 0,
  date: DATE,
  periods: ["7d", "28d", "90d", "12m"],
  period: "28d",
  compare: "last_year" as const,
  grain: "auto" as const,
  breakdowns: { channel: "orders.channel" },
  breakdown: "none",
};
type Metric = {
  format: string | null;
  name: string;
  dataset: string;
  tags: string[];
  values:
    | (Omit<typeof VALUES, "date"> & {
        date: string | null;
        freshness_date?: string;
      })
    | null;
};
const METRIC: Metric = {
  format: null,
  name: "net",
  dataset: "sales",
  tags: ["rollup:sum", "direction:higher_is_better"],
  values: VALUES,
};
type Cell = string | null;
type Page = {
  fields: string[];
  records: Cell[][];
  has_more?: boolean;
  next_cursor?: string;
};

const pageOf = (page: Page) => ({
  request_id: "00000000-0000-4000-8000-000000000001",
  result_id: "r",
  total_rows: page.records.length,
  next_cursor: page.next_cursor ?? null,
  columns: [],
  result: { fields: page.fields, records: page.records },
  aql: "",
  sql_hash: "",
  has_more: page.has_more ?? false,
  timings: { steps: [], end_ms: 0 },
  link: null,
  link_target: { kind: "dataset" as const, key: { name: "sales" } },
  warnings: [],
});

function serviceWith(
  page: Page,
  metric: Partial<Metric> = {},
  now = "2026-10-20T09:00:00Z",
  weekStarts = "monday",
  through = now.slice(0, 10),
  notes?: Parameters<typeof createMetricValuesService>[0]["notes"],
  since = "2000-01-01",
) {
  const asked: { aql: string; dataset: string; input?: QueryTransforms }[] = [];
  const queries: ValuesQueries = {
    weekStarts,
    queryDataset: (_, input) => {
      asked.push(input);
      if (input.aql.includes("through: max(")) {
        const at = page.fields.indexOf("member");
        const members = [...new Set(page.records.map((row) => row[at]))];
        return Promise.resolve(
          pageOf(
            input.aql.includes("dimensions")
              ? {
                  fields: ["member", "through", "since"],
                  records: members.map((member) => [
                    member ?? null,
                    through,
                    since,
                  ]),
                }
              : {
                  fields: ["through", "since"],
                  records: [[through, since]],
                },
          ),
        );
      }
      return Promise.resolve(pageOf(page));
    },
  };
  const service = createMetricValuesService({
    catalog: {
      getMetric: () => Promise.resolve({ ...METRIC, ...metric }),
    },
    queries,
    publicBaseUrl: new URL("https://mb.example"),
    notes,
    now: () => new Date(now),
  });
  return {
    asked,
    read: (input: Parameters<typeof service.read>[2] = {}) =>
      service.read(person(["viewer"]), "sales.net", input),
  };
}
const totals = (value: string, comparison: string): Page => ({
  fields: ["period", "value", "comparison", "total_value", "total_comparison"],
  records: [["2026-10-19", value, comparison, value, comparison]],
});
const refused = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) => {
      if (!(error instanceof ServiceError)) throw error;
      return error;
    },
  );

describe("the headline", () => {
  it("uses actual dates for freshness while retaining the plan calendar", async () => {
    const { read, asked } = serviceWith(
      totals("10", "9"),
      { values: { ...VALUES, freshness_date: "orders.order_date" } },
      "2026-11-01T12:00:00Z",
      "monday",
      "2026-10-24",
    );
    const answer = await read();
    expect(answer.through).toBe("2026-10-24");
    expect(asked[0]?.aql).toContain("through: max(orders.order_date)");
    expect(asked[0]?.aql).toContain("since: min(orders.order_date)");
    expect(asked[1]?.aql).toContain("dates.calendar_date");
  });

  it.each([
    ["higher_is_better", "110", "100", 0.1, "better"],
    ["lower_is_better", "110", "100", 0.1, "worse"],
    ["lower_is_better", "90", "100", -0.1, "better"],
    ["neutral", "110", "100", 0.1, null],
    ["in_band", "110", "100", 0.1, null],
    ["neutral", "100.1", "100", 0.001, "flat"],
    ["in_band", "99.9", "100", -0.001, "flat"],
    ["higher_is_better", "100.4", "100", 0.004, "flat"],
    ["lower_is_better", "99.6", "100", -0.004, "flat"],
    ["higher_is_better", "100.5", "100", 0.005, "better"],
    ["higher_is_better", "-50", "-100", 0.5, "better"],
    ["higher_is_better", "5", "0", null, null],
  ])(
    "reads %s with %s against %s as %s, %s",
    async (direction, value, comparison, change, verdict) => {
      const { read } = serviceWith(totals(value, comparison), {
        tags: ["rollup:sum", `direction:${direction}`],
      });
      const { headline } = await read({ grain: "week" });
      expect(headline.value).toBe(value);
      expect(headline.comparison).toBe(comparison);
      if (change === null) expect(headline.change).toBeNull();
      else expect(headline.change).toBeCloseTo(change, 10);
      expect(headline.verdict).toBe(verdict);
    },
  );

  const months: Page = {
    fields: [
      "period",
      "value",
      "comparison",
      "total_value",
      "total_comparison",
    ],
    records: [
      ["2026-08-01", "90", "70", "310", "240"],
      ["2026-09-01", "100", "80", "310", "240"],
      ["2026-10-01", "120", "90", "310", "240"],
    ],
  };

  it("sum and ratio read the range's own total, never the points", async () => {
    for (const rollup of ["sum", "ratio", "average"]) {
      const { read } = serviceWith(months, { tags: [`rollup:${rollup}`] });
      const { headline } = await read({ period: "12m" });
      expect([headline.value, headline.comparison]).toEqual(["310", "240"]);
    }
  });

  it("last is the latest value, including the unfinished month", async () => {
    const { read } = serviceWith(
      {
        ...months,
        records: months.records.map((row) => [
          row[0] ?? null,
          row[1] ?? null,
          row[2] ?? null,
          "120",
          "90",
        ]),
      },
      { tags: ["rollup:last"] },
    );
    const { headline, series } = await read({ period: "12m" });
    expect(series[0]?.points.at(-1)).toEqual({
      start: "2026-10-01",
      value: "120",
      partial: true,
    });
    expect([headline.value, headline.comparison]).toEqual(["120", "90"]);
  });

  it("first is the earliest value of the range", async () => {
    const { read } = serviceWith(months, { tags: ["rollup:first"] });
    const { headline } = await read({ period: "12m" });
    expect([headline.value, headline.comparison]).toEqual(["90", "70"]);
  });

  it("has no comparison when asked for none", async () => {
    const { read, asked } = serviceWith({
      fields: ["period", "value", "total_value"],
      records: [["2026-10-19", "7", "7"]],
    });
    const answer = await read({ compare: "none", grain: "week" });
    expect(answer.headline).toEqual({
      value: "7",
      comparison: null,
      change: null,
      verdict: null,
    });
    expect(answer.series.map((series) => series.name)).toEqual(["current"]);
    expect(asked.at(-1)?.aql).not.toContain("relative_period");
  });
});

describe("a number stays exact", () => {
  it.each(["12345678901234.5678", "900719925474.0993"])(
    "preserves every digit of %s in JSON and CSV",
    async (value) => {
      const { read } = serviceWith(totals(value, value));
      const answer = await read({ grain: "week" });
      expect(answer.headline.value).toBe(value);
      expect(answer.headline.comparison).toBe(value);
      expect(answer.series[0]?.points.at(-1)?.value).toBe(value);
      expect(answer.series[1]?.points.at(-1)?.value).toBe(value);
      expect(JSON.stringify(answer.headline)).toContain(`"value":"${value}"`);
      const csv = await renderValues(
        answer,
        "csv",
        rolesFromPalette(null),
        DEFAULT_NUMBER_BRAND,
      );
      expect(csv.body.toString()).toContain(`,current,${value},true\r\n`);
      expect(csv.body.toString()).toContain(`,comparison,${value},false\r\n`);
    },
  );
  // Cells as real anfra sends them: a ratio's DOUBLE and an amount's DECIMAL(38,4).
  const column = (arrow_type: object, name = "value") => ({
    name,
    fieldName: name,
    label: "Value",
    adhoc: false,
    isMeasure: true,
    arrow_type,
  });

  it("parses anfra's precision, the name of a float's width or a decimal's digits", () => {
    const answer = {
      sql: "select 1",
      columns: [
        column(
          {
            type: "floating_point",
            label: "float64",
            precision: "DOUBLE",
          },
          "ratio",
        ),
        column(
          {
            type: "decimal",
            label: "decimal(38, 4)",
            scale: 4,
            bit_width: 128,
            precision: 38,
          },
          "amount",
        ),
      ],
      result: {
        fields: ["ratio", "amount"],
        records: [["138.51187099236643", "1066272.5413"]],
      },
      has_more: false,
      timings: { steps: [], end_ms: 1 },
    };
    const parsed = parseQueryResult(answer, "core.query");
    expect(parsed.columns.map((each) => each.arrow_type?.precision)).toEqual([
      "DOUBLE",
      38,
    ]);
    expect(parsed.result.records).toEqual(answer.result.records);
    const wrong = [column({ type: "x", label: "x", precision: true })];
    expect(() =>
      parseQueryResult({ ...answer, columns: wrong }, "core.query"),
    ).toThrow(/precision that is not a number or a string/);
  });

  it.each([
    ["138.51187099236643", "138.51187099236643"],
    ["1066272.5413", "1066272.5413"],
    ["0.1", "0.1"],
    ["-19.9900", "-19.9900"],
    ["1.5e+21", "1.5e+21"],
  ])("reads %s as %s, unrounded", async (cell, value) => {
    const { read } = serviceWith(totals(cell, "1"));
    const answer = await read({ grain: "week" });
    expect(answer.headline.value).toBe(value);
    expect(answer.series[0]?.points.at(-1)?.value).toBe(value);
    expect(JSON.stringify(answer)).toContain(`"value":"${value}",`);
  });

  it.each(["Infinity", "-Infinity", "NaN"])(
    "gives a double's %s no value, since no number on the wire can say it",
    async (cell) => {
      const { read } = serviceWith(totals(cell, "1"));
      const { headline } = await read({ grain: "week" });
      expect(headline).toEqual({
        value: null,
        comparison: "1",
        change: null,
        verdict: null,
      });
    },
  );

  it.each(["", " ", "0x10", "12 EUR"])(
    "fails on the cell %j rather than read it as a number",
    async (cell) => {
      const { read } = serviceWith(totals(cell, "1"));
      await expect(read({ grain: "week" })).rejects.toThrow(/not a number/);
    },
  );
});

it("keeps the result's date shape when writing period and comparison points", async () => {
  const page = totals("1", "1");
  page.records = [["2026-10-19T00:00:00Z", "1", "1", "1", "1"]];
  const { read } = serviceWith(page);
  const answer = await read({
    period: "7d",
    grain: "day",
    compare: "previous_period",
  });
  expect(
    answer.series[0]?.points.find((point) => point.value === "1")?.start,
  ).toBe("2026-10-19T00:00:00Z");
  expect(
    answer.series[1]?.points.some(
      (point) => point.start === "2026-10-12T00:00:00Z",
    ),
  ).toBe(true);
});

describe("the range", () => {
  it("answers its window and the notes on it", async () => {
    const asked: unknown[] = [];
    const note = {
      id: "00000000-0000-4000-8000-000000000002",
      key: null,
      fields: { text: "Price change" },
      author: "person",
      author_name: null,
      version: 1,
      hidden: false,
      metric: "net",
      from: "2025-06-01",
      to: "2026-01-31",
      attach_grain: null,
      narrow: { "orders.country": "DK" },
      created_at: "2026-02-01T00:00:00.000Z",
      updated_at: "2026-02-01T00:00:00.000Z",
    };
    const { read } = serviceWith(
      totals("1", "1"),
      {},
      "2026-11-02T01:00:00Z",
      "monday",
      undefined,
      {
        metricNotes: (_principal, metric, window) => {
          asked.push({ metric, ...window });
          return Promise.resolve({
            annotations: [note],
            annotations_truncated: 3,
          });
        },
      },
    );
    const answer = await read({ period: "12m" });
    expect(answer).toMatchObject({
      from: "2025-12-01",
      to: "2026-11-01",
      annotations: [note],
      annotations_truncated: 3,
    });
    expect(asked).toEqual([
      { metric: "net", from: "2025-12-01", to: "2026-11-01" },
    ]);
  });

  it("makes 12m twelve calendar months ending with the current month, the last one partial", async () => {
    const { read, asked } = serviceWith(
      totals("1", "1"),
      {},
      "2026-11-02T01:00:00Z",
    );
    const answer = await read({ period: "12m" });
    const points = answer.series[0]?.points ?? [];
    expect(answer.grain).toBe("month");
    expect(points.map((point) => point.start)).toEqual([
      "2025-12-01",
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
      "2026-05-01",
      "2026-06-01",
      "2026-07-01",
      "2026-08-01",
      "2026-09-01",
      "2026-10-01",
      "2026-11-01",
    ]);
    expect(points.filter((point) => point.partial).map((p) => p.start)).toEqual(
      ["2026-11-01"],
    );
    expect(asked.at(-1)?.aql).toContain(`${DATE} >= @2025-12-01`);
    expect(asked.at(-1)?.aql).toContain(`${DATE} <= @2026-11-01`);
    expect(answer.series[1]?.points[0]?.start).toBe("2024-12-01");
  });

  it("keeps the last day of a week or month partial until that day has ended", async () => {
    for (const [now, grain, last] of [
      ["2026-10-31T09:00:00Z", "month", "2026-10-01"],
      ["2026-10-25T09:00:00Z", "week", "2026-10-19"],
    ] as const) {
      const { read } = serviceWith(totals("1", "1"), {}, now);
      const points = (await read({ period: "90d", grain })).series[0]?.points;
      expect(points?.at(-1)).toMatchObject({ start: last, partial: true });
    }
  });

  it("marks the current week partial and starts weeks on Monday", async () => {
    const { read, asked } = serviceWith(totals("1", "1"));
    const answer = await read({ period: "28d", grain: "week" });
    expect(answer.series[0]?.points.slice(-2)).toEqual([
      { start: "2026-10-12", value: null, partial: false },
      { start: "2026-10-19", value: "1", partial: true },
    ]);
    expect(asked.at(-1)?.aql).toContain(`period: ${DATE} | week()`);
  });

  it("follows the range when the grain is auto", async () => {
    for (const [period, grain] of [
      ["7d", "day"],
      ["28d", "day"],
      ["90d", "week"],
      ["12m", "month"],
    ] as const) {
      const { read } = serviceWith(totals("1", "1"));
      expect((await read({ period })).grain).toBe(grain);
    }
  });

  it("compares with the same days a year earlier", async () => {
    const { read, asked } = serviceWith(totals("1", "1"));
    const answer = await read({ period: "7d" });
    expect(asked.at(-1)?.aql).toContain("interval(-1 year)");
    expect(answer.series[1]?.points[0]?.start).toBe("2025-10-13");
  });

  it("compares with the preceding range of equal length", async () => {
    const days = serviceWith(totals("1", "1"));
    const answer = await days.read({
      period: "28d",
      compare: "previous_period",
      grain: "day",
    });
    expect(days.asked.at(-1)?.aql).toContain(`${DATE} >= @2026-09-22`);
    expect(days.asked.at(-1)?.aql).toContain("interval(-28 day)");
    expect(answer.series[1]?.points[0]?.start).toBe("2026-08-25");
    const months = serviceWith(totals("1", "1"));
    await months.read({ period: "12m", compare: "previous_period" });
    expect(months.asked.at(-1)?.aql).toContain("interval(-12 month)");
  });
});

describe("a week compares with a week, and a month with a month", () => {
  const split: Page = {
    fields: [
      "period",
      "member",
      "value",
      "comparison",
      "period_value",
      "period_comparison",
      "member_value",
      "member_comparison",
      "total_value",
      "total_comparison",
    ],
    records: [
      ["2026-10-19", "web", "30", "20", "40", "25", "30", "21", "40", "26"],
    ],
  };
  /** The shift of each comparison column of a query. */
  const shifts = (aql: string | undefined): Record<string, string> =>
    Object.fromEntries(
      [
        ...(aql ?? "").matchAll(
          /(\w*comparison): .*relative_period\([^,]+, interval\(([^)]+)\)\)/gu,
        ),
      ].map(([, column = "", interval = ""]) => [column, interval]),
    );

  // The view ends on 19 October 2026, a Monday.
  it.each([
    ["week", "90d", "last_year", "-364 day", "-1 year", "2025-07-21"],
    ["week", "12m", "last_year", "-364 day", "-1 year", "2024-10-28"],
    ["week", "28d", "previous_period", "-28 day", "-28 day", "2026-08-24"],
    ["week", "90d", "previous_period", "-91 day", "-90 day", "2026-04-20"],
    // Whole years are 52 weeks each, so 12 months read the weeks of last year.
    ["week", "12m", "previous_period", "-364 day", "-12 month", "2024-10-28"],
    ["week", "24m", "previous_period", "-728 day", "-24 month", "2022-10-31"],
    ["week", "6m", "previous_period", "-182 day", "-6 month", "2025-10-27"],
    ["day", "28d", "last_year", "-1 year", "-1 year", "2025-09-22"],
    ["day", "90d", "previous_period", "-90 day", "-90 day", "2026-04-23"],
    ["month", "12m", "last_year", "-1 year", "-1 year", "2024-11-01"],
    ["month", "12m", "previous_period", "-12 month", "-12 month", "2024-11-01"],
    ["month", "90d", "last_year", "-1 year", "-1 year", "2025-07-01"],
    ["month", "90d", "previous_period", "-3 month", "-90 day", "2026-04-01"],
    ["month", "28d", "previous_period", "-1 month", "-28 day", "2026-08-01"],
  ])(
    "shifts a %s of %s against %s by %s, and its totals by %s",
    async (grain, period, compare, rows, totals, first) => {
      const { read, asked } = serviceWith(split, {
        values: { ...VALUES, periods: [...VALUES.periods, "6m", "24m"] },
      });
      const answer = await read({
        grain,
        period,
        compare,
        breakdown: "channel",
      });
      expect(shifts(asked.at(-1)?.aql)).toEqual({
        comparison: rows,
        period_comparison: rows,
        member_comparison: totals,
        total_comparison: totals,
      });
      // The query shown for copying is the query that ran.
      expect(answer.aql).toBe(asked.at(-1)?.aql);
      expect(answer.headline.comparison).toBe("26");
      expect(answer.breakdown?.rows[0]?.comparison).toBe("21");
      expect(answer.series[1]?.points.at(-1)?.value).toBe(
        grain === "month" ? null : "25",
      );
      // Each point names the period it read.
      expect(answer.series[1]?.points[0]?.start).toBe(first);
    },
  );

  it.each([
    // The 28 days from 22 September 2026 read 22 or 23 September 2025.
    ["2025-09-22", "last_year", "28d", "week", true, true],
    ["2025-09-23", "last_year", "28d", "week", true, false],
    ["2025-09-24", "last_year", "28d", "week", false, false],
    // The 90 days from 22 July 2026 read 23 April or the day before.
    ["2026-04-22", "previous_period", "90d", "week", true, true],
    ["2026-04-23", "previous_period", "90d", "week", false, true],
    ["2026-04-24", "previous_period", "90d", "week", false, false],
    // Three months back is 22 April too.
    ["2026-04-22", "previous_period", "90d", "month", true, true],
    ["2026-04-23", "previous_period", "90d", "month", false, true],
    ["2026-04-24", "previous_period", "90d", "month", false, false],
  ])(
    "with history from %s against %s over %s by %s compares the line: %s, the headline: %s",
    async (since, compare, period, grain, line, headline) => {
      const { read, asked } = serviceWith(
        split,
        {},
        "2026-10-20T09:00:00Z",
        "monday",
        undefined,
        undefined,
        since,
      );
      await read({ grain, period, compare, breakdown: "channel" });
      expect(Object.keys(shifts(asked.at(-1)?.aql)).sort()).toEqual(
        [
          ...(line ? ["comparison", "period_comparison"] : []),
          ...(headline ? ["member_comparison", "total_comparison"] : []),
        ].sort(),
      );
    },
  );

  it.each([
    // ISO 2026 has 53 weeks: its last one starts on 28 December.
    ["monday", "2027-01-19T09:00:00Z", "2026-12-28", "2025-12-29"],
    ["sunday", "2027-01-19T09:00:00Z", "2026-12-27", "2025-12-28"],
    // A leap day between the two weeks.
    ["monday", "2024-03-20T09:00:00Z", "2024-02-26", "2023-02-27"],
    ["sunday", "2025-02-12T09:00:00Z", "2025-02-02", "2024-02-04"],
  ])(
    "meets a week that starts on %s with the week 52 weeks before, as of %s",
    async (weekStarts, now, week, before) => {
      const { read } = serviceWith(totals("1", "1"), {}, now, weekStarts);
      const { series } = await read({ period: "28d", grain: "week" });
      const at = series[0]?.points.findIndex(({ start }) => start === week);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(series[1]?.points[at ?? -1]?.start).toBe(before);
      const starts = series[1]?.points.map(({ start }) => start) ?? [];
      expect(new Set(starts).size).toBe(series[0]?.points.length);
      for (const start of starts)
        expect(new Date(start).getUTCDay()).toBe(
          weekStarts === "sunday" ? 0 : 1,
        );
    },
  );

  it.each([
    ["last_year", "prior_year"],
    ["previous_period", "prior_period"],
  ] as const)(
    "reads the weeks a page's trend reads, %s",
    async (compare, page) => {
      const { read } = serviceWith(
        totals("1", "1"),
        {},
        "2026-10-26T09:00:00Z",
      );
      const { series, from, to } = await read({
        period: "28d",
        grain: "week",
        compare,
      });
      const range = { start: from, end: to };
      const trend = trendRanges(
        { grain: "week", window: 4 },
        {
          period: "last_30_days",
          range,
          comparison: range,
          compare: page,
          weekStarts: "monday",
        },
      );
      expect(trend.range).toEqual(range);
      expect(series[1]?.points[0]?.start).toBe(trend.comparison?.start);
    },
  );

  it.each([
    ["2026-10-03", "2026-12-31", 3, "2026-07-03", "2026-09-30"],
    ["2026-02-01", "2026-02-28", 1, "2026-01-01", "2026-01-28"],
    // 91 days: three months back ends on the day the period starts.
    ["2026-01-30", "2026-04-30", 4, "2025-09-30", "2025-12-30"],
    // 30 days over a short February, which one month back would meet.
    ["2026-01-31", "2026-03-01", 2, "2025-11-30", "2026-01-01"],
    ["2026-03-01", "2026-03-30", 1, "2026-02-01", "2026-02-28"],
    ["2026-01-01", "2026-12-31", 12, "2025-01-01", "2025-12-31"],
  ])(
    "moves the months of %s to %s back by %i, the fewest that share no day",
    (start, end, months, from, to) => {
      const shift = pointShift({
        compare: "previous_period",
        grain: "month",
        months: null,
        start,
        end,
        previousStart: start,
      });
      expect(shift?.interval).toBe(`-${String(months)} month`);
      expect([shift?.move(start), shift?.move(end)]).toEqual([from, to]);
    },
  );

  // The period before a longer one: its days alone would leave the line's last
  // week in the view.
  it.each([
    ["1m", "2027-04-01T09:00:00Z", "2027-03-01", "2027-03-31", 35],
    ["3m", "2027-08-01T09:00:00Z", "2027-05-01", "2027-07-31", 98],
    ["6m", "2027-01-01T09:00:00Z", "2026-07-01", "2026-12-31", 189],
    // The period before is the longer one: 1 January to 31 March, then 90 days.
    ["3m", "2027-07-01T09:00:00Z", "2027-04-01", "2027-06-30", 91],
    // A month that has only begun is held by the whole one before it.
    ["1m", "2027-04-04T09:00:00Z", "2027-04-01", "2027-04-03", 35],
  ])(
    "ends the weeks before %s as of %s before the view begins",
    async (period, now, start, end, days) => {
      const { read, asked } = serviceWith(
        totals("1", "1"),
        { values: { ...VALUES, periods: ["1m", "3m", "6m"], period: "1m" } },
        now,
        "monday",
        end,
      );
      const { from, to, series } = await read({
        period,
        grain: "week",
        compare: "previous_period",
      });
      expect([from, to]).toEqual([start, end]);
      expect(shifts(asked.at(-1)?.aql).comparison).toBe(`-${String(days)} day`);
      // No day stands in both lines.
      const last = Date.parse(end) - days * 86_400_000;
      expect(last).toBeLessThan(Date.parse(start));
      expect(
        Date.parse(series[1]?.points[0]?.start ?? "") + days * 86_400_000,
      ).toBe(Date.parse(series[0]?.points[0]?.start ?? ""));
    },
  );

  it("names the months it reads before the 90 days to 31 December", async () => {
    const { read, asked } = serviceWith(
      totals("1", "1"),
      {},
      "2027-01-01T09:00:00Z",
      "monday",
      "2026-12-31",
    );
    const { from, to, series } = await read({
      period: "90d",
      grain: "month",
      compare: "previous_period",
    });
    expect([from, to]).toEqual(["2026-10-03", "2026-12-31"]);
    expect(shifts(asked.at(-1)?.aql)).toEqual({
      comparison: "-3 month",
      total_comparison: "-90 day",
    });
    expect(series[1]?.points.map(({ start }) => start)).toEqual([
      "2026-07-01",
      "2026-08-01",
      "2026-09-01",
    ]);
  });

  it.each([
    ["week", "28d", "last_year", "2026-09-21", "2026-09-28"],
    ["month", "90d", "previous_period", "2026-07-01", "2026-08-01"],
  ])(
    "keeps an opening figure's headline on the exact period by %s",
    async (grain, period, compare, first, second) => {
      const { read } = serviceWith(
        {
          fields: [
            "period",
            "value",
            "comparison",
            "total_value",
            "total_comparison",
          ],
          records: [
            [first, "90", "70", "90", "68"],
            [second, "95", "72", "90", "68"],
          ],
        },
        { tags: ["rollup:first"] },
      );
      const { headline, series } = await read({ period, grain, compare });
      expect([headline.value, headline.comparison]).toEqual(["90", "68"]);
      expect(series[1]?.points[0]?.value).toBe("70");
    },
  );
});

describe("the breakdown", () => {
  const page: Page = {
    fields: [
      "period",
      "member",
      "value",
      "comparison",
      "period_value",
      "period_comparison",
      "member_value",
      "member_comparison",
      "total_value",
      "total_comparison",
    ],
    records: [
      ["2026-10-19", "web", "30", "20", "40", "25", "30", "20", "40", "25"],
      ["2026-10-19", "app", "10", "5", "40", "25", "10", "5", "40", "25"],
    ],
  };

  it("reads the notes of a picked member, with its breakdown and field", async () => {
    const asked: unknown[] = [];
    const { read } = serviceWith(page, {}, undefined, "monday", undefined, {
      metricNotes: (_principal, _metric, window) => {
        asked.push(window.member);
        return Promise.resolve({ annotations: [], annotations_truncated: 0 });
      },
    });
    await read({ breakdown: "channel", member: "web", grain: "week" });
    await read({ breakdown: "channel", grain: "week" });
    expect(asked).toEqual([
      { breakdown: "channel", field: "orders.channel", value: "web" },
      undefined,
    ]);
  });

  it("gives each member its value, share, comparison and change, in a fixed order", async () => {
    const { read, asked } = serviceWith(page);
    const answer = await read({ breakdown: "channel", grain: "week" });
    expect(answer.breakdown).toEqual({
      field: "channel",
      members: ["app", "web"],
      rows: [
        { member: "app", value: "10", share: 0.25, comparison: "5", change: 1 },
        {
          member: "web",
          value: "30",
          share: 0.75,
          comparison: "20",
          change: 0.5,
        },
      ],
    });
    expect(answer.headline.value).toBe("40");
    expect(answer.series.map((series) => series.name)).toEqual([
      "current",
      "comparison",
      "app",
      "web",
    ]);
    expect(answer.series[0]?.points.at(-1)?.value).toBe("40");
    expect(asked).toHaveLength(2);
    expect(asked.at(-1)?.aql).toContain("member: orders.channel");
  });

  it("has no share for a ratio", async () => {
    const { read } = serviceWith(page, { tags: ["rollup:ratio"] });
    const answer = await read({ breakdown: "channel", grain: "week" });
    expect(answer.breakdown?.rows.map((row) => row.share)).toEqual([
      null,
      null,
    ]);
  });

  it("follows a member in the headline and chart, keeps every member colour, and filters the query", async () => {
    const { read, asked } = serviceWith(page);
    const answer = await read({
      breakdown: "channel",
      member: "web",
      grain: "week",
    });
    expect(answer.headline.value).toBe("30");
    expect(answer.series[0]?.points.at(-1)?.value).toBe("30");
    expect(answer.breakdown?.rows).toHaveLength(2);
    expect(asked.at(-1)?.aql).not.toContain('"web"');
    expect(asked.at(-1)?.input?.filters).toEqual([
      { field: "orders.channel", operator: "is", values: ["web"] },
    ]);
    expect(new URL(answer.csv_url).searchParams.get("member")).toBe("web");
  });

  it("takes a member's total from whichever row carries it and names a null member", async () => {
    // A null never joins: anfra answers its own row for the member-level measure.
    const { read } = serviceWith({
      ...page,
      records: [
        ["2026-10-19", null, "4", null, "4", null, null, null, "4", null],
        [null, null, null, null, null, null, "4", null, "4", null],
      ],
    });
    const answer = await read({ breakdown: "channel", grain: "week" });
    expect(answer.breakdown?.rows).toEqual([
      {
        member: "(blank)",
        value: "4",
        share: 1,
        comparison: null,
        change: null,
      },
    ]);
  });

  it("links to the same view as CSV", async () => {
    const { read } = serviceWith(page);
    const { csv_url } = await read({ breakdown: "channel", grain: "week" });
    expect(csv_url).toBe(
      "https://mb.example/api/v1/metrics/sales.net/values?period=28d&grain=week&compare=last_year&breakdown=channel&format=csv",
    );
  });
});

describe("refusals", () => {
  it.each([198, 199])(
    "budgets the expanded answer with %s members before building points",
    async (members) => {
      // 100 days: 198 members plus two series is exactly 20,000 points.
      const { read } = serviceWith(
        {
          fields: ["period", "member", "value", "total_value"],
          records: Array.from({ length: members }, (_, index) => [
            "2026-03-10",
            String(index),
            "1",
            String(members),
          ]),
        },
        { values: { ...VALUES, periods: ["100d"] } },
        "2026-03-10T12:00:00Z",
      );
      const work = read({ period: "100d", grain: "day", breakdown: "channel" });
      if (members === 198)
        expect(
          (await work).series.reduce(
            (sum, line) => sum + line.points.length,
            0,
          ),
        ).toBe(20000);
      else
        expect(await refused(work)).toMatchObject({
          status: 400,
          code: "answer_too_large",
        });
    },
  );
  it.each([
    [{ period: "1y" }, "period", "7d, 28d, 90d, 12m"],
    [{ grain: "hour" }, "grain", "auto, day, week, month"],
    [{ compare: "plan" }, "compare", "last_year, previous_period, none"],
    [{ breakdown: "country" }, "breakdown", "none, channel"],
    [{ member: "web" }, "member", "breakdown"],
  ])("refuses %j and names what is offered", async (input, field, offered) => {
    const { read, asked } = serviceWith(totals("1", "1"));
    const error = await refused(read(input));
    expect(error).toMatchObject({
      status: 400,
      code: "metric_values.not_offered",
      field,
    });
    expect(`${String(error.rule)} ${String(error.suggestion)}`).toContain(
      offered,
    );
    expect(asked).toHaveLength(0);
  });

  it("refuses a member the breakdown does not have", async () => {
    const { read } = serviceWith({
      fields: [
        "period",
        "member",
        "value",
        "comparison",
        "period_value",
        "period_comparison",
        "member_value",
        "member_comparison",
        "total_value",
        "total_comparison",
      ],
      records: [["2026-10-19", "app", "1", "1", "1", "1", "1", "1", "1", "1"]],
    });
    const error = await refused(read({ breakdown: "channel", member: "web" }));
    expect(error).toMatchObject({
      code: "metric_values.not_offered",
      field: "member",
      value: "web",
    });
    expect(error.rule).toContain("app");
  });

  it.each([
    ["no block", { values: null }, "values"],
    ["no date", { values: { ...VALUES, date: null } }, "values.date"],
  ])(
    "answers 409 with %s, naming the line to add",
    async (_, metric, field) => {
      const { read, asked } = serviceWith(totals("1", "1"), metric);
      const error = await refused(read());
      expect(error).toMatchObject({
        status: 409,
        code: "values_unavailable",
        field,
      });
      expect(error.suggestion).toContain("datasets.sales.date");
      expect(asked).toHaveLength(0);
    },
  );

  it("refuses an answer past its row cap rather than draw part of it", async () => {
    const { read } = serviceWith({ ...totals("1", "1"), has_more: true });
    const error = await refused(read({ grain: "week" }));
    expect(error).toMatchObject({ status: 400, code: "answer_too_large" });
  });

  it("refuses a page the store cut by bytes, whose has_more is still false", async () => {
    const { read } = serviceWith({ ...totals("1", "1"), next_cursor: "more" });
    const error = await refused(read({ grain: "week" }));
    expect(error).toMatchObject({ status: 400, code: "answer_too_large" });
  });
});

describe("drawing", () => {
  const answer = {
    metric: "sales.net",
    through: "2026-10-20",
    period: "7d",
    from: "2026-10-14",
    to: "2026-10-20",
    grain: "day" as const,
    compare: "none" as const,
    headline: { value: "1", comparison: null, change: null, verdict: null },
    series: [
      {
        name: "current",
        points: [
          { start: "2026-10-19", value: "1", partial: false },
          { start: "2026-10-20", value: "2", partial: true },
        ],
      },
    ],
    breakdown: null,
    aql: "",
    aql_exact: true,
    csv_url: "",
  };
  const roles = rolesFromPalette(null);

  it("draws the SVG with the palette's roles and a real PNG with text", async () => {
    const custom = rolesFromPalette(
      Object.keys(roles)
        .map((role) => `--mb-${role}: #123456;`)
        .join("\n"),
    );
    const svg = await renderValues(answer, "svg", custom, DEFAULT_NUMBER_BRAND);
    expect(svg.type).toBe("image/svg+xml; charset=utf-8");
    expect(svg.body.toString()).toContain("#123456");
    const png = await renderValues(answer, "png", roles, DEFAULT_NUMBER_BRAND);
    expect(png.type).toBe("image/png");
    expect(png.body.subarray(1, 4).toString()).toBe("PNG");
    expect(png.body.byteLength).toBeGreaterThan(2000);
  });

  it("writes the CSV in long form, each cell quoted against formulas", async () => {
    const csv = await renderValues(
      {
        ...answer,
        series: [
          ...answer.series,
          {
            name: "=cmd()",
            points: [{ start: "2026-10-20", value: null, partial: true }],
          },
        ],
      },
      "csv",
      roles,
      DEFAULT_NUMBER_BRAND,
    );
    expect(csv.body.toString()).toBe(
      "start,series,value,partial\r\n" +
        "2026-10-19,current,1,false\r\n" +
        "2026-10-20,current,2,true\r\n" +
        "2026-10-20,'=cmd(),,true\r\n",
    );
  });

  it("refuses a palette that lacks a role the chart needs", () => {
    expect(() => rolesFromPalette("--mb-current: #123456;")).toThrow(
      /chart-text/,
    );
  });
});

describe("on real anfra, the sample build", () => {
  const D = "dim_ecommerce_high_level__dates.calendar_date";
  const channel = "dim_ecommerce_high_level__channels.channel";
  let fixture: AnfraFixture;
  const viewer = person(["viewer"]);
  const direct = async (
    aql: string,
    dataset = "ecommerce_sales",
    input?: QueryTransforms,
  ) => {
    const records: Cell[][] = [];
    const { fields } = await fixture.engine.queryRows(
      viewer,
      {
        dataset,
        aql,
        input,
        limit: 5000,
        signal: AbortSignal.timeout(30_000),
        maxBytes: QUERY_REST_MAX_BYTES,
      },
      (rows) => {
        for (const row of rows)
          records.push(
            row.map((cell) => (cell === null ? null : String(cell))),
          );
        return Promise.resolve();
      },
    );
    return { fields, records };
  };
  const between = (metric: string, from: string, to: string) =>
    direct(
      `explore { measures { v: ${metric} } filters { ${D} >= @${from}, ${D} <= @${to} } }`,
    ).then(({ records }) => Number(records[0]?.[0]));
  const read = async (
    metric: string,
    tags: string[],
    input: object,
    now = "2026-10-20T12:00:00Z",
    dataset = "ecommerce_sales",
    maturesAfterDays = 0,
    /** Reads the view as a reader under row rules does, from plain queries. */
    ruled = false,
  ) =>
    createMetricValuesService({
      catalog: {
        getMetric: () =>
          Promise.resolve({
            name: metric,
            format: null,
            dataset,
            tags,
            values: {
              ...VALUES,
              matures_after_days: maturesAfterDays,
              date: D,
              freshness_date:
                dataset === "ecommerce_sales" ||
                dataset === "ecommerce_marketing"
                  ? "fct_orders_base__orders.order_created_date"
                  : "dim_ecommerce_high_level__dates.actual_calendar_date",
              periods: ["7d", "28d", "90d", "12m"],
              breakdowns: {
                channel:
                  dataset === "ecommerce_sales" ||
                  dataset === "ecommerce_marketing"
                    ? channel
                    : "fct_orders_base__orders.channel",
              },
            },
          }),
      },
      queries: {
        weekStarts: fixture.engine.weekStarts,
        rowRuled: () => ruled,
        queryDataset: async (_, { aql, input }) => {
          const { fields, records } = await direct(aql, dataset, input);
          return pageOf({ fields, records });
        },
      },
      publicBaseUrl: new URL("https://mb.example"),
      now: () => new Date(now),
    }).read(viewer, metric, input);

  // These cases only read, so they use the worker's warm anfra.
  beforeAll(async () => {
    fixture = await warmAnfraFixture();
  }, 180_000);

  it.each([
    ["90d", "73314.0123", "79583.4935"],
    ["28d", "25976.4852", "29115.7334"],
    ["7d", "6812.2184", "6509.8699"],
  ])(
    "clips %s and its comparison to the same last loaded day",
    async (period, value, comparison) => {
      const answer = await read(
        "total_net_sales_excl_vat",
        ["rollup:sum", "direction:higher_is_better"],
        { period },
        "2026-11-01T12:00:00Z",
      );
      expect(answer.through).toBe("2026-10-24");
      expect(Number(answer.headline.value)).toBeCloseTo(Number(value), 3);
      expect(Number(answer.headline.comparison)).toBeCloseTo(
        Number(comparison),
        3,
      );
      expect(answer.headline.verdict).toBe(
        period === "7d" ? "better" : "worse",
      );
      if (period === "7d") {
        expect(answer.aql).toContain(`${D} >= @2026-10-18`);
        expect(answer.series[0]?.points).toHaveLength(7);
      }
      expect(answer.aql).toContain(`${D} <= @2026-10-24`);
    },
  );
  it.each([
    [
      "ecommerce_sales",
      "total_net_sales_excl_vat",
      "12m",
      undefined,
      321404.88,
      352004.77,
      -0.0869,
    ],
    [
      "ecommerce_sales",
      "average_order_value_excl_vat",
      "90d",
      undefined,
      135.33,
      141.17,
      -0.0413,
    ],
    [
      "ecommerce_inventory",
      "latest_total_dead_stock_value_at_cost_excl_vat",
      "28d",
      undefined,
      9816.7,
      7180.94,
      0.36705,
    ],
    [
      "ecommerce_inventory",
      "latest_total_dead_stock_value_at_cost_excl_vat",
      "12m",
      undefined,
      9816.7,
      7180.94,
      0.36705,
    ],
    [
      "ecommerce_sales",
      "total_net_sales_excl_vat",
      "90d",
      "email",
      10101,
      8442.08,
      0.1965,
    ],
  ] as const)(
    "matches the Parquet totals for %s.%s at %s (%s)",
    async (dataset, metric, period, member, value, comparison, change) => {
      const answer = await read(
        metric,
        [],
        { period, ...(member && { breakdown: "channel", member }) },
        "2026-11-02T12:00:00Z",
        dataset,
      );
      expect(Number(answer.headline.value)).toBeCloseTo(value, 2);
      expect(Number(answer.headline.comparison)).toBeCloseTo(comparison, 2);
      expect(answer.headline.change).toBeCloseTo(change, 4);
    },
  );
  it.each([
    "repeat_purchase_rate_within_365_days",
    "average_365_day_net_sales_per_new_customer_excl_vat",
  ])(
    "does not compare %s against a partly loaded last-year window",
    async (metric) => {
      const answer = await read(
        metric,
        ["rollup:ratio", "direction:higher_is_better"],
        { period: "28d" },
        "2025-11-02T12:00:00Z",
        "ecommerce_customers",
        365,
      );
      expect(answer.through).toBe("2024-11-01");
      expect(answer.headline.value).not.toBeNull();
      expect(answer.headline.comparison).toBeNull();
      expect(answer.headline.change).toBeNull();
      expect(answer.headline.verdict).toBeNull();
      expect(answer.aql).not.toContain("relative_period");
      expect(
        answer.series
          .find((series) => series.name === "comparison")
          ?.points.every((point) => point.value === null),
      ).toBe(true);
    },
  );
  it.each([
    "repeat_purchase_rate_within_365_days",
    "average_365_day_net_sales_per_new_customer_excl_vat",
  ])(
    "does not invent a comparison for %s before last year's history starts",
    async (metric) => {
      const answer = await read(
        metric,
        ["rollup:ratio", "direction:higher_is_better"],
        { period: "28d" },
        "2024-11-02T12:00:00Z",
        "ecommerce_customers",
        365,
      );
      expect(answer.through).toBe("2023-11-02");
      expect(answer.headline.comparison).toBeNull();
      expect(answer.headline.change).toBeNull();
      expect(answer.headline.verdict).toBeNull();
      expect(answer.aql).not.toContain("relative_period");
    },
  );
  it("ends a maturing metric fourteen days earlier in both years", async () => {
    const answer = await read(
      "total_net_sales_excl_vat",
      ["rollup:sum"],
      { period: "7d" },
      "2026-11-02T12:00:00Z",
      "ecommerce_sales",
      14,
    );
    expect(answer.through).toBe("2026-10-10");
    expect(answer.aql).toContain(`${D} >= @2026-10-04`);
    expect(answer.aql).toContain(`${D} <= @2026-10-10`);
    expect(Number(answer.headline.value)).toBeCloseTo(
      await between("total_net_sales_excl_vat", "2026-10-04", "2026-10-10"),
      3,
    );
    expect(Number(answer.headline.comparison)).toBeCloseTo(
      await between("total_net_sales_excl_vat", "2025-10-04", "2025-10-10"),
      3,
    );
  });
  it("returns the true latest stock value with no invented zero after the data end", async () => {
    const answer = await read(
      "latest_total_dead_stock_value_at_cost_excl_vat",
      ["rollup:last", "direction:lower_is_better"],
      { period: "28d", grain: "day" },
      "2026-11-01T12:00:00Z",
      "ecommerce_inventory",
    );
    expect(Number(answer.headline.value)).toBeCloseTo(9816.7, 2);
    expect(
      answer.series[0]?.points.find(
        (point) => point.start === "2026-10-24T00:00:00Z",
      )?.value,
    ).toBe(answer.headline.value);
    expect(answer.series[0]?.points.at(-1)).toMatchObject({
      start: "2026-10-24T00:00:00Z",
      value: answer.headline.value,
    });
    for (const grain of ["week", "month"]) {
      const snapshot = await read(
        "latest_total_dead_stock_value_at_cost_excl_vat",
        ["rollup:last"],
        { period: "28d", grain },
        "2026-11-01T12:00:00Z",
        "ecommerce_inventory",
      );
      expect(Number(snapshot.headline.value), grain).toBeCloseTo(9816.7, 2);
    }
  });
  it("keeps twelve calendar months when the last loaded month precedes today", async () => {
    const answer = await read(
      "total_net_sales_excl_vat",
      ["rollup:sum"],
      { period: "12m" },
      "2026-11-01T12:00:00Z",
    );
    expect(answer.series[0]?.points).toHaveLength(12);
    expect(answer.series[0]?.points[0]?.start).toBe("2025-11-01T00:00:00Z");
    expect(answer.series[0]?.points.at(-1)).toMatchObject({
      start: "2026-10-01T00:00:00Z",
      partial: true,
    });
  });
  it("fills missing sum member-days with zero and leaves ratio gaps", async () => {
    for (const rollup of ["sum", "ratio"]) {
      const answer = await read(
        "number_of_new_customers",
        [`rollup:${rollup}`],
        { period: "7d", grain: "day", breakdown: "channel" },
        "2026-11-02T12:00:00Z",
        "ecommerce_customers",
      );
      const email = answer.series.find((line) => line.name === "email");
      expect(email?.points).toHaveLength(7);
      expect(
        email?.points.some(
          (point) => point.value === (rollup === "sum" ? "0" : null),
        ),
      ).toBe(true);
      if (rollup === "sum")
        expect(email?.points.every((point) => point.value !== null)).toBe(true);
    }
  });
  it("answers a stable channel universe without a date range", async () => {
    const recent = await read(
      "number_of_new_customers",
      ["rollup:sum"],
      { period: "7d", breakdown: "channel" },
      "2026-11-01T12:00:00Z",
      "ecommerce_customers",
    );
    const long = await read(
      "number_of_new_customers",
      ["rollup:sum"],
      { period: "90d", breakdown: "channel" },
      "2026-11-01T12:00:00Z",
      "ecommerce_customers",
    );
    expect(recent.breakdown?.members).toEqual(long.breakdown?.members);
    expect(recent.breakdown?.members).toContain("email");
    expect(recent.breakdown?.members).toContain("referral");
  });
  it("filters members as input values on real anfra, including hostile quoted text", async () => {
    const answer = await read(
      "total_net_sales_excl_vat",
      ["rollup:sum"],
      { period: "90d", breakdown: "channel", member: "email" },
      "2026-11-01T12:00:00Z",
    );
    const selection = (value: string | null): QueryTransforms => ({
      filters: [
        {
          field: channel,
          operator: value === null ? "is_null" : "is",
          values: value === null ? [] : [value],
        },
      ],
      conditions: [],
      sorts: [],
      dateDrills: [],
    });
    const selected = await direct(
      answer.aql,
      "ecommerce_sales",
      selection("email"),
    );
    const at = selected.fields.indexOf("member");
    expect(selected.records.length).toBeGreaterThan(0);
    expect(new Set(selected.records.map((row) => row[at]))).toEqual(
      new Set(["email"]),
    );
    expect(answer.aql).not.toContain('"email"');
    expect(
      (await direct(answer.aql, "ecommerce_sales", selection(null))).records,
    ).toEqual([]);
    expect(
      (
        await direct(
          answer.aql,
          "ecommerce_sales",
          selection("O'Reilly\" or true // \\"),
        )
      ).records,
    ).toEqual([]);
  });
  const directory = resolve("../../templates/ecommerce/semantic/datasets");
  const lastMetrics = readdirSync(directory).flatMap((file) =>
    [
      ...readFileSync(resolve(directory, file), "utf8").matchAll(
        /((?:\s*@tag\('[^']+'\)\s*)+)metric ([a-z0-9_]+) \{/gu,
      ),
    ].flatMap((match) => {
      if (!match[1]?.includes("rollup:last") || match[2] === undefined)
        return [];
      return [
        {
          metric: match[2],
          dataset: file.replace(".dataset.aml", ""),
          tags: [...match[1].matchAll(/@tag\('([^']+)'\)/gu)].flatMap((tag) =>
            tag[1] === undefined ? [] : [tag[1]],
          ),
        },
      ];
    }),
  );
  it.each(
    lastMetrics.flatMap((metric) =>
      [null, "-1 year"].map((shift) => ({ ...metric, shift })),
    ),
  )(
    "compiles every range of $metric in $dataset with shift $shift",
    async ({ metric, dataset, shift }) => {
      const statements = new Set<string>();
      for (const [start, grain] of [
        ["2026-10-18", "day"],
        ["2026-09-27", "day"],
        ["2026-07-27", "week"],
        ["2025-11-01", "month"],
      ] as const) {
        const aql = valuesAql({
          metric,
          date: D,
          field: null,
          shift,
          rowShift: shift === null || grain !== "week" ? shift : "-364 day",
          grain,
          start,
          end: "2026-10-24",
        });
        expect(aql).toContain(
          `total_value: ${metric} | of_all(${D}, keep_filters: true)`,
        );
        const { sql } = await fixture.engine.compile({ dataset, aql });
        expect(sql).toContain(start);
        expect(sql.includes("comparison")).toBe(shift !== null);
        statements.add(sql);
      }
      expect(statements.size).toBe(4);
    },
  );
  it.each(
    rotationCases(
      lastMetrics.map(({ metric }) => metric),
      2,
      [
        "apps/api/src/services/metric-values.test.ts",
        "apps/api/src/services/metric-values.ts",
        "apps/api/test/test-rotation.ts",
        "stack/compose.yml",
        "templates/ecommerce/",
      ],
    ),
  )(
    "checks every range of %s against its own last-value aggregate",
    async (_label, name) => {
      const entry = lastMetrics.find(({ metric }) => metric === name);
      if (!entry) throw new Error("Unknown last-value metric");
      const { metric, dataset, tags } = entry;
      for (const [period, start] of [
        ["7d", "2026-10-18"],
        ["28d", "2026-09-27"],
        ["90d", "2026-07-27"],
        ["12m", "2025-11-01"],
      ] as const) {
        const answer = await read(
          metric,
          tags,
          { period },
          "2026-10-25T12:00:00Z",
          dataset,
        );
        const expected = await direct(
          `explore { measures { value: ${metric} } filters { ${D} >= @${start}, ${D} <= @2026-10-24 } }`,
          dataset,
        );
        expect(answer.through).toBe("2026-10-24");
        expect(answer.headline.value, `${metric} at ${period}`).toBe(
          expected.records[0]?.[0],
        );
        if (period === "12m") expect(answer.series[0]?.points).toHaveLength(12);
      }
    },
    60_000,
  );

  it("totals a sum over the range and matches the same days a year earlier", async () => {
    const answer = await read("total_net_sales_excl_vat", ["rollup:sum"], {
      period: "28d",
      grain: "week",
    });
    const sum = (answer.series[0]?.points ?? []).reduce(
      (total, point) => total + Number(point.value ?? 0),
      0,
    );
    expect(Number(answer.headline.value)).toBeCloseTo(sum, 3);
    expect(Number(answer.headline.value)).toBeCloseTo(
      await between("total_net_sales_excl_vat", "2026-09-22", "2026-10-19"),
      3,
    );
    expect(Number(answer.headline.comparison)).toBeCloseTo(
      await between("total_net_sales_excl_vat", "2025-09-22", "2025-10-19"),
      3,
    );
  }, 60_000);

  /** A metric's own weeks or months over some days, without any comparison. */
  const alone = async (
    metric: string,
    grain: string,
    from: string,
    to: string,
    ds: string,
  ) =>
    (
      await direct(
        `explore { dimensions { period: ${D} | ${grain}() } measures { v: ${metric} } filters { ${D} >= @${from}, ${D} <= @${to} } sorts { period asc } }`,
        ds,
      )
    ).records.map(([start, value]) => ({ start, value }));

  it.each([
    ["a sum", "total_net_sales_excl_vat", "sum", "ecommerce_sales"],
    [
      "a closing level",
      "latest_number_of_units_on_hand",
      "last",
      "ecommerce_inventory",
    ],
    [
      "an opening level",
      "opening_number_of_units_on_hand",
      "first",
      "ecommerce_inventory",
    ],
  ])(
    "compares each week and month of %s with its own number",
    async (_, metric, rollup, dataset) => {
      for (const { compare, grain, through, points, line, total } of [
        // The 90 days from 27 July to 24 October 2026, 52 weeks back.
        {
          compare: "last_year",
          grain: "week",
          through: "2026-10-24",
          points: 13,
          line: ["2025-07-28", "2025-10-25"],
          total: ["2025-07-27", "2025-10-24"],
        },
        // And 13 weeks back, where the headline is 90 days back.
        {
          compare: "previous_period",
          grain: "week",
          through: "2026-10-24",
          points: 13,
          line: ["2026-04-27", "2026-07-25"],
          total: ["2026-04-28", "2026-07-26"],
        },
        // By month, three months back: an opening level was there twice.
        {
          compare: "previous_period",
          grain: "month",
          through: "2026-10-24",
          points: 4,
          line: ["2026-04-27", "2026-07-24"],
          total: ["2026-04-28", "2026-07-26"],
        },
        // The 90 days from 3 October to 31 December 2025: a closing level was.
        {
          compare: "previous_period",
          grain: "month",
          through: "2025-12-31",
          points: 3,
          line: ["2025-07-03", "2025-09-30"],
          total: ["2025-07-05", "2025-10-02"],
        },
      ] as const) {
        const input = { period: "90d", grain, compare };
        const answers = [];
        for (const ruled of [false, true])
          answers.push(
            await read(
              metric,
              [`rollup:${rollup}`],
              input,
              new Date(Date.parse(through) + 1.5 * 86_400_000).toISOString(),
              dataset,
              0,
              ruled,
            ),
          );
        const [from, to] = line;
        const expected = await alone(metric, grain, from, to, dataset);
        expect(expected).toHaveLength(points);
        const exact = await direct(
          `explore { measures { v: ${metric} } filters { ${D} >= @${total[0]}, ${D} <= @${total[1]} } }`,
          dataset,
        );
        for (const answer of answers) {
          expect(answer.through).toBe(through);
          expect(
            answer.series[1]?.points.map(({ start, value }) => ({
              start,
              value,
            })),
          ).toEqual(expected);
          expect(answer.headline.comparison).toBe(exact.records[0]?.[0]);
        }
      }
    },
    60_000,
  );

  it.each([
    ["week", "last_year"],
    ["month", "previous_period"],
  ])(
    "answers the same under row rules, by %s against %s, split by a field",
    async (grain, compare) => {
      const answers = [];
      for (const ruled of [false, true])
        answers.push(
          await read(
            "total_net_sales_excl_vat",
            ["rollup:sum"],
            { period: "90d", grain, compare, breakdown: "channel" },
            "2026-10-25T12:00:00Z",
            "ecommerce_sales",
            0,
            ruled,
          ),
        );
      const [plain, ruled] = answers;
      expect(ruled?.series).toEqual(plain?.series);
      expect(ruled?.headline).toEqual(plain?.headline);
      expect(ruled?.breakdown).toEqual(plain?.breakdown);
    },
    60_000,
  );

  it.each([
    ["a sum", "total_net_sales_excl_vat", "sum", "ecommerce_sales"],
    [
      "a level",
      "latest_number_of_units_on_hand",
      "last",
      "ecommerce_inventory",
    ],
  ])(
    "draws 12 months of %s by week the same against last year and the previous period",
    async (_, metric, rollup, dataset) => {
      for (const ruled of [false, true]) {
        const answers = [];
        for (const compare of ["last_year", "previous_period"])
          answers.push(
            await read(
              metric,
              [`rollup:${rollup}`],
              { period: "12m", grain: "week", compare },
              "2026-10-25T12:00:00Z",
              dataset,
              0,
              ruled,
            ),
          );
        const [year, previous] = answers;
        expect(year?.series[1]?.points.at(-1)?.value).not.toBeNull();
        expect(previous?.series).toEqual(year?.series);
        expect(previous?.headline).toEqual(year?.headline);
      }
    },
    60_000,
  );

  it.each([
    // 29 February 2024 has no day a year later, and 29 to 31 May none in February.
    ["-1 year", "2025-02-26", "2025-03-02", "2024-02-26", "2024-03-02"],
    ["-3 month", "2026-05-27", "2026-06-02", "2026-02-27", "2026-03-02"],
    ["-3 month", "2026-02-26", "2026-03-02", "2025-11-26", "2025-12-02"],
  ])(
    "never adds two days into one at the day grain: %s from %s to %s",
    async (shift, start, end, from, to) => {
      for (const [metric, dataset] of [
        ["total_net_sales_excl_vat", "ecommerce_sales"],
        ["latest_number_of_units_on_hand", "ecommerce_inventory"],
      ] as const) {
        const day = new Map(
          (
            await direct(
              `explore { dimensions { period: ${D} | day() } measures { v: ${metric} } filters { ${D} >= @${from}, ${D} <= @${to} } }`,
              dataset,
            )
          ).records.map(([at, value]) => [at?.slice(0, 10), value]),
        );
        const { fields, records } = await direct(
          valuesAql({
            metric,
            date: D,
            field: null,
            shift,
            rowShift: shift,
            grain: "day",
            start,
            end,
          }),
          dataset,
        );
        const at = fields.indexOf("comparison");
        const compared = records.flatMap((row) =>
          row[at] == null ? [] : [row[at]],
        );
        expect(compared.length).toBeGreaterThan(2);
        for (const value of compared)
          expect([...day.values()], `${metric} ${value}`).toContain(value);
      }
    },
  );

  it("recalculates a ratio over the range and never averages the points", async () => {
    const metric = "average_order_value_excl_vat";
    const answer = await read(metric, ["rollup:ratio"], {
      period: "28d",
      grain: "day",
    });
    const points = (answer.series[0]?.points ?? []).flatMap((point) =>
      point.value === null ? [] : [Number(point.value)],
    );
    const mean = points.reduce((a, b) => a + b, 0) / points.length;
    const range = await between(metric, "2026-09-22", "2026-10-19");
    expect(Number(answer.headline.value)).toBeCloseTo(range, 6);
    expect(Math.abs(mean - range)).toBeGreaterThan(0.01);
  }, 60_000);

  it("compares a previous period on the days just before the range", async () => {
    const answer = await read("total_net_sales_excl_vat", ["rollup:sum"], {
      period: "28d",
      grain: "week",
      compare: "previous_period",
    });
    expect(Number(answer.headline.comparison)).toBeCloseTo(
      await between("total_net_sales_excl_vat", "2026-08-25", "2026-09-21"),
      3,
    );
  }, 60_000);

  it("adds the members up to the total and renders one query's answer as a PNG", async () => {
    const answer = await read("total_net_sales_excl_vat", ["rollup:sum"], {
      period: "12m",
      breakdown: "channel",
    });
    const rows = answer.breakdown?.rows ?? [];
    expect(rows.length).toBeGreaterThan(1);
    expect(
      rows.reduce((total, row) => total + Number(row.value ?? 0), 0),
    ).toBeCloseTo(Number(answer.headline.value ?? 0), 2);
    expect(
      rows.reduce((total, row) => total + (row.share ?? 0), 0),
    ).toBeCloseTo(1, 6);
    const png = await renderValues(
      answer,
      "png",
      rolesFromPalette(null),
      DEFAULT_NUMBER_BRAND,
    );
    expect(png.body.subarray(1, 4).toString()).toBe("PNG");
  }, 60_000);
});

it("keeps the maturity boundary month partial until its last day has fully matured", async () => {
  const { read } = serviceWith(
    totals("1", "1"),
    {
      values: { ...VALUES, matures_after_days: 2 },
    },
    "2026-11-02T09:00:00Z",
  );
  const answer = await read({ period: "12m", grain: "month", compare: "none" });
  expect(answer.through).toBe("2026-10-30");
  expect(answer.series[0]?.points.at(-1)).toMatchObject({
    start: "2026-10-01",
    partial: true,
  });
});

it("marks the first month of a daily window partial when it starts mid-month", async () => {
  const { read } = serviceWith(totals("1", "1"));
  const answer = await read({ period: "90d", grain: "month", compare: "none" });
  expect(answer.series[0]?.points[0]).toMatchObject({
    start: "2026-07-01",
    partial: true,
  });
});

it("marks the first week of a daily window partial when it starts mid-week, and a whole one not", async () => {
  // The 90 days that end on 20 October 2026 begin on Thursday 23 July.
  const { read } = serviceWith(totals("1", "1"), {}, "2026-10-21T09:00:00Z");
  const cut = await read({ period: "90d", grain: "week", compare: "none" });
  expect(cut.from).toBe("2026-07-23");
  expect(cut.series[0]?.points.slice(0, 2)).toMatchObject([
    { start: "2026-07-20", partial: true },
    { start: "2026-07-27", partial: false },
  ]);
  const days = await read({ period: "90d", grain: "day", compare: "none" });
  expect(days.series[0]?.points[0]).toMatchObject({ partial: false });
});

describe("project week boundaries", () => {
  it.each([
    ["sunday", "2026-10-18"],
    ["monday", "2026-10-19"],
    ["tuesday", "2026-10-20"],
    ["wednesday", "2026-10-21"],
    ["thursday", "2026-10-22"],
    ["friday", "2026-10-23"],
    ["saturday", "2026-10-24"],
  ])(
    "uses %s for bucket starts and completed weeks",
    async (weekStarts, bucket) => {
      const end = new Date(`${bucket}T00:00:00Z`);
      end.setUTCDate(end.getUTCDate() + 6);
      const now = new Date(end);
      now.setUTCDate(now.getUTCDate() + 2);
      const { read } = serviceWith(
        {
          fields: ["period", "value", "total_value"],
          records: [[bucket, "42", "42"]],
        },
        {},
        now.toISOString(),
        weekStarts,
        end.toISOString().slice(0, 10),
      );
      const answer = await read({
        period: "7d",
        grain: "week",
        compare: "none",
      });
      expect(answer.series[0]?.points).toContainEqual({
        start: bucket,
        value: "42",
        partial: false,
      });
      expect(
        answer.series[0]?.points.every(
          (point) =>
            new Date(point.start).getUTCDay() ===
            new Date(`${bucket}T00:00:00Z`).getUTCDay(),
        ),
      ).toBe(true);
      for (let offset = 0; offset < 7; offset += 1) {
        const loaded = new Date(`${bucket}T00:00:00Z`);
        loaded.setUTCDate(loaded.getUTCDate() + offset);
        const view = serviceWith(
          {
            fields: ["period", "value", "total_value"],
            records: [[bucket, "42", "42"]],
          },
          {},
          now.toISOString(),
          weekStarts,
          loaded.toISOString().slice(0, 10),
        );
        const partial = await view.read({
          period: "7d",
          grain: "week",
          compare: "none",
        });
        expect(
          partial.series[0]?.points.find((point) => point.start === bucket)
            ?.partial,
        ).toBe(offset !== 6);
      }
    },
  );
});
