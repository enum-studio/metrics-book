import { describe, expect, it } from "vitest";
import { COST_SOURCES, costNoteNumber, costSources } from "./cost-sources";

describe("the cost page's sources", () => {
  it("number each source once, in the order the page cites them", () => {
    expect(costSources().map((s) => [s.key, s.number])).toEqual([
      ["motherduck", 1],
      ["google", 2],
      ["snowflake", 3],
    ]);
    expect(costNoteNumber("snowflake")).toBe(COST_SOURCES.length);
  });

  it("give each source a publisher, a date, a caveat and a primary link", () => {
    for (const source of costSources()) {
      expect(source.publisher).not.toBe("");
      expect(source.date).not.toBe("");
      expect(source.detail).not.toBe("");
      expect(source.href).toMatch(/^https:\/\//);
    }
  });
});
