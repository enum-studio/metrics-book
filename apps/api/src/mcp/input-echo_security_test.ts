import { expect, it } from "vitest";
import { inputEcho } from "./input-echo.js";

it("preserves REST echoes within the 120-character budget", () => {
  const overflow: unknown = JSON.parse("1e400");
  const negativeOverflow: unknown = JSON.parse("-1e400");
  const nestedOverflow: unknown = JSON.parse('{"overflow":-1e400}');
  for (const value of [
    undefined,
    null,
    true,
    51,
    overflow,
    negativeOverflow,
    nestedOverflow,
    "x".repeat(1025),
    { name: [null, false, 2, 'quoted"\\\n\t', "😀", "\ud800"] },
    { long: "\n".repeat(20_000) },
    Array.from({ length: 1000 }, (_, index) => index),
    { ["\t".repeat(1000)]: 1 },
  ]) {
    const expected =
      value === undefined
        ? ""
        : typeof value === "string"
          ? value
          : JSON.stringify(value);
    expect(inputEcho(value)).toBe(expected.slice(0, 120));
  }
});

it("stops reading children as soon as the echo budget is exhausted", () => {
  const value = {
    first: "x".repeat(120),
    get unread() {
      throw new Error("The echo read beyond its budget.");
    },
  };
  expect(inputEcho(value)).toBe(`{"first":"${"x".repeat(110)}`);
});

it("bounds deeply nested objects without recursive serialization", () => {
  const value: unknown = JSON.parse(
    `${'{"nested":'.repeat(20_000)}0${"}".repeat(20_000)}`,
  );
  expect(inputEcho(value)).toBe('{"nested":'.repeat(12));
});

it("caps nesting depth before traversing the entire malformed value", () => {
  const value: unknown = JSON.parse(
    `${"[".repeat(20_000)}0${"]".repeat(20_000)}`,
  );
  expect(inputEcho(value)).toBe(`${"[".repeat(32)}...`);
});
