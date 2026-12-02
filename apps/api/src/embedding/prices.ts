export type Provider = "openai" | "gemini";

/**
 * Integer micro-dollars per million input tokens, the same numbers as the
 * runner's embedding_prices.json (prices.test.ts holds the two equal). Money
 * here is integers only: a float never touches a price or a cost.
 */
export const EMBEDDING_PRICES: Record<Provider, Record<string, number>> = {
  openai: { "text-embedding-3-large": 130000 },
  gemini: { "gemini-embedding-2": 200000 },
};

export function priceMicroUsdPerMillionTokens(
  provider: Provider,
  model: string,
  table: Record<string, Record<string, number>> = EMBEDDING_PRICES,
): bigint {
  const models = table[provider] ?? {};
  const price = Object.hasOwn(models, model) ? models[model] : undefined;
  if (price === undefined) {
    throw new Error(
      `no price for ${provider} ${model}: add one to embedding_prices.json and prices.ts, or set search.model in stack.yml to a priced model`,
    );
  }
  if (!Number.isSafeInteger(price) || price <= 0) {
    throw new Error(
      `the price of ${provider} ${model} must be a positive whole number of micro-dollars`,
    );
  }
  return BigInt(price);
}

/** What tokens cost at price micro-dollars per million, rounded up. */
export function costMicroUsd(tokens: number, price: bigint): bigint {
  if (!Number.isSafeInteger(tokens) || tokens < 0) {
    throw new Error("tokens must be a whole number, zero or more");
  }
  return (BigInt(tokens) * price + 999_999n) / 1_000_000n;
}
