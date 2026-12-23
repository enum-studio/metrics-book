import { z } from "zod";
import { GuardedFetchError } from "../http/guarded-fetch-error.js";
import type { guardedFetch } from "../http/guarded-fetch.js";
import { type Provider, priceMicroUsdPerMillionTokens } from "./prices.js";

export type { Provider } from "./prices.js";

/** The catalog stores 1,536 numbers a vector (catalog_node.embedding). */
export const DIMENSIONS = 1536;
/** Both providers take at most 8,192 tokens an input; a count above it is a bad answer. */
export const MAX_QUERY_TOKENS = 8192;
/** What is sent, prefix included, in characters: a longer text could not be one query. */
const MAX_QUERY_CHARACTERS = MAX_QUERY_TOKENS * 4;
const CACHE_ENTRIES = 256;
const CACHE_MILLISECONDS = 5 * 60_000;
const OPENAI_URL = "https://api.openai.com/v1/embeddings";
const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/{model}:embedContent";
/**
 * The model takes no task type, so the task goes in the text. The runner embeds
 * the documents with its own prefix (embed.py GEMINI_PREFIXES); embedder.test.ts
 * holds this one equal to its query prefix.
 */
export const GEMINI_QUERY_PREFIX = "task: search result | query: ";
/** 1,536 little-endian float32 numbers are 6,144 bytes: 8,192 base64 characters, no padding. */
const OPENAI_VECTOR = new RegExp(
  `^[A-Za-z0-9+/]{${String((DIMENSIONS * 16) / 3)}}$`,
);

export type Usage = {
  tokens: number;
  tokens_estimated: boolean;
  duration_ms: number;
};
export type QueryEmbedding = Usage & {
  vector: number[];
  /**
   * True when the vector came from memory: no request was made and nothing was
   * billed. For the caller's usage record only. The cache is shared, so a route
   * that returned this would tell a person whether someone else searched the
   * same text in the last 5 minutes: it is never returned (threat model, B6).
   */
  cached: boolean;
};

export interface QueryEmbedder {
  readonly provider: Provider;
  readonly model: string;
  embed(text: string): Promise<QueryEmbedding>;
}

/**
 * The provider did not give a usable vector. The message names the provider
 * and the status, never the answer, which can echo the query, and never the
 * key. billed is what the provider charged anyway when it answered 2xx: the
 * caller records it (recordQueryUsage) before it fails the search.
 */
export class EmbeddingUnavailable extends Error {
  readonly provider: Provider;
  readonly status: number | null;
  readonly billed: Usage | null;

  constructor(
    provider: Provider,
    detail: string,
    status: number | null = null,
    billed: Usage | null = null,
  ) {
    super(`${provider}: ${detail}`);
    this.name = "EmbeddingUnavailable";
    this.provider = provider;
    this.status = status;
    this.billed = billed;
  }
}

const OpenAiUsage = z.object({
  usage: z.object({
    prompt_tokens: z.number().int().min(0).max(MAX_QUERY_TOKENS),
  }),
});
const OpenAiVector = z.object({
  data: z.tuple([z.object({ embedding: z.string().regex(OPENAI_VECTOR) })]),
});
const GeminiVector = z.object({
  embedding: z.object({ values: z.array(z.number()).length(DIMENSIONS) }),
});

/** The characters over 4, rounded up: what an answer billed but unreadable is charged as. */
function estimate(characters: number): Omit<Usage, "duration_ms"> {
  return {
    tokens: Math.ceil(characters / 4),
    tokens_estimated: true,
  };
}

function decodeFloats(base64: string): number[] | null {
  const bytes = Buffer.from(base64, "base64");
  const vector = Array.from({ length: DIMENSIONS }, (_, index) =>
    bytes.readFloatLE(index * 4),
  );
  return vector.every(Number.isFinite) ? vector : null;
}

/** A text as it is embedded and cached: one spelling, single spaces. */
export function normalise(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ");
}

/**
 * Embeds a search question with the operator's key, through the guarded
 * fetcher only and in one try: a request waits on it, so there is no backoff.
 * The key lives in this closure and goes to one request header.
 */
