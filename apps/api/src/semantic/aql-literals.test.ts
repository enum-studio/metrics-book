import { expect, test } from "vitest";
import { AQL_LITERAL_MAX_BYTES, longestAqlLiteral } from "./aql-literals.js";

test("measures the longest quoted run in bytes", () => {
  expect(longestAqlLiteral("explore { measures { n } }")).toBe(0);
  expect(longestAqlLiteral("filters { a == 'DK', b == 'Sweden' }")).toBe(6);
  expect(longestAqlLiteral(`dimension x = "${"é".repeat(10)}"`)).toBe(20);
  expect(longestAqlLiteral("x = `abc`")).toBe(3);
});

test("a backslash escapes the next character, as anfra reads a literal", () => {
  expect(longestAqlLiteral("x == 'O\\'Brien'")).toBe(8);
  expect(longestAqlLiteral("x == '\\\\' and y == 'ab'")).toBe(2);
});

test("an unterminated literal counts to the end of the text", () => {
  expect(longestAqlLiteral(`x == '${"a".repeat(5000)}`)).toBe(5000);
});

test("a quote inside another kind of quote is part of its run", () => {
  expect(longestAqlLiteral(`x == "it's ${"a".repeat(100)}"`)).toBe(105);
});

test("splitting a long literal with comments or quotes does not hide it", () => {
  const long = "a".repeat(AQL_LITERAL_MAX_BYTES + 1);
  expect(longestAqlLiteral(`dimension d = '${long}'`)).toBe(long.length);
  // An apostrophe in a comment only lengthens a run, so the check refuses.
  expect(longestAqlLiteral(`// it's\n x == 'a' // ${"b".repeat(5000)} '`)).toBe(
    5005,
  );
});

test("a literal at the limit passes and one byte over is measured over it", () => {
  const edge = "a".repeat(AQL_LITERAL_MAX_BYTES);
  expect(longestAqlLiteral(`x == '${edge}'`)).toBe(AQL_LITERAL_MAX_BYTES);
  expect(longestAqlLiteral(`x == '${edge}a'`)).toBe(AQL_LITERAL_MAX_BYTES + 1);
});
