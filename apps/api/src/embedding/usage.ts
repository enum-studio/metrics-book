import type { ClientBase } from "pg";
import type { Usage } from "./embedder.js";
import {
  costMicroUsd,
  type Provider,
  priceMicroUsdPerMillionTokens,
} from "./prices.js";

/**
 * Counts one embedding request of a search query in embedding_usage, at the
 * model's price in integer micro-dollars. Pass QueryEmbedding for a success
 * that was not cached and EmbeddingUnavailable.billed after a failure the
 * provider charged for. api_rw may insert only these columns: `at` is the
 * database's clock. A pool from deadlinedPool fails the call when the table
 * is locked; the caller decides what that means for its request.
 */
export async function recordQueryUsage(
  database: Pick<ClientBase, "query">,
  embedder: { provider: Provider; model: string },
  usage: Usage,
  cause: { request_id: string },
): Promise<void> {
  const price = priceMicroUsdPerMillionTokens(
    embedder.provider,
    embedder.model,
  );
  const cost = costMicroUsd(usage.tokens, price);
  await database.query(
    "insert into embedding_usage (provider, model, purpose, tokens, tokens_estimated, cost_micro_usd, request_id, duration_ms) values ($1, $2, 'query', $3, $4, $5, $6, $7)",
    [
      embedder.provider,
      embedder.model,
      usage.tokens,
      usage.tokens_estimated,
      cost.toString(),
      cause.request_id,
      usage.duration_ms,
    ],
  );
}
