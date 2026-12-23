import { expect, it } from "vitest";
import { askPrice, costMicroUsd, holdMicroUsd } from "./prices.js";

const sonnet = askPrice({ provider: "anthropic", model: "claude-sonnet-5-6" });
const haiku = askPrice({ provider: "anthropic", model: "claude-haiku-5-5" });

it("holds every byte as a token at the dearest input price, and all the output", () => {
  // 62,000 tokens at USD 2.50 a million, and 2,000 at USD 10.
  expect(holdMicroUsd(sonnet, 60_000)).toBe(155_000 + 20_000);
  // Past 100,000 tokens this model costs five times as much.
  expect(holdMicroUsd(haiku, 98_000)).toBe(13_500);
  expect(holdMicroUsd(haiku, 98_001)).toBe(Math.ceil(13_500.125 * 5));
});

it("costs what the provider reported, rounded up to a whole micro-dollar", () => {
  const usage = { input: 20, cache_write: 0, cache_read: 15_000, output: 90 };
  expect(costMicroUsd(sonnet, usage)).toBe(40 + 1500 + 900);
  expect(
    costMicroUsd(haiku, {
      input: 1,
      cache_write: 0,
      cache_read: 0,
      output: 0,
    }),
  ).toBe(1);
});

it("never costs more than the hold for the same request", () => {
  for (const price of [sonnet, haiku])
    for (const bytes of [1000, 99_000, 250_000])
      expect(holdMicroUsd(price, bytes)).toBeGreaterThanOrEqual(
        costMicroUsd(price, {
          input: 0,
          cache_write: bytes,
          cache_read: 0,
          output: 2000,
        }),
      );
});

it("has no price for a model it does not know, so it is never called", () => {
  expect(() => askPrice({ provider: "gemini", model: "gemini-9" })).toThrow(
    "no price",
  );
});
