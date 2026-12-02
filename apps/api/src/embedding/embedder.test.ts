import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { guardedFetch } from "../http/guarded-fetch.js";
import { GEMINI_QUERY_PREFIX, createQueryEmbedder } from "./embedder.js";

const ANSWER = JSON.stringify({
  data: [{ index: 0, embedding: Buffer.alloc(1536 * 4, 1).toString("base64") }],
  usage: { prompt_tokens: 4 },
});

function embedderWith() {
  const fetch = vi.fn<typeof guardedFetch>(() =>
    Promise.resolve(new Response(ANSWER)),
  );
  const clock = { now: 0 };
  const embedder = createQueryEmbedder({
    provider: "openai",
    model: "text-embedding-3-large",
    apiKey: "throwaway",
    fetch,
    now: () => clock.now,
  });
  return { embedder, fetch, clock };
}

describe("the query cache", () => {
  it("answers a repeat from memory, without a request or a cost", async () => {
    const { embedder, fetch } = embedderWith();

    const first = await embedder.embed("net sales");
    const second = await embedder.embed("  net   sales\n");

    expect(fetch).toHaveBeenCalledTimes(1);
    expect([first.cached, second.cached]).toEqual([false, true]);
    expect(second.vector).toEqual(first.vector);
    expect([second.tokens, second.tokens_estimated]).toEqual([0, false]);
  });

  it("sends the normalised text, so both spellings are one question", async () => {
    const { embedder, fetch } = embedderWith();
    await embedder.embed("  net   sales\n");
    const [, init] = fetch.mock.calls[0] ?? [];
    expect(JSON.parse(init?.body ?? "")).toMatchObject({ input: "net sales" });
  });

  it("keeps an entry 5 minutes", async () => {
    const { embedder, fetch, clock } = embedderWith();
    await embedder.embed("net sales");
    clock.now = 5 * 60_000 - 1;
    await embedder.embed("net sales");
    expect(fetch).toHaveBeenCalledTimes(1);
    clock.now = 5 * 60_000;
    await embedder.embed("net sales");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("holds 256 entries and drops the least recently used", async () => {
    const { embedder, fetch } = embedderWith();
    for (let index = 0; index < 256; index++)
      await embedder.embed(`q${String(index)}`);
    await embedder.embed("q0"); // q1 is now the oldest
    await embedder.embed("q256");
    expect(fetch).toHaveBeenCalledTimes(257);
    await embedder.embed("q0");
    expect(fetch).toHaveBeenCalledTimes(257);
    await embedder.embed("q1");
    expect(fetch).toHaveBeenCalledTimes(258);
  });

  it("does not remember a failure", async () => {
    const { embedder, fetch } = embedderWith();
    fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
    await expect(embedder.embed("net sales")).rejects.toThrow(/HTTP 500/);
    await embedder.embed("net sales");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("fails at build, not at the first usage row, for a model with no price", () => {
    const build = (model: string) => () =>
      createQueryEmbedder({
        provider: "openai",
        model,
        apiKey: "throwaway",
        fetch: vi.fn<typeof guardedFetch>(),
      });
    expect(build("text-embedding-3-small")).toThrow(/no price/);
    expect(build("text-embedding-3-large")).not.toThrow();
  });
});

describe("the Gemini query prefix", () => {
  it("equals the runner's", () => {
    const python = readFileSync(
      new URL(
        "../../../../stack/runner/src/metrics_book_runner/catalog/embed.py",
        import.meta.url,
      ),
      "utf8",
    );
    const found = /"query": "(.*)\{text\}"/.exec(python);
    expect(found?.[1]).toBe(GEMINI_QUERY_PREFIX);
  });
});
