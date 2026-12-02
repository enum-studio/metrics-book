import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer, type Server } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { inspect } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import { generateCertificate } from "../../test/certificate.js";
import {
  createGuardedFetch,
  GuardedFetchError,
  type guardedFetch,
} from "../http/guarded-fetch.js";
import {
  createQueryEmbedder,
  EmbeddingUnavailable,
  type Provider,
} from "./embedder.js";

const KEY = "throwaway-key-for-embedder-tests";
const QUERY = "monthly net sales by region";
const numberMatcher: unknown = expect.any(Number);
const GEMINI_PREFIX = "task: search result | query: ";
const MODELS = {
  openai: "text-embedding-3-large",
  gemini: "gemini-embedding-2",
} as const;
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const RECORDED = {
  openai: fixture("openai-query-answer.json"),
  gemini: fixture("gemini-query-answer.json"),
};

type Seen = { url: string; headers: IncomingHttpHeaders; body: string };
const seen: Seen[] = [];
let answer: [status: number, body: string] = [200, ""];
let clock = 100;
beforeEach(() => {
  clock = 100;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => vi.restoreAllMocks());
const certificate = generateCertificate([
  "api.openai.com",
  "generativelanguage.googleapis.com",
]);
const origin: Server = createServer(certificate, (request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    seen.push({
      url: request.url ?? "",
      headers: request.headers,
      body: Buffer.concat(chunks).toString(),
    });
    clock += 37;
    response.writeHead(answer[0]).end(answer[1]);
  });
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const address = origin.address();
  if (address === null || typeof address === "string")
    throw new Error("the test server has no port");
  port = address.port;
});
afterAll(() => {
  origin.closeAllConnections();
  origin.close();
});

const resolvesTo =
  (address: string): LookupFunction =>
  (_host, _options, callback) => {
    callback(null, [{ address, family: isIP(address) }]);
  };
/** The real guarded fetcher, trusting only the test certificate and dialing the local server. */
const testFetch = (address = "8.8.8.8") =>
  createGuardedFetch({
    lookup: resolvesTo(address),
    ca: certificate.cert,
    dial: () => ({ host: "127.0.0.1", port }),
  });
const embedderOver = (provider: Provider, fetch: typeof guardedFetch) =>
  createQueryEmbedder({
    provider,
    model: MODELS[provider],
    apiKey: KEY,
    fetch,
  });
/** Every stand-in is a mock, so a test can count the requests it saw. */
type Stub = Mock<typeof guardedFetch>;
const stub = (status: number, body: string): Stub =>
  vi.fn<typeof guardedFetch>(
    () =>
      new Promise((resolve) =>
        setTimeout(() => {
          clock += 37;
          resolve(new Response(body, { status }));
        }, 25),
      ),
  );
const failing = (error: Error): Stub =>
  vi.fn<typeof guardedFetch>(
    () =>
      new Promise((_, reject) =>
        setTimeout(() => {
          clock += 37;
          reject(error);
        }, 25),
      ),
  );

function base64Of(count: number, value = 0.5): string {
  const bytes = Buffer.alloc(count * 4);
  for (let index = 0; index < count; index++)
    bytes.writeFloatLE(value, index * 4);
  return bytes.toString("base64");
}
const openaiAnswer = (embedding: string, usage?: unknown) =>
  JSON.stringify({ data: [{ index: 0, embedding }], usage });
const geminiAnswer = (values: unknown[]) =>
  JSON.stringify({ embedding: { values } });
const numbers = (count: number) => Array<number>(count).fill(0.25);

/** The names of the request headers whose value holds the key. */
const headersHolding = (request: Seen | undefined) =>
  Object.entries(request?.headers ?? {})
    .filter(([, value]) => [value].flat().join(",").includes(KEY))
    .map(([name]) => name);

