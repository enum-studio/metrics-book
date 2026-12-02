import { expect, it } from "vitest";
import { readRecordKeys } from "./record-keys.js";

it("preserves commas, quotes, unicode and whitespace inside entity keys", () => {
  const keys = ["A,B", "A", "B", 'a"b', "é", " a "];
  expect(
    readRecordKeys(new URLSearchParams({ keys_json: JSON.stringify(keys) })),
  ).toEqual(keys);
  expect(readRecordKeys(new URLSearchParams({ keys: "A,B" }))).toEqual([
    "A",
    "B",
  ]);
});
it.each([
  "",
  "keys=a&keys=b",
  "keys=a&keys_json=%5B%22a%22%5D",
  "keys_json=null",
  "keys_json=%7B%7D",
  "keys_json=%5B1%5D",
  "keys_json=%5B%22%22%5D",
  "keys_json=%5B",
  "keys_json=%5B%5D",
])("refuses ambiguous or malformed keys %s", (query) => {
  expect(readRecordKeys(new URLSearchParams(query))).toBeNull();
});
it("bounds each key and the render credential's key count", () => {
  expect(
    readRecordKeys(
      new URLSearchParams({ keys_json: JSON.stringify(["x".repeat(1025)]) }),
    ),
  ).toBeNull();
  expect(
    readRecordKeys(
      new URLSearchParams({ keys_json: JSON.stringify(Array(201).fill("x")) }),
    ),
  ).toBeNull();
  expect(
    readRecordKeys(new URLSearchParams({ keys_json: '["\\ud800"]' })),
  ).toBeNull();
});