export function createQueryEmbedder(options: {
  provider: Provider;
  model: string;
  apiKey: string;
  fetch: typeof guardedFetch;
  now?: () => number;
}): QueryEmbedder {
  const { provider, model, apiKey, fetch: send, now = Date.now } = options;
  priceMicroUsdPerMillionTokens(provider, model);
  if (!/^[!-~]+$/.test(apiKey)) {
    throw new Error(
      `the ${provider} API key must be one header value of visible ASCII`,
    );
  }
  const cache = new Map<string, { vector: number[]; expires: number }>();

  async function request(text: string): Promise<Usage & { vector: number[] }> {
    const gemini = provider === "gemini";
    const sent = gemini ? `${GEMINI_QUERY_PREFIX}${text}` : text;
    const characters = Array.from(sent).length;
    let durationMs = 0;
    const billedAnyway = (): Usage => ({
      ...estimate(characters),
      duration_ms: durationMs,
    });
    const unavailable = (detail: string, status?: number, billed?: boolean) =>
      new EmbeddingUnavailable(
        provider,
        detail,
        status ?? null,
        billed === true ? billedAnyway() : null,
      );
    // The cap is on what is sent, the prefix included, so an estimate never
    // passes the tokens a provider takes.
    if (characters > MAX_QUERY_CHARACTERS) {
      throw unavailable(
        `the query is over ${String(MAX_QUERY_CHARACTERS)} characters`,
      );
    }
    const url = gemini
      ? GEMINI_URL.replace("{model}", encodeURIComponent(model))
      : OPENAI_URL;
    const body = gemini
      ? {
          model: `models/${model}`,
          content: { parts: [{ text: sent }] },
          output_dimensionality: DIMENSIONS,
        }
      : {
          model,
          input: sent,
          dimensions: DIMENSIONS,
          encoding_format: "base64",
        };
    let response: Response;
    const started = performance.now();
    try {
      response = await send(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(gemini
            ? { "x-goog-api-key": apiKey }
            : { authorization: `Bearer ${apiKey}` }),
        },
        body: JSON.stringify(body),
      });
      durationMs = Math.round(performance.now() - started);
    } catch (error) {
      durationMs = Math.round(performance.now() - started);
      // The cause is dropped on purpose: a transport error can hold the request.
      if (error instanceof GuardedFetchError) {
        const answered =
          error.reason === "too_large" &&
          error.status !== undefined &&
          error.status >= 200 &&
          error.status < 300;
        throw unavailable(
          `request failed (${error.reason})`,
          error.status,
          answered,
        );
      }
      throw unavailable(
        `request failed (${error instanceof Error ? error.name : "unknown"})`,
      );
    }
    // From a 2xx on, the provider has billed the request whatever it says.
    const billed = response.status >= 200 && response.status < 300;
    if (response.status !== 200) {
      throw unavailable(
        `HTTP ${String(response.status)}`,
        response.status,
        billed,
      );
    }
    let answer: unknown;
    try {
      answer = JSON.parse(await response.text());
    } catch {
      throw unavailable("the answer is not JSON", undefined, true);
    }
    if (gemini) {
      const parsed = GeminiVector.safeParse(answer);
      if (!parsed.success) {
        throw unavailable(
          "the answer is not the documented shape",
          undefined,
          true,
        );
      }
      return { vector: parsed.data.embedding.values, ...billedAnyway() };
    }
    const counted = OpenAiUsage.safeParse(answer);
    const usage: Usage = counted.success
      ? {
          tokens: counted.data.usage.prompt_tokens,
          tokens_estimated: false,
          duration_ms: durationMs,
        }
      : billedAnyway();
    const parsed = OpenAiVector.safeParse(answer);
    const vector = parsed.success
      ? decodeFloats(parsed.data.data[0].embedding)
      : null;
    if (vector === null) {
      throw new EmbeddingUnavailable(
        provider,
        "the answer is not the documented shape",
        null,
        usage,
      );
    }
    if (!counted.success) {
      throw new EmbeddingUnavailable(
        provider,
        "the answer states no usable token count",
        null,
        usage,
      );
    }
    return { vector, ...usage };
  }

  return {
    provider,
    model,
    async embed(text) {
      const query = normalise(text);
      if (query === "") {
        throw new EmbeddingUnavailable(provider, "the query is empty");
      }
      const key = JSON.stringify([provider, model, query]);
      const hit = cache.get(key);
      if (hit !== undefined && now() < hit.expires) {
        cache.delete(key);
        cache.set(key, hit);
        return {
          vector: hit.vector,
          tokens: 0,
          tokens_estimated: false,
          duration_ms: 0,
          cached: true,
        };
      }
      cache.delete(key);
      const embedded = await request(query);
      if (cache.size >= CACHE_ENTRIES) {
        const [oldest] = cache.keys();
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, {
        vector: embedded.vector,
        expires: now() + CACHE_MILLISECONDS,
      });
      return { ...embedded, cached: false };
    },
  };
}
