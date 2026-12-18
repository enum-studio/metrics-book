import { expect, it } from "vitest";
import { axisTicks } from "./alert-charts";

it("puts round steps on a value axis that covers every bar and the limit", () => {
  expect(axisTicks([0, 0.1077, 0.0618, 0.1])).toEqual([
    0, 0.025, 0.05, 0.075, 0.1, 0.125,
  ]);
  expect(axisTicks([0, 140, 120, 60, 100])).toEqual([0, 50, 100, 150]);
  // A fall and a rise sit on either side of zero.
  expect(axisTicks([0, -0.15, 0.04])).toEqual([-0.15, -0.1, -0.05, 0, 0.05]);
  expect(axisTicks([0])).toEqual([0, 0.2]);
});
