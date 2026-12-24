import { describe, expect, it, vi } from "vitest";
import type { guardedFetch } from "../http/guarded-fetch.js";
import { createGemini } from "./gemini.js";

const input = {
  instructions: "Choose.",
  list: "b1 | a block",
  question: "Today is 2026-01-05.\nQuestion: sales?",
  schema: { type: "object" },
  maxOutputTokens: 2000,
};
const candidate = (finishReason: string, text = '{"outcome":"none"}') => ({
  finishReason,
  content: { parts: [{ text: "Hm.", thought: true }, { text }] },
});
const answer = (over: Record<string, unknown> = {}) => ({
  modelVersion: "gemini-3.8-flash",
  candidates: [candidate("STOP")],
  usageMetadata: {
    promptTokenCount: 15_040,
    cachedContentTokenCount: 15_000,
    candidatesTokenCount: 90,
    thoughtsTokenCount: 200,
  },
  ...over,
});
const fetchOf = (status: number, body: string) =>
  vi.fn<typeof guardedFetch>(() =>
    Promise.resolve(new Response(body, { status })),
  );
const gemini = (fetch: typeof guardedFetch) =>
  createGemini({ apiKey: "test-key", model: "gemini-3.8-flash", fetch });
const asked = (over: Record<string, unknown>) =>
  gemini(fetchOf(200, JSON.stringify(answer(over)))).ask(input);

describe("createGemini", () => {
  it("sends one request that stores nothing, and counts thinking as output", async () => {
    const fetch = fetchOf(200, JSON.stringify(answer()));
    const got = await gemini(fetch).ask(input);
    // The thought is not part of the answer; cached is part of the prompt.
    expect(got).toEqual({
      reply: { outcome: "none" },
      model: "gemini-3.8-flash",
      usage: { input: 40, cache_write: 0, cache_read: 15_000, output: 290 },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
    );
    expect(init?.headers?.["x-goog-api-key"]).toBe("test-key");
    expect(JSON.parse(init?.body ?? "")).toEqual({
      systemInstruction: {
        parts: [{ text: "Choose." }, { text: "b1 | a block" }],
      },
      contents: [{ role: "user", parts: [{ text: input.question }] }],
      generationConfig: {
        maxOutputTokens: 2000,
        responseMimeType: "application/json",
        responseJsonSchema: input.schema,
        thinkingConfig: { thinkingLevel: "LOW" },
      },
      store: false,
    });
  });

  it.each([
    [{ candidates: [candidate("SAFETY")] }, "refused"],
    [{ candidates: [], promptFeedback: { blockReason: "OTHER" } }, "refused"],
    [{ candidates: [candidate("MAX_TOKENS")] }, "cut_off"],
    // Thinking used the whole output limit, so there is no text at all.
    [{ candidates: [{ finishReason: "MAX_TOKENS" }] }, "cut_off"],
    [{ candidates: [candidate("MALFORMED_FUNCTION_CALL")] }, "unreadable"],
    [{ candidates: [candidate("STOP", "Sure")] }, "unreadable"],
    [{ candidates: undefined }, "unreadable"],
  ])("reports %j with what it was billed", async (over, why) => {
    const got = await asked(over);
    expect(got).toMatchObject({ why, usage: { output: 290 } });
    expect(got).not.toHaveProperty("reply");
  });

  it("reads a count Google left out as 0", async () => {
    const got = await asked({ usageMetadata: { promptTokenCount: 40 } });
    expect(got).toMatchObject({
      usage: { input: 40, cache_write: 0, cache_read: 0, output: 0 },
    });
  });

  it("reports a refused request without the provider's words", async () => {
    const got = await gemini(
      fetchOf(429, '{"error":{"message":"sales?"}}'),
    ).ask(input);
    expect(got).toEqual({ why: "unavailable", status: 429 });
  });

  it("reports a failed request without its cause", async () => {
    const fetch = vi.fn<typeof guardedFetch>(() =>
      Promise.reject(new Error("test-key")),
    );
    expect(await gemini(fetch).ask(input)).toEqual({ why: "unavailable" });
  });

  it("refuses a key that is not one header value", () => {
    expect(() =>
      createGemini({ apiKey: "a\nb", model: "m", fetch: fetchOf(200, "") }),
    ).toThrow(/header value/);
  });
});
