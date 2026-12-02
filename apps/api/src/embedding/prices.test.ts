import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  costMicroUsd,
  EMBEDDING_PRICES,
  priceMicroUsdPerMillionTokens,
} from "./prices.js";

const PRICES_FILE = new URL(
  "../../../../stack/runner/src/metrics_book_runner/catalog/embedding_prices.json",
  import.meta.url,
);

describe("the price table", () => {
  it("equals the runner's embedding_prices.json", () => {
    const file = JSON.parse(readFileSync(PRICES_FILE, "utf8")) as Record<
      string,
      Record<string, { micro_usd_per_million_tokens: number }>
    >;
    const table = Object.fromEntries(
      Object.entries(file).map(([provider, models]) => [
        provider,
        Object.fromEntries(
          Object.entries(models).map(([model, entry]) => [
            model,
            entry.micro_usd_per_million_tokens,
          ]),
        ),
      ]),
    );
    expect(EMBEDDING_PRICES).toEqual(table);
  });

  it("prices a model in integer micro-dollars", () => {
    expect(
      priceMicroUsdPerMillionTokens("openai", "text-embedding-3-large"),
    ).toBe(130000n);
  });

  it.each([
    ["an unpriced model", "text-embedding-3-small", {}],
    ["a name from the prototype", "__proto__", {}],
    ["a price of 0", "m", { openai: { m: 0 } }],
    ["a negative price", "m", { openai: { m: -5 } }],
    ["a fractional price", "m", { openai: { m: 0.5 } }],
    ["a price past the safe integers", "m", { openai: { m: 2 ** 53 } }],
  ])("refuses %s", (_name, model, table) => {
    expect(() => priceMicroUsdPerMillionTokens("openai", model, table)).toThrow(
      /price/,
    );
  });

  it("rounds a cost up to the next micro-dollar, never down to nothing", () => {
    expect(costMicroUsd(1, 130000n)).toBe(1n);
    expect(costMicroUsd(8, 130000n)).toBe(2n);
    expect(costMicroUsd(0, 130000n)).toBe(0n);
    expect(costMicroUsd(1_000_000, 130000n)).toBe(130000n);
    expect(() => costMicroUsd(-1, 130000n)).toThrow(/tokens/);
    expect(() => costMicroUsd(1.5, 130000n)).toThrow(/tokens/);
  });
});
