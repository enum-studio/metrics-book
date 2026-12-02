import { describe, expect, it } from "vitest";

import { reorder } from "./reorder";

describe("reorder tool", () => {
  it("orders enough to cover six weeks", () => {
    const { lines, summary } = reorder(6);
    expect(lines.map((l) => l.order)).toEqual([
      "42",
      "54",
      "12",
      "2",
      "Enough",
    ]);
    expect(lines.map((l) => l.cover)).toEqual([
      "1.3",
      "2.1",
      "3.6",
      "5.8",
      "10.0",
    ]);
    expect(summary).toBe("4 of 5 products run out within 6 weeks.");
  });

  it("orders less for four weeks and more for eight", () => {
    expect(reorder(4).summary).toBe("3 of 5 products run out within 4 weeks.");
    expect(reorder(4).lines.map((l) => l.order)).toEqual([
      "24",
      "26",
      "2",
      "Enough",
      "Enough",
    ]);
    expect(reorder(8).lines.map((l) => l.order)).toEqual([
      "60",
      "82",
      "22",
      "24",
      "Enough",
    ]);
  });
});
