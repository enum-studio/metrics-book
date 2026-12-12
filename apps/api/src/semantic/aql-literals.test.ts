import { expect, test } from "vitest";
import {
  AQL_LITERAL_MAX_BYTES,
  AQL_SCAN_BUDGET,
  AQL_LITERALS_TOTAL_MAX_BYTES,
  aqlConstants,
  longestAqlLiteral,
  wideAqlConstant,
  wideAqlTexts,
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

test("a quote mark in a comment cannot hide a long literal", () => {
  const long = "a".repeat(AQL_LITERAL_MAX_BYTES + 1);
  expect(longestAqlLiteral(`dimension d = '${long}'`)).toBe(long.length);
  for (const comment of ["// don't", '// say "hi', "// `x", "/* it's */"])
    expect(
      longestAqlLiteral(`${comment}\n dimension d = '${long}'`),
      comment,
    ).toBeGreaterThanOrEqual(long.length);
});

test("another line terminator ends a // comment, read both ways", () => {
  const long = "a".repeat(AQL_LITERAL_MAX_BYTES + 1);
  for (const end of ["\r", "\u2028", "\u2029", "\u0085"])
    expect(
      longestAqlLiteral(`x // c${end} d = '${long}'`),
      JSON.stringify(end),
    ).toBeGreaterThanOrEqual(long.length);
});

test("a quote after a carriage return inside a comment hides nothing either", () => {
  const long = "a".repeat(AQL_LITERAL_MAX_BYTES + 1);
  expect(
    longestAqlLiteral(`x // c\r ' \n d = '${long}'`),
  ).toBeGreaterThanOrEqual(long.length);
});

test("a doubled quote does not split a long literal either", () => {
  const half = "a".repeat(AQL_LITERAL_MAX_BYTES);
  expect(longestAqlLiteral(`x = '${half}''${half}'`)).toBe(
    2 * AQL_LITERAL_MAX_BYTES + 2,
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
    "x = repeat/*c*/('a', 70000)",
    "x = repeat // c\n('a', 70000)",
    "x = \"repeat\"('a', 70000)",
    "x = `repeat`('a', 70000)",
    "// don't\n| select repeat('x', 73000)",
    "/* it's */ x = repeat('x', 73000)",
    "x = '\\' || repeat('x', 73000) || '\\'",
    "x = repeat // c\r('x', 73000)",
    "x = repeat // c\u2028('x', 73000)",
    "x = repeat -- c\n('x', 73000)",
    "x = repeat # c\n('x', 73000)",
    "x = repeat /* a /* b */ c */ ('x', 73000)",
    `x = repeat${" ".repeat(5000)}('x', 73000)`,
    "x = repeat -- c\n # d\n ('x', 73000)",
  ];
  for (const aql of shapes) expect(wideAqlConstant(aql), aql).toBeDefined();
  expect(aqlConstants("x = rpad('a', 5, 'b')").widening).toBe("rpad");
});

test("a function name inside another name is not a call", () => {
  expect(
    aqlConstants("x = is_repeat(a) + workspace(b)").widening,
  ).toBeUndefined();
  expect(aqlConstants("x = repeat_orders").widening).toBeUndefined();
  expect(
    aqlConstants("filters { a == 'repeat customers' }").widening,
  ).toBeUndefined();
});

test("an ordinary query passes", () => {
  expect(
    wideAqlConstant(
      "explore { dimensions { orders.country } filters { orders.country == 'DK' } limit 100 }",
    ),
  ).toBeUndefined();
});

test("a text built to make a pattern backtrack is answered at once", () => {
  const started = performance.now();
  for (const aql of [
    `repeat${"/**/".repeat(40)}x`,
    `repeat${"/**/".repeat(4000)}x`,
    "repeat /*".repeat(11_000),
    `${"repeat// ".repeat(200)}${"x".repeat(1_000_000)}`,
    `${"repeat/* ".repeat(200)}${"x".repeat(1_000_000)}`,
    "space //\n".repeat(10_000),
    "lpad ".repeat(30_000),
  ])
    wideAqlConstant(aql);
  // The unbounded pattern took a minute on a 167-byte text; this has seconds.
  expect(performance.now() - started).toBeLessThan(5000);
});

test("a text over 256 KiB is refused without being read", () => {
  expect(wideAqlConstant("x ".repeat(131_073))).toMatchObject({
    value: 262_146,
  });
  expect(wideAqlConstant("x ".repeat(131_072))?.message).toContain("steps");
});

test("a backslash that is not an escape cannot hide a literal", () => {
  const long = "a".repeat(AQL_LITERAL_MAX_BYTES + 1);
  expect(
    longestAqlLiteral(`x = '\\' || '${long}' || '\\'`),
  ).toBeGreaterThanOrEqual(long.length);
});

test("a scan is bounded in steps: readings times text length", () => {
  // No comment or escape feature, one reading: the REST route's whole 100,000.
  expect(wideAqlConstant("select ".repeat(14_285))).toBeUndefined();
  // Every feature at once is 72 readings or more; a text that long is refused
  // unread, with the steps it would have cost.
  const dense = "/*-#'' \\\r".repeat(2_000);
  const refusal = wideAqlConstant(dense);
  expect(refusal?.value).toBeGreaterThan(AQL_SCAN_BUDGET);
  expect(refusal?.message).toContain("steps");
  // A few features in a short text are read in full and still refuse a
  // long literal.
  const long = "a".repeat(AQL_LITERAL_MAX_BYTES + 1);
  const short = wideAqlConstant(`/* ' */ y = '' x = '${long}'`);
  expect(short?.value).toBeGreaterThanOrEqual(long.length);
  expect(short?.message).not.toContain("steps");
});

test("a scan of several fields names the field that holds the wide constant", () => {
  const long = "x".repeat(AQL_LITERAL_MAX_BYTES + 1);
  expect(
    wideAqlTexts([
      { field: "input.conditions[0].expr", text: "a > 1" },
      { field: "input.conditions[1].expr", text: `b == '${long}'` },
    ]),
  ).toMatchObject({ field: "input.conditions[1].expr", value: long.length });
  expect(
    wideAqlTexts([{ field: "input.sorts[0].field", text: "repeat('a', 9)" }]),
  ).toMatchObject({ field: "input.sorts[0].field", value: 1 });
  expect(wideAqlTexts([])).toBeUndefined();
});

test("the fields of one request share one step budget", () => {
  // Each text is within the budget alone; together they are not.
  const text = `a == 'b' // ${"y".repeat(AQL_LITERAL_MAX_BYTES)}`;
  const one = wideAqlTexts([{ field: "input.conditions[0].expr", text }]);
  expect(one).toBeUndefined();
  const many = Array.from({ length: 40 }, (_, index) => ({
    field: `input.conditions[${String(index)}].expr`,
    text,
  }));
  const refusal = wideAqlTexts(many);
  expect(refusal?.message).toContain("steps");
  expect(refusal?.value).toBeGreaterThan(AQL_SCAN_BUDGET);
  // A hundred short expressions, which are not read many ways, are fine.
  expect(
    wideAqlTexts(
      Array.from({ length: 100 }, (_, index) => ({
        field: `input.conditions[${String(index)}].expr`,
        text: "fct_orders.net_sales > 100 and fct_orders.country == 'DK'",
      })),
    ),
  ).toBeUndefined();
});

test("a hundred 100,000-character fields are refused before any is read", () => {
  const started = performance.now();
  const refusal = wideAqlTexts(
    Array.from({ length: 100 }, (_, index) => ({
      field: `input.conditions[${String(index)}].expr`,
      text: "a".repeat(100_000),
    })),
  );
  expect(refusal?.message).toContain("steps");
  expect(performance.now() - started).toBeLessThan(200);
});
