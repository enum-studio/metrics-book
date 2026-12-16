import { expect, expectTypeOf, test } from "vitest";
import type { QueryService } from "../services/query.js";
import type { EngineOptions, SemanticEngine } from "./engine.js";
import type { ValuesQueries } from "../services/metric-values.js";
import type { createOpsRuntime } from "../services/ops-runtime.js";
import {
  parseCompiledSql,
  parseQueryResult,
  parseStatusResult,
  validateQueryRows,
} from "./parse.js";

test("requires the project week start at every query entry point", () => {
  expectTypeOf<SemanticEngine>().toExtend<{ readonly weekStarts: string }>();
  expectTypeOf<QueryService>().toExtend<{ readonly weekStarts: string }>();
  expectTypeOf<EngineOptions>().toExtend<{ weekStarts: string }>();
  expectTypeOf<ValuesQueries>().toExtend<{
    weekStarts: string;
  }>();
  expectTypeOf<Parameters<typeof createOpsRuntime>[0]>().toExtend<{
    weekStarts: string;
  }>();
});

test("status reads server health separately from repository metadata", () => {
  const status = {
    repo: { id: "sample", logs: "/home/anfra/.anfra/repos/sample/anfra.log" },
    server: {
      state: "healthy",
      url: "http://[::]:7878",
      instance_id: "sample",
      version: "0.18.0",
      sidecars: { node: "ok", "canal-query": "ok" },
    },
  };
  expect(parseStatusResult(status, "core.status")).toEqual(status);
  expect(() =>
    parseStatusResult(
      { ...status, server: { state: "unknown" } },
      "core.status",
    ),
  ).toThrow();
});

function answer(
  value: string | null,
  semanticType = "date",
  arrowType = "timestamp",
) {
  return {
    sql: "select month",
    columns: [
      {
        name: "month",
        fieldName: "month",
        label: "Month",
        adhoc: false,
        isMeasure: false,
        semantic_type: semanticType,
        arrow_type: {
          type: arrowType,
          label: arrowType === "date" ? "date32" : "timestamp[us, tz=UTC]",
          unit: arrowType === "date" ? "DAY" : "MICROSECOND",
          timezone: "UTC",
        },
      },
    ],
    result: { fields: ["month"], records: [[value]] },
    has_more: false,
    timings: { steps: [], end_ms: 0 },
  };
}

test("date meaning validates both physical types without rewriting values or metadata", () => {
  for (const [value, arrow] of [
    ["2026-09-01", "date"],
    ["2026-09-01T00:00:00Z", "timestamp"],
    ["2026-09-01T00:00:00.000000", "timestamp"],
  ] as const) {
    const raw = answer(value, "date", arrow);
    expect(parseQueryResult(raw, "query")).toEqual(raw);
  }
  const datetime = answer("2026-09-01T03:04:05.123456Z", "datetime");
  expect(parseQueryResult(datetime, "query")).toEqual(datetime);
  expect(parseQueryResult(answer(null), "query").result.records).toEqual([
    [null],
  ]);
});

test.each([
  "2026-09-01T00:00:01Z",
  "2026-09-01T00:00:00.000001Z",
  "2026-02-30",
  "2026-09-01T00:00:00+00:00",
])("refuses a date value that is invalid or not a day's start: %s", (value) => {
  expect(() => parseQueryResult(answer(value), "query")).toThrow(
    "query.result.records[0][0]",
  );
});

test("validates a date by its field name when column metadata is reordered", () => {
  const raw = answer("2026-09-01T00:00:01Z");
  const dateColumn = raw.columns[0];
  if (dateColumn === undefined) throw new Error("Missing date column");
  raw.columns.unshift({
    ...dateColumn,
    name: "note",
    fieldName: "note",
    semantic_type: "text",
  });
  raw.result.fields = ["month", "note"];
  raw.result.records = [["2026-09-01T00:00:01Z", "2026-09-01"]];
  expect(() => parseQueryResult(raw, "query")).toThrow(
    "query.result.records[0][0]",
  );
});

test.each(["duplicate columns", "missing column", "short row", "wide row"])(
  "refuses %s before any cell can bypass validation",
  (shape) => {
    const raw = answer("2026-09-01");
    if (shape === "duplicate columns") raw.columns.push(...raw.columns);
    if (shape === "missing column") raw.result.fields = ["unmapped"];
    if (shape === "short row") raw.result.records = [[]];
    if (shape === "wide row") raw.result.records = [["2026-09-01", "extra"]];
    expect(() => parseQueryResult(raw, "query")).toThrow();
  },
);

test("reports an absolute row index when validating a later batch", () => {
  expect(() => {
    validateQueryRows(
      [{ name: "day", semantic_type: "date" }],
      { fields: ["day"], records: [["2026-02-30"]] },
      "stored CSV",
      500,
    );
  }).toThrow("stored CSV.result.records[500][0]");
});

test("a compile needs its SQL, and anfra 0.26's column transform is dropped", () => {
  const column = {
    name: "day",
    fieldName: "dates.calendar_date",
    label: "Day",
    adhoc: false,
    isMeasure: false,
    semantic_type: "date",
  };
  const answer = {
    sql: "select 1",
    columns: [{ ...column, transform: { kind: "date_trunc", grain: "month" } }],
  };
  expect(parseCompiledSql(answer, "core.query.compile")).toEqual({
    sql: "select 1",
    columns: [column],
  });
  // 0.26.0's OpenAPI lets a host strip the SQL; unproved columns never pass.
  expect(() =>
    parseCompiledSql({ columns: answer.columns }, "core.query.compile"),
  ).toThrow(/sql/);
});
