import { describe, expect, it, vi } from "vitest";
import type { guardedFetch } from "../http/guarded-fetch.js";
import { createClaude } from "./claude.js";

const input = {
  instructions: "Choose.",
  list: "b1 | a block",
  question: "Today is 2026-01-05.\nQuestion: sales?",
  schema: { type: "object" },
  maxOutputTokens: 2000,
};
const answer = (over: Record<string, unknown> = {}) => ({
  model: "claude-sonnet-5-6",
  stop_reason: "end_turn",
  content: [
    { type: "thinking", thinking: "" },
    { type: "text", text: '{"outcome":"none"}' },
  ],
  usage: {
    input_tokens: 20,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 15000,
    output_tokens: 90,
  },
  ...over,
});
const fetchOf = (status: number, body: string) =>
  vi.fn<typeof guardedFetch>(() =>
    Promise.resolve(new Response(body, { status })),
  );
const claude = (fetch: typeof guardedFetch) =>
  createClaude({ apiKey: "test-key", model: "claude-sonnet-5-6", fetch });

describe("createClaude", () => {
  it("sends one request with the list marked for the cache", async () => {
    const fetch = fetchOf(200, JSON.stringify(answer()));
    const got = await claude(fetch).ask(input);
    expect(got).toEqual({
      reply: { outcome: "none" },
      model: "claude-sonnet-5-6",
      usage: { input: 20, cache_write: 0, cache_read: 15000, output: 90 },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
    expect(init?.headers?.["x-api-key"]).toBe("test-key");
    const sent = JSON.parse(init?.body ?? "") as Record<string, unknown>;
    expect(sent).toMatchObject({
      model: "claude-sonnet-5-6",
      max_tokens: 2000,
      system: [
        { type: "text", text: "Choose." },
        {
          type: "text",
          text: "b1 | a block",
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: input.question }],
      output_config: { effort: "low", format: { type: "json_schema" } },
    });
    expect(Object.keys(sent).sort()).toEqual([
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "system",
    ]);
  });

  it.each([
    ["refusal", "refused"],
    ["max_tokens", "cut_off"],
    ["schema_enforcement_failed", "unreadable"],
  ])("reports %s with what it was billed", async (stop, why) => {
    const got = await claude(
      fetchOf(200, JSON.stringify(answer({ stop_reason: stop }))),
    ).ask(input);
    expect(got).toMatchObject({ why, usage: { output: 90 } });
    expect(got).not.toHaveProperty("reply");
  });

  it("reports an answer that is not JSON as unreadable", async () => {
    const content = [{ type: "text", text: "Sure, here you go" }];
    const got = await claude(
      fetchOf(200, JSON.stringify(answer({ content }))),
    ).ask(input);
    expect(got).toMatchObject({ why: "unreadable" });
  });

  it("reports a refused request without the provider's words", async () => {
    const got = await claude(
      fetchOf(429, '{"error":{"message":"sales?"}}'),
    ).ask(input);
    expect(got).toEqual({ why: "unavailable", status: 429 });
  });

  it("reports a failed request without its cause", async () => {
    const fetch = vi.fn<typeof guardedFetch>(() =>
      Promise.reject(new Error("test-key")),
    );
    expect(await claude(fetch).ask(input)).toEqual({ why: "unavailable" });
  });

  it("refuses a key that is not one header value", () => {
    expect(() =>
      createClaude({ apiKey: "a\nb", model: "m", fetch: fetchOf(200, "") }),
    ).toThrow(/header value/);
  });
});
