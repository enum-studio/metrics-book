import type {
  QueryEmbedder,
  QueryEmbedding,
} from "../src/embedding/embedder.js";

/** A deterministic query embedder for tests that never contacts a provider. */
export function fakeEmbedder(
  vectorFor: (query: string) => number[] = () => [1],
  usage: Partial<
    Pick<QueryEmbedding, "cached" | "tokens" | "tokens_estimated">
  > = {},
): QueryEmbedder {
  return {
    provider: "openai",
    model: "text-embedding-3-large",
    embed(query): Promise<QueryEmbedding> {
      const vector = vectorFor(query);
      return Promise.resolve({
        vector: vector.concat(Array<number>(1536 - vector.length).fill(0)),
        tokens: 1,
        tokens_estimated: false,
        duration_ms: 7,
        cached: true,
        ...usage,
      });
    },
  };
}
