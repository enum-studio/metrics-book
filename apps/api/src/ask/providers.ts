import { createGuardedFetch } from "../http/guarded-fetch.js";
import { createClaude } from "./claude.js";
import { createGemini } from "./gemini.js";
import { createOpenAi } from "./openai.js";
import type { AskProvider } from "./provider.js";
import type { AskSettings } from "./settings.js";

/** How long a model may take to answer (decision 9). */
export const MODEL_DEADLINE_MS = 20_000;
/** More than 2,000 output tokens and what a provider sends around them. */
const ANSWER_MOST_BYTES = 256 * 1024;

const CLIENTS = {
  anthropic: createClaude,
  openai: createOpenAi,
  gemini: createGemini,
};

/**
 * The chosen provider, asked through the guarded fetcher with the longer
 * deadline, which nothing else in the api has.
 */
export function createAskProvider(
  { provider, model }: AskSettings,
  apiKey: string,
): AskProvider {
  return CLIENTS[provider]({
    apiKey,
    model,
    fetch: createGuardedFetch({
      timeoutMs: MODEL_DEADLINE_MS,
      maxBytes: ANSWER_MOST_BYTES,
    }),
  });
}
