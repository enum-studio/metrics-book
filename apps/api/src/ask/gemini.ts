import { z } from "zod";
import type { guardedFetch } from "../http/guarded-fetch.js";
import type { AskProvider, ProviderAnswer, Usage } from "./provider.js";
import { headerKey, postJson, replyIn, tokenCount } from "./send.js";

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

/** Finish reasons that say Google would not answer. */
const REFUSALS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
]);

// Google leaves out a count that is 0.
const Answer = z.object({
  modelVersion: z.string().min(1).max(100),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  candidates: z
    .array(
      z.object({
        finishReason: z.string().optional(),
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                  thought: z.boolean().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  usageMetadata: z.object({
    promptTokenCount: tokenCount,
    cachedContentTokenCount: tokenCount.optional(),
    candidatesTokenCount: tokenCount.optional(),
    thoughtsTokenCount: tokenCount.optional(),
  }),
});

/**
 * The counts as ours. The prompt's count includes what came from the cache, and
 * thinking is counted apart from the answer and billed as output.
 */
function usageOf({ usageMetadata: used }: z.infer<typeof Answer>): Usage {
  const read = used.cachedContentTokenCount ?? 0;
  return {
    input: Math.max(0, used.promptTokenCount - read),
    cache_write: 0,
    cache_read: read,
    output: (used.candidatesTokenCount ?? 0) + (used.thoughtsTokenCount ?? 0),
  };
}

/**
 * Gemini, asked once with the operator's key through generateContent, with
 * nothing stored on Google's side. `fetch` is the guarded fetcher.
 */
export function createGemini({
  apiKey,
  model,
  fetch: send,
}: {
  apiKey: string;
  model: string;
  fetch: typeof guardedFetch;
}): AskProvider {
  const key = headerKey("Gemini", apiKey);
  const url = `${BASE}/${encodeURIComponent(model)}:generateContent`;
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
        url,
        { "x-goog-api-key": key },
        {
          // The list before the question, so the unchanged part is cached.
          systemInstruction: {
            parts: [{ text: instructions }, { text: list }],
          },
          contents: [{ role: "user", parts: [{ text: question }] }],
          generationConfig: {
            maxOutputTokens,
            responseMimeType: "application/json",
            responseJsonSchema: schema,
            thinkingConfig: { thinkingLevel: "LOW" },
          },
          store: false,
        },
        signal,
      );
      if (!("body" in posted)) return posted;
      const read = Answer.safeParse(posted.body);
      if (!read.success) return { why: "unreadable" };
      const { data } = read;
      const billed = { model: data.modelVersion, usage: usageOf(data) };
      const candidate = data.candidates?.[0];
      const reason = candidate?.finishReason ?? "";
      if (data.promptFeedback?.blockReason || REFUSALS.has(reason))
        return { why: "refused", ...billed };
      if (reason === "MAX_TOKENS") return { why: "cut_off", ...billed };
      if (reason !== "STOP") return { why: "unreadable", ...billed };
      const text = (candidate?.content?.parts ?? [])
        .flatMap((part) => (part.thought ? [] : [part.text ?? ""]))
        .join("");
      return replyIn(text, billed);
    },
  };
}
