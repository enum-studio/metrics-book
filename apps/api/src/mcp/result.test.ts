import { expect, test } from "vitest";
import { successfulToolResult } from "./result.js";

test("MCP text reads a semantic date at month grain without changing structured rows", () => {
  const raw = {
    columns: [
      { name: "period", semantic_type: "date" },
      { name: "instant", semantic_type: "datetime" },
    ],
    result: {
      fields: ["period", "instant"],
      records: [["2026-09-01T00:00:00Z", "2026-09-01T00:00:00Z"]],
    },
  };
  const answer = successfulToolResult(raw, { period: "month" });
  expect(answer.structuredContent).toEqual(raw);
  expect(answer.content).toEqual([
    {
      type: "text",
      text: JSON.stringify({
        ...raw,
        result: {
          ...raw.result,
          records: [["2026-09", "2026-09-01T00:00:00Z"]],
        },
      }),
    },
  ]);
});

test("MCP gets a date column's month grain from query context, not its string", () => {
  const result = successfulToolResult({
    aql: "explore { dimensions { period: dates.day | month(), daily: dates.day | day() } filters { dates.day | year() == @2026-01-01 } }",
    columns: [
      {
        name: "period",
        modelId: "dates",
        fieldName: "day",
        semantic_type: "date",
      },
      {
        name: "daily",
        modelId: "dates",
        fieldName: "day",
        semantic_type: "date",
      },
    ],
    result: {
      fields: ["period", "daily"],
      records: [["2026-09-01T00:00:00Z", "2026-09-01T00:00:00Z"]],
    },
  });
  const text = result.content[0];
  if (text?.type !== "text") throw new Error("MCP did not answer text");
  expect(text.text).toContain('[["2026-09","2026-09-01"]]');
});

test("MCP resolves semantic dates by field name rather than column order", () => {
  const raw = {
    columns: [
      { name: "instant", semantic_type: "datetime" },
      { name: "period", semantic_type: "date", date_grain: "month" },
    ],
    result: {
      fields: ["period", "instant"],
      records: [["2026-09-01T00:00:00Z", "2026-09-01T00:00:00Z"]],
    },
  };
  expect(successfulToolResult(raw).content).toEqual([
    {
      type: "text",
      text: JSON.stringify({
        ...raw,
        result: {
          ...raw.result,
          records: [["2026-09", "2026-09-01T00:00:00Z"]],
        },
      }),
    },
  ]);
});
