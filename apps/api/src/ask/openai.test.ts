import { describe, expect, it, vi } from "vitest";
import type { guardedFetch } from "../http/guarded-fetch.js";
import { createOpenAi } from "./openai.js";

const input = {
  instructions: "Choose.",
  list: "b1 | a block",
  question: "Today is 2026-01-05.\nQuestion: sales?",
  schema: { type: "object" },
  maxOutputTokens: 2000,
};
const said = (part: Record<string, unknown>) => [
  { type: "reasoning" },
  { type: "message", content: [part] },
];
const answer = (over: Record<string, unknown> = {}) => ({
  model: "gpt-6-luna",
  status: "completed",
  incomplete_details: null,
  output: said({ type: "output_text", text: '{"outcome":"none"}' }),
  usage: {
    input_tokens: 15_100,
    input_tokens_details: { cached_tokens: 15_000, cache_write_tokens: 60 },
    output_tokens: 90,
  },
  ...over,
});
const fetchOf = (status: number, body: string) =>
  vi.fn<typeof guardedFetch>(() =>
    Promise.resolve(new Response(body, { status })),
  );
const openai = (fetch: typeof guardedFetch) =>
  createOpenAi({ apiKey: "test-key", model: "gpt-6-luna", fetch });
const asked = (over: Record<string, unknown>) =>
  openai(fetchOf(200, JSON.stringify(answer(over)))).ask(input);

describe("createOpenAi", () => {
  it("sends one request that stores nothing, the list before the question", async () => {
    const fetch = fetchOf(200, JSON.stringify(answer()));
    const got = await openai(fetch).ask(input);
    // Cached and written tokens are parts of the input OpenAI counts.
    expect(got).toEqual({
      reply: { outcome: "none" },
      model: "gpt-6-luna",
      usage: { input: 40, cache_write: 60, cache_read: 15_000, output: 90 },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    expect(init?.headers?.authorization).toBe("Bearer test-key");
    expect(JSON.parse(init?.body ?? "")).toEqual({
      model: "gpt-6-luna",
      store: false,
      max_output_tokens: 2000,
      instructions: "Choose.",
      input: [
        { role: "developer", content: "b1 | a block" },
        { role: "user", content: input.question },
      ],
      reasoning: { effort: "low" },
      text: {
        format: {
          type: "json_schema",
          name: "reply",
          strict: true,
          schema: input.schema,
        },
      },
    });
  });

  it.each([
    [{ output: said({ type: "refusal", refusal: "no" }) }, "refused"],
    [
      {
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
      },
      "refused",
    ],
    [
      {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      },
      "cut_off",
    ],
    [{ status: "failed" }, "unavailable"],
    [{ status: "in_progress" }, "unreadable"],
    [{ output: said({ type: "output_text", text: "Sure" }) }, "unreadable"],
  ])("reports %j with what it was billed", async (over, why) => {
    const got = await asked(over);
    expect(got).toMatchObject({ why, usage: { output: 90 } });
    expect(got).not.toHaveProperty("reply");
  });

  it("reports a refused request without the provider's words", async () => {
    const got = await openai(
      fetchOf(429, '{"error":{"message":"sales?"}}'),
    ).ask(input);
    expect(got).toEqual({ why: "unavailable", status: 429 });
  });

  it("reports a failed request without its cause", async () => {
    const fetch = vi.fn<typeof guardedFetch>(() =>
      Promise.reject(new Error("test-key")),
    );
    expect(await openai(fetch).ask(input)).toEqual({ why: "unavailable" });
  });

  it("refuses a key that is not one header value", () => {
    expect(() =>
      createOpenAi({ apiKey: "a b", model: "m", fetch: fetchOf(200, "") }),
    ).toThrow(/header value/);
  });
});
