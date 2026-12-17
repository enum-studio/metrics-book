import { expect, it } from "vitest";
import { parseLine } from "../../page-read";
import { waterfallScalar } from "./data";

it("distinguishes empty movements from malformed, paged or masked scalar answers", () => {
  function read(records: unknown[][], extra: object = {}, fields = ["value"]) {
    const line = parseLine(
      JSON.stringify({
        block: "0.0",
        part: "waterfall:current:0:0",
        answer: {
          result_id: "result",
          next_cursor: null,
          has_more: false,
          total_rows: records.length,
          columns: [{ name: "value", semantic_type: "number" }],
          result: { fields, records },
          ...extra,
        },
      }),
    );
    if (line.kind !== "answer") throw new Error("Missing test answer");
    return waterfallScalar(line.answer);
  }
  expect(read([])).toBeNull();
  expect(read([[null]])).toBeNull();
  expect(read([["0"]])).toBe("0");
  expect(read([["-3.75"]])).toBe("-3.75");
  expect(read([["1000000000000000.01"]])).toBe("1000000000000000.01");
  expect(read([["1e-100000000"]])).toBeUndefined();
  for (const records of [[[]], [[""]], [["1e999"]], [[true]], [[42], [27]]]) {
    expect(read(records)).toBeUndefined();
  }
  expect(read([], {}, ["other"])).toBeUndefined();
  expect(read([[7]], { has_more: true })).toBeUndefined();
  expect(read([[7]], { total_rows: 2 })).toBeUndefined();
  expect(
    read([[7]], {
      masked_fields: [{ field: "value", mask: "round", tag: "restricted" }],
    }),
  ).toBeUndefined();
});
