import type { AskSettings } from "./settings.js";
import type { Usage } from "./provider.js";

// What a model call costs, in integer micro-dollars (decisions 9 and 10).
// List prices per million tokens, from each provider's price page on
// 23 December 2026. Where a page does not say what a cached token costs, the
// dearer reading is taken.

export type AskPrice = {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  /** A longer prompt costs a multiple of all of them. */
  long?: { over: number; times: number };
};

const PRICES: Readonly<
  Record<AskSettings["provider"], Readonly<Record<string, AskPrice>>>
> = {
  anthropic: {
    "claude-sonnet-5-6": {
      input: 2_000_000,
      cacheWrite: 2_500_000,
      cacheRead: 100_000,
      output: 10_000_000,
    },
    "claude-haiku-5-5": {
      input: 100_000,
      cacheWrite: 125_000,
      cacheRead: 5000,
      output: 500_000,
      long: { over: 100_000, times: 5 },
    },
  },
  openai: {
    "gpt-6-luna": {
      input: 100_000,
      cacheWrite: 125_000,
      cacheRead: 100_000,
      output: 500_000,
    },
  },
  // 3.8 Flash at the price it has from 1 January 2027, which is the dearer.
  gemini: {
    "gemini-3.8-flash": {
      input: 1_500_000,
      cacheWrite: 1_500_000,
      cacheRead: 150_000,
      output: 7_500_000,
    },
    "gemini-3.5-flash-lite": {
      input: 300_000,
      cacheWrite: 300_000,
      cacheRead: 30_000,
      output: 2_500_000,
    },
  },
};

/** The most output one call may write. */
export const MOST_OUTPUT_TOKENS = 2000;
/** What a provider adds to a request, at most. */
const ADDED_TOKENS = 2000;

/** The model's price, or an error: a model with no price is never called. */
export function askPrice({ provider, model }: AskSettings): AskPrice {
  const price = PRICES[provider][model];
  if (price === undefined)
    throw new Error(`ask_in_search model ${model} has no price`);
  return price;
}

const times = ({ long }: AskPrice, tokens: number) =>
  long !== undefined && tokens > long.over ? long.times : 1;

/**
 * The most a call can cost, held before it is sent: every byte of the request
 * as a token at the dearest input price, what the provider adds, and all the
 * output it may write.
 */
export function holdMicroUsd(price: AskPrice, requestBytes: number): number {
  const tokens = requestBytes + ADDED_TOKENS;
  return Math.ceil(
    ((tokens * Math.max(price.input, price.cacheWrite) +
      MOST_OUTPUT_TOKENS * price.output) *
      times(price, tokens)) /
      1_000_000,
  );
}

/** What the usage a provider reported comes to, rounded up. */
export function costMicroUsd(price: AskPrice, usage: Usage): number {
  const { input, cache_write, cache_read, output } = usage;
  return Math.ceil(
    ((input * price.input +
      cache_write * price.cacheWrite +
      cache_read * price.cacheRead +
      output * price.output) *
      times(price, input + cache_write + cache_read)) /
      1_000_000,
  );
}
