import { expect, it } from "vitest";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { axisTicks } from "./alert-charts";
import { numbers } from "./alert-words";

it("puts round steps on a value axis that covers every bar and the limit", () => {
  expect(axisTicks([0, 0.1077, 0.0618, 0.1])).toEqual([
    0, 0.025, 0.05, 0.075, 0.1, 0.125,
  ]);
  expect(axisTicks([0, 140, 120, 60, 100])).toEqual([0, 50, 100, 150]);
  // A fall and a rise sit on either side of zero.
  expect(axisTicks([0, -0.15, 0.04])).toEqual([-0.15, -0.1, -0.05, 0, 0.05]);
  expect(axisTicks([0])).toEqual([0, 0.2]);
});

it("labels every tick apart, with the digits of its step", () => {
  const money = numbers("€#,##0", DEFAULT_NUMBER_BRAND);
  const total = axisTicks([1_100_000, 1_260_000]).map(money.tick);
  expect(total).toHaveLength(5);
  expect(new Set(total).size).toBe(total.length);
  expect(total[1]).toMatch(/^€1\.15m$/iu);
  // A format of whole units still writes a step of two and a half.
  expect(axisTicks([0, 12]).map(money.tick)).toEqual([
    "€0",
    "€2.5",
    "€5",
    "€7.5",
    "€10",
    "€12.5",
  ]);
  const count = numbers("#,##0", DEFAULT_NUMBER_BRAND);
  expect(axisTicks([0, 1], true).map(count.tick)).toEqual(["0", "1"]);
  expect(axisTicks([0, 12], true)).toEqual([0, 5, 10, 15]);
  const share = numbers("0.0%", DEFAULT_NUMBER_BRAND);
  expect(axisTicks([0, 0.11]).map(share.tick)).toEqual([
    "0%",
    "2.5%",
    "5%",
    "7.5%",
    "10%",
    "12.5%",
  ]);
  expect([-0.125, 0, 0.125].map(share.changeTick)).toEqual([
    "-12.5%",
    "0%",
    "+12.5%",
  ]);
});
