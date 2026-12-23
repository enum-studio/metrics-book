import { z } from "zod";
import type { guardedFetch } from "../http/guarded-fetch.js";
import type { AskProvider, ProviderAnswer, Usage } from "./provider.js";

const URL = "https://api.anthropic.com/v1/messages";
const VERSION = "2023-06-01";

const count = z.number().int().min(0).max(10_000_000);
const Answer = z.object({
  model: z.string().min(1).max(100),
  stop_reason: z.string().nullable(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z.object({
    input_tokens: count,
    cache_creation_input_tokens: count.nullish(),
    cache_read_input_tokens: count.nullish(),
    output_tokens: count,
  }),
});

/**
 * Claude, asked once with the operator's key. `fetch` is the guarded fetcher;
 * the key lives in this closure and goes to one request header. The list is
 * marked for the 5 minute prompt cache. An answer's text is never put in an
 * error: it can echo the question.
 */
export function createClaude({
  apiKey,
  model,
  fetch: send,
}: {
  apiKey: string;
  model: string;
  fetch: typeof guardedFetch;
}): AskProvider {
  if (!/^[!-~]+$/.test(apiKey))
    throw new Error(
      "the Anthropic API key must be one header value of visible ASCII",
    );
  return {
    async ask({
      instructions,
      list,
      question,
      schema,
      maxOutputTokens,
      signal,
    }): Promise<ProviderAnswer> {
      let response: Response;
      try {
        response = await send(URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anthropic-version": VERSION,
            "x-api-key": apiKey,
          },
          body: JSON.stringify({
            model,
            max_tokens: maxOutputTokens,
            system: [
              { type: "text", text: instructions },
              {
                type: "text",
                text: list,
                cache_control: { type: "ephemeral" },
              },
            ],
            messages: [{ role: "user", content: question }],
            output_config: {
              format: { type: "json_schema", schema },
              effort: "low",
            },
          }),
          ...(signal && { signal }),
        });
      } catch {
        // The cause is dropped on purpose: a transport error can hold the request.
        return { why: "unavailable" };
      }
      if (response.status !== 200)
        return { why: "unavailable", status: response.status };
      let body: unknown;
      try {
        body = JSON.parse(await response.text());
      } catch {
        return { why: "unreadable" };
      }
      const read = Answer.safeParse(body);
      if (!read.success) return { why: "unreadable" };
      const { data } = read;
      const usage: Usage = {
        input: data.usage.input_tokens,
        cache_write: data.usage.cache_creation_input_tokens ?? 0,
        cache_read: data.usage.cache_read_input_tokens ?? 0,
        output: data.usage.output_tokens,
      };
      const billed = { model: data.model, usage };
      if (data.stop_reason === "refusal") return { why: "refused", ...billed };
      if (data.stop_reason === "max_tokens")
        return { why: "cut_off", ...billed };
      if (data.stop_reason !== "end_turn")
        return { why: "unreadable", ...billed };
      const text = data.content
        .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
        .join("");
      try {
        return { reply: JSON.parse(text) as unknown, ...billed };
      } catch {
        return { why: "unreadable", ...billed };
      }
    },
  };
}
