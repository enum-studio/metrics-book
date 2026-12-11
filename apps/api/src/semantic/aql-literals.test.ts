import { expect, test } from "vitest";
import {
  AQL_LITERAL_MAX_BYTES,
  AQL_LITERALS_TOTAL_MAX_BYTES,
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

test("a call to a function that builds a value of any width is refused", () => {
  const shapes = [
    "x = rpad('a', 73000, 'b')",
    "x = repeat('a', 7.3e4)",
    "x = repeat('a', 0x11D28)",
    "x = lpad('a', 73_000, 'b')",
    "x = repeat('a', 4000 * 20)",
    "x = repeat('a', abs(1) * 70000)",
    "x = repeat('a', orders.order_id)",
    "x = repeat(repeat('a', 4096), 4096)",
    "x = SPACE (70000)",
    "x = space\n(1)",
  ];
  for (const aql of shapes)
    expect(wideAqlConstant(aql), aql).toMatchObject({ value: 1 });
  expect(aqlConstants("x = rpad('a', 5, 'b')").widening).toBe("rpad");
});

test("a function name inside a quoted value or inside another name is not a call", () => {
  expect(aqlConstants("filters { a == 'repeat(3)' }").widening).toBeUndefined();
  expect(aqlConstants('filters { a == "space (1)" }').widening).toBeUndefined();
  expect(
    aqlConstants("x = is_repeat(a) + workspace(b)").widening,
  ).toBeUndefined();
  expect(aqlConstants("x = repeat_orders").widening).toBeUndefined();
});

test("an ordinary query passes", () => {
  expect(
    wideAqlConstant(
      "explore { dimensions { orders.country } filters { orders.country == 'DK' } limit 100 }",
    ),
  ).toBeUndefined();
});