describe("the query embedder over the guarded fetcher", () => {
  it("sends OpenAI one request, the key in Authorization alone", async () => {
    seen.length = 0;
    answer = [200, RECORDED.openai];
    const result = await embedderOver("openai", testFetch()).embed(QUERY);

    const [request] = seen;
    expect(seen).toHaveLength(1);
    expect(request?.url).toBe("/v1/embeddings");
    expect(request?.headers.host).toBe("api.openai.com");
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(headersHolding(request)).toEqual(["authorization"]);
    expect(JSON.parse(request?.body ?? "")).toEqual({
      model: MODELS.openai,
      input: QUERY,
      dimensions: 1536,
      encoding_format: "base64",
    });
    expect(JSON.stringify([request?.url, request?.body])).not.toContain(KEY);
    expect(result.vector).toHaveLength(1536);
    expect(result.duration_ms).toBe(37);
    expect([result.tokens, result.tokens_estimated]).toEqual([8, false]);
  });

  it("sends Gemini the query prefix, the key in x-goog-api-key alone, and estimates the tokens", async () => {
    seen.length = 0;
    answer = [200, RECORDED.gemini];
    const result = await embedderOver("gemini", testFetch()).embed(QUERY);

    const [request] = seen;
    const prefixed = `${GEMINI_PREFIX}${QUERY}`;
    expect(request?.url).toBe(`/v1beta/models/${MODELS.gemini}:embedContent`);
    expect(request?.headers.host).toBe("generativelanguage.googleapis.com");
    expect(request?.headers["x-goog-api-key"]).toBe(KEY);
    expect(headersHolding(request)).toEqual(["x-goog-api-key"]);
    expect(request?.headers.authorization).toBeUndefined();
    expect(JSON.parse(request?.body ?? "")).toEqual({
      model: `models/${MODELS.gemini}`,
      content: { parts: [{ text: prefixed }] },
      output_dimensionality: 1536,
    });
    expect(JSON.stringify([request?.url, request?.body])).not.toContain(KEY);
    expect(result.vector).toHaveLength(1536);
    expect(result.duration_ms).toBe(37);
    expect([result.tokens, result.tokens_estimated]).toEqual([
      Math.ceil(prefixed.length / 4),
      true,
    ]);
  });

  it("keeps both recorded answers under the fetcher's 64 KiB cap", () => {
    expect(RECORDED.openai.length).toBeLessThan(65536);
    expect(RECORDED.gemini.length).toBeLessThan(65536);
  });

  it("never reaches for the global fetch", async () => {
    const global = vi.spyOn(globalThis, "fetch");
    answer = [200, RECORDED.openai];
    await embedderOver("openai", testFetch()).embed(QUERY);
    expect(global).not.toHaveBeenCalled();
    global.mockRestore();
  });

  it.each([
    ["a redirect", testFetch(), [302, ""], null],
    ["a private address", testFetch("10.0.0.1"), [200, RECORDED.openai], null],
    ["an answer over 64 KiB", testFetch(), [200, "a".repeat(65537)], 3],
    ["a 500 body over 64 KiB", testFetch(), [500, "a".repeat(65537)], null],
  ] as const)("is unavailable on %s", async (_name, fetch, reply, estimate) => {
    answer = [reply[0], reply[1]];
    seen.length = 0;
    const error = await embedderOver("openai", fetch)
      .embed(QUERY)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(EmbeddingUnavailable);
    expect((error as EmbeddingUnavailable).status).toBe(
      _name === "a 500 body over 64 KiB"
        ? 500
        : _name === "an answer over 64 KiB"
          ? 200
          : null,
    );
    expect((error as EmbeddingUnavailable).billed).toEqual(
      estimate === null
        ? null
        : {
            tokens: 7,
            tokens_estimated: true,
            duration_ms: numberMatcher,
          },
    );
    if (estimate !== null)
      expect((error as EmbeddingUnavailable).billed?.duration_ms).toBe(37);
    if (_name === "a private address") expect(seen).toEqual([]);
  });
});

