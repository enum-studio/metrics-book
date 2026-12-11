import { expect, test } from "vitest";
import {
  AQL_LITERAL_MAX_BYTES,
  AQL_LITERALS_TOTAL_MAX_BYTES,
  AQL_PAD_MAX_WIDTH,
  aqlConstants,
  longestAqlLiteral,
  wideAqlConstant,
} from "./aql-literals.js";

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

test("many short literals joined together are measured as a total", () => {
  const piece = "a".repeat(AQL_LITERAL_MAX_BYTES);
  const four = `x = concat('${piece}', '${piece}', '${piece}', '${piece}')`;
  expect(aqlConstants(four).total).toBe(AQL_LITERALS_TOTAL_MAX_BYTES);
  expect(wideAqlConstant(four)).toBeUndefined();
  expect(wideAqlConstant(`${four} y = '${piece}'`)).toMatchObject({
    value: AQL_LITERALS_TOTAL_MAX_BYTES + AQL_LITERAL_MAX_BYTES,
  });
});

test("a width asked of a padding or repeating call is measured", () => {
  expect(aqlConstants("x = rpad(name, 73000, 'x')").padWidth).toBe(73000);
  expect(aqlConstants("x = repeat('a', 5)").padWidth).toBe(5);
  expect(
    aqlConstants("x = lpad(name, 20, ' ') y = len(name) + 99999").padWidth,
  ).toBe(20);
  expect(wideAqlConstant("x = rpad(name, 73000, 'x')")).toMatchObject({
    value: 73000,
  });
  expect(
    wideAqlConstant(`x = space(${String(AQL_PAD_MAX_WIDTH)})`),
  ).toBeUndefined();
});

test("an ordinary query passes", () => {
  expect(
    wideAqlConstant(
      "explore { dimensions { orders.country } filters { orders.country == 'DK' } limit 100 }",
    ),
  ).toBeUndefined();
});
