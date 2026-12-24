import { z } from "zod";
import type { guardedFetch } from "../http/guarded-fetch.js";
import type { AskProvider, ProviderAnswer, Usage } from "./provider.js";
import { headerKey, postJson, replyIn, tokenCount } from "./send.js";

const URL = "https://api.openai.com/v1/responses";

const Answer = z.object({
  model: z.string().min(1).max(100),
  status: z.string(),
  incomplete_details: z.object({ reason: z.string().optional() }).nullish(),
  output: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(z.object({ type: z.string(), text: z.string().optional() }))
        .optional(),
    }),
  ),
  usage: z.object({
    input_tokens: tokenCount,
    input_tokens_details: z
      .object({
        cached_tokens: tokenCount.nullish(),
        cache_write_tokens: tokenCount.nullish(),
      })
      .nullish(),
    output_tokens: tokenCount,
  }),
});

/**
 * The counts as ours. OpenAI lists cached and written tokens as parts of
 * input_tokens, and reasoning as part of output_tokens.
 */
function usageOf({ usage }: z.infer<typeof Answer>): Usage {
  const read = usage.input_tokens_details?.cached_tokens ?? 0;
  const written = usage.input_tokens_details?.cache_write_tokens ?? 0;
  return {
    input: Math.max(0, usage.input_tokens - read - written),
    cache_write: written,
    cache_read: read,
    output: usage.output_tokens,
  };
}

/**
 * OpenAI, asked once with the operator's key, with nothing stored on their
 * side. `fetch` is the guarded fetcher.
 */
export function createOpenAi({
  apiKey,
  model,
  fetch: send,
}: {
  apiKey: string;
  model: string;
  fetch: typeof guardedFetch;
}): AskProvider {
  const authorization = `Bearer ${headerKey("OpenAI", apiKey)}`;
  return {
    async ask({
      instructions,
      list,
      question,
      schema,
      maxOutputTokens,
      signal,
    }): Promise<ProviderAnswer> {
      const posted = await postJson(
        send,
        URL,
        { authorization },
        {
          model,
          store: false,
          max_output_tokens: maxOutputTokens,
          instructions,
          // The list before the question, so the unchanged part is cached.
          input: [
            { role: "developer", content: list },
            { role: "user", content: question },
          ],
          reasoning: { effort: "low" },
          text: {
            format: {
              type: "json_schema",
              name: "reply",
              strict: true,
              schema,
            },
          },
        },
        signal,
      );
      if (!("body" in posted)) return posted;
      const read = Answer.safeParse(posted.body);
      if (!read.success) return { why: "unreadable" };
      const { data } = read;
      const billed = { model: data.model, usage: usageOf(data) };
      const parts = data.output.flatMap((item) => item.content ?? []);
      if (parts.some((part) => part.type === "refusal"))
        return { why: "refused", ...billed };
      if (data.status === "incomplete") {
        const reason = data.incomplete_details?.reason;
        if (reason === "content_filter") return { why: "refused", ...billed };
        if (reason === "max_output_tokens")
          return { why: "cut_off", ...billed };
      }
      if (data.status === "failed") return { why: "unavailable", ...billed };
      if (data.status !== "completed") return { why: "unreadable", ...billed };
      const text = parts
        .flatMap((part) =>
          part.type === "output_text" ? [part.text ?? ""] : [],
        )
        .join("");
      return replyIn(text, billed);
    },
  };
}
