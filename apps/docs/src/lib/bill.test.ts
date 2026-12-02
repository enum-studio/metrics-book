import { describe, expect, it } from "vitest";
import { DAYS, SIZE, billOn, dayAt, dayX, draw, niceMax, spread } from "./bill";

describe("niceMax", () => {
  it("tops the axis with four round steps", () => {
    expect(niceMax(37_533)).toBe(40_000);
    expect(niceMax(10_579)).toBe(12_000);
    expect(niceMax(1_241)).toBe(1_600);
    expect(niceMax(284)).toBe(320);
  });
});

describe("billOn", () => {
  it("charges a server its whole price from day one", () => {
    expect(billOn({ name: "server", monthly_usd: 284, flat: true }, 1)).toBe(
      284,
    );
  });
  it("charges a warehouse its share of the month so far", () => {
    expect(
      billOn({ name: "BigQuery", monthly_usd: 3_000, flat: false }, 10),
    ).toBe(1_000);
  });
});

describe("spread", () => {
  it("leaves labels alone when they are far enough apart", () => {
    expect(spread([10, 100, 200], 20, 0, 300)).toEqual([10, 100, 200]);
  });
  it("pushes close labels apart and keeps their order", () => {
    const out = spread([200, 190, 195], 20, 0, 300);
    expect(out[1]).toBeLessThan(out[2]);
    expect(out[2]).toBeLessThan(out[0]);
    expect(out[2] - out[1]).toBeGreaterThanOrEqual(20);
    expect(out[0] - out[2]).toBeGreaterThanOrEqual(20);
  });
  it("keeps labels inside the plot when they crowd its bottom", () => {
    const out = spread([290, 295, 298], 20, 0, 300);
    expect(Math.max(...out)).toBeLessThanOrEqual(300);
    expect(out.toSorted((a, b) => a - b)).toEqual([260, 280, 300]);
  });
});

describe("draw", () => {
  const scenario = {
    id: "loop",
    label: "stuck",
    lines: [
      { name: "Your server", monthly_usd: 284, flat: true },
      { name: "BigQuery", monthly_usd: 37_533, flat: false },
    ],
  };

  it("ends each line at its month's bill on the axis", () => {
    const drawn = draw(scenario);
    const plot = SIZE.height - SIZE.top - SIZE.bottom;
    const bigQuery = drawn.lines[1];
    expect(drawn.max).toBe(40_000);
    expect(bigQuery.end[1]).toBeCloseTo(
      SIZE.top + plot - (plot * 37_533) / 40_000,
      5,
    );
  });

  it("draws a server flat across the month", () => {
    const server = draw(scenario).lines[0];
    const [, y1, , y2] = server.d.match(/[\d.]+/g)?.map(Number) ?? [];
    expect(y1).toBe(y2);
  });
});

describe("dayAt", () => {
  it("finds the day under a day's own x position", () => {
    expect(dayAt(dayX(12))).toBe(12);
    expect(dayAt(0)).toBe(1);
    expect(dayAt(SIZE.width)).toBe(DAYS);
  });
});
