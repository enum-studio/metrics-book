import { describe, expect, it } from "vitest";

import stars from "../data/stars.json";
import { longDate, starCount } from "./stars";

describe("stars", () => {
  it("writes counts the way GitHub rounds them", () => {
    expect(starCount(138)).toBe("138");
    expect(starCount(999)).toBe("999");
    expect(starCount(1000)).toBe("1.0k");
    expect(starCount(6164)).toBe("6.2k");
    expect(starCount(43550)).toBe("43.6k");
  });

  it("refuses a count the script did not write", () => {
    expect(() => starCount(0)).toThrow(/stars\.mjs/);
    expect(() => starCount(1.5)).toThrow(/stars\.mjs/);
  });

  it("writes the read date in words", () => {
    expect(longDate("2026-12-01")).toBe("1 December 2026");
    expect(() => longDate("")).toThrow(/stars\.mjs/);
  });

  it("holds a date and a real count for each project", () => {
    expect(() => longDate(stars.read)).not.toThrow();
    for (const count of Object.values(stars.repos))
      expect(() => starCount(count)).not.toThrow();
  });
});