/** name, provider, fetch, and the status the error carries */
const NOT_BILLED: [string, Provider, Stub, number | null][] = [
  [
    "a transport error",
    "openai",
    failing(
      new GuardedFetchError("network", "x", new Error(`${KEY} ${QUERY}`)),
    ),
    null,
  ],
  ["a timeout", "gemini", failing(new GuardedFetchError("timeout", "x")), null],
  [
    "a raw TypeError",
    "openai",
    failing(new TypeError(`bad header ${KEY} ${QUERY}`)),
    null,
  ],
  ["a 401 echoing the query", "openai", stub(401, `${QUERY} ${KEY}`), 401],
  ["a 429", "gemini", stub(429, `{"error":"${QUERY}"}`), 429],
  ["a 500", "openai", stub(500, QUERY), 500],
];
/** name, provider, fetch, and the count the answer did state (else an estimate is recorded) */
const BILLED: [string, Provider, Stub, number | null][] = [
  ["no JSON", "openai", stub(200, `<html>${QUERY}</html>`), null],
  ["no JSON", "gemini", stub(200, `<html>${QUERY}</html>`), null],
  ["no data", "openai", stub(200, `{"usage":{"prompt_tokens":3}}`), 3],
  ["no embedding", "gemini", stub(200, `{"note":"${QUERY}"}`), null],
  [
    "a vector of 1535",
    "openai",
    stub(200, openaiAnswer(base64Of(1535), { prompt_tokens: 3 })),
    3,
  ],
  ["a vector of 1537", "gemini", stub(200, geminiAnswer(numbers(1537))), null],
  [
    "a vector that is not base64",
    "openai",
    stub(200, openaiAnswer(`!!${QUERY}`, { prompt_tokens: 3 })),
    3,
  ],
  [
    "a vector holding NaN",
    "openai",
    stub(200, openaiAnswer(base64Of(1536, Number.NaN), { prompt_tokens: 3 })),
    3,
  ],
  [
    "a string in the vector",
    "gemini",
    stub(200, geminiAnswer(Array<string>(1536).fill("1"))),
    null,
  ],
  ["no usage", "openai", stub(200, openaiAnswer(base64Of(1536))), null],
  [
    "a negative count",
    "openai",
    stub(200, openaiAnswer(base64Of(1536), { prompt_tokens: -1 })),
    null,
  ],
  [
    "a fractional count",
    "openai",
    stub(200, openaiAnswer(base64Of(1536), { prompt_tokens: 2.5 })),
    null,
  ],
  [
    "a count above the ceiling",
    "openai",
    stub(200, openaiAnswer(base64Of(1536), { prompt_tokens: 8193 })),
    null,
  ],
  ["a 201", "gemini", stub(201, ""), null],
  [
    "an answer over the cap",
    "openai",
    failing(
      new GuardedFetchError(
        "too_large",
        "over 64 KiB",
        undefined,
        undefined,
        200,
      ),
    ),
    null,
  ],
];

function leaks(error: EmbeddingUnavailable): string {
  return [
    error.message,
    String(error),
    error.stack ?? "",
    JSON.stringify(error),
    inspect(error, { depth: null, showHidden: true }),
  ].join("\n");
}

async function failure(provider: Provider, fetch: Stub) {
  const error = await embedderOver(provider, fetch)
    .embed(QUERY)
    .catch((caught: unknown) => caught);
  expect(fetch).toHaveBeenCalledTimes(1); // one try: a retry loop would fail here
  expect(error).toBeInstanceOf(EmbeddingUnavailable);
  if (!(error instanceof EmbeddingUnavailable)) throw new Error("not raised");
  expect(error.provider).toBe(provider);
  expect(error.message).toContain(provider);
  expect(error.cause).toBeUndefined();
  expect(leaks(error)).not.toContain(KEY);
  expect(leaks(error)).not.toContain(QUERY);
  return error;
}

describe("every failure is an EmbeddingUnavailable with no key and no answer text", () => {
  it.each(NOT_BILLED)(
    "on %s from %s",
    async (_name, provider, fetch, status) => {
      const error = await failure(provider, fetch);
      expect([error.status, error.billed]).toEqual([status, null]);
    },
  );

  it.each(BILLED)(
    "on %s from %s, billed",
    async (_name, provider, fetch, stated) => {
      const error = await failure(provider, fetch);
      const sent = provider === "gemini" ? `${GEMINI_PREFIX}${QUERY}` : QUERY;
      expect(error.billed).toEqual(
        stated === null
          ? {
              tokens: Math.ceil(sent.length / 4),
              tokens_estimated: true,
              duration_ms: numberMatcher,
            }
          : {
              tokens: stated,
              tokens_estimated: false,
              duration_ms: numberMatcher,
            },
      );
      expect(error.billed?.duration_ms).toBe(37);
    },
  );

  it.each([
    ["openai", ""],
    ["openai", "  \n "],
    ["openai", "a".repeat(32769)],
    // The prefix counts: 29 characters more than the query.
    ["gemini", "a".repeat(32740)],
  ] as const)(
    "refuses a %s query that is empty or too long to be one before any request",
    async (provider, text) => {
      const fetch = vi.fn<typeof guardedFetch>();
      const error = await embedderOver(provider, fetch)
        .embed(text)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(EmbeddingUnavailable);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

describe("the key", () => {
  it("is in no rendering of the embedder", () => {
    const embedder = embedderOver("openai", stub(200, ""));
    for (const text of [
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- the test is that no rendering holds the key
      String(embedder),
      JSON.stringify(embedder),
      inspect(embedder, { depth: null, showHidden: true }),
    ])
      expect(text).not.toContain(KEY);
  });

  it.each(["", "two words", "line\nbreak", "café"])(
    "is refused when it cannot be one header value: %j",
    (apiKey) => {
      expect(() =>
        createQueryEmbedder({
          provider: "openai",
          model: MODELS.openai,
          apiKey,
          fetch: stub(200, ""),
        }),
      ).toThrow(/API key/);
    },
  );
});
