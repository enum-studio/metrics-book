import { describe, expect, it } from "vitest";
import { band, decodeCursor, encodeCursor } from "./quality-input.js";

describe("band", () => {
  it.each([
    [0, "poor"],
    [49, "poor"],
    [50, "fair"],
    [79, "fair"],
    [80, "good"],
    [100, "good"],
  ] as const)("puts %d in %s", (score, expected) => {
    expect(band(score)).toBe(expected);
  });

  it("has no band before the first run", () => {
    expect(band(null)).toBeNull();
  });
});

describe("the gap cursor", () => {
  const raw = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");

  it("reads back what it wrote", () => {
    const cursor = { gain: "1.25", kind: "model", key: "mart_sales" } as const;
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each([
    ["a NUL", "a\u0000b"],
    ["a control character", "a\u0007b"],
    ["a space", "a b"],
    ["a tab", "a\tb"],
    ["a slash", "a/b"],
    ["a lone surrogate", "a\ud800"],
    ["nothing", ""],
    ["301 characters", "k".repeat(301)],
  ])("refuses a key with %s, as the path refuses it", (_name, key) => {
    expect(decodeCursor(raw(["1", "metric", key]))).toBeNull();
  });

  it("refuses a forged gain or kind", () => {
    expect(decodeCursor(raw(["-1", "metric", "a"]))).toBeNull();
    expect(decodeCursor(raw(["1", "report", "a"]))).toBeNull();
    expect(decodeCursor("not a cursor")).toBeNull();
  });
});
