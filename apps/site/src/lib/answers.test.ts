import { describe, expect, it } from "vitest";

import { ANSWERS, dots } from "./answers";

const count = (grid: ReturnType<typeof dots>, mark: string) =>
  grid.filter((d) => d.mark === mark).length;

describe("answer grids", () => {
  it("draws dbt Labs' raw-table totals: 142 right, 78 wrong", () => {
    const grid = dots(78, 0);
    expect(grid).toHaveLength(ANSWERS);
    expect([
      count(grid, "right"),
      count(grid, "wrong"),
      count(grid, "blank"),
    ]).toEqual([142, 78, 0]);
  });

  it("draws the semantic layer's totals: 160 right, 60 refusals, none wrong", () => {
    const grid = dots(0, 60);
    expect([
      count(grid, "right"),
      count(grid, "wrong"),
      count(grid, "blank"),
    ]).toEqual([160, 0, 60]);
  });

  it("draws the same grid on every build", () => {
    expect(dots(78, 0)).toEqual(dots(78, 0));
  });

  it("refuses a grid with both kinds", () => {
    expect(() => dots(1, 1)).toThrow();
  });
});
