import type { Provider } from "./prices.js";
import { priceMicroUsdPerMillionTokens } from "./prices.js";

export type SearchSettings = {
  provider: Provider;
  model: string;
  apiKey: string;
};

type Environment = Record<string, string | undefined>;

/**
 * The embedding provider, model and key search embeds a question with, or
 * null when search runs on words alone: no provider chosen, or no key for the
 * provider chosen. The provider and the model are checked first, so a typo or
 * an unpriced model fails at start even with no key. `mb build` bakes MB_SEARCH_PROVIDER and MB_SEARCH_MODEL
 * into the image from stack.yml (docs/decisions/catalog.md); the key is the
 * operator's own, and only the chosen provider's reaches the container.
 * A provider or model the build could not have written is a start-up error
 * that names the variable, never the key.
 */
export function readSearchSettings(
  environment: Environment,
): SearchSettings | null {
  const provider = environment.MB_SEARCH_PROVIDER;
  if (provider === undefined || provider === "") return null;
  if (provider !== "openai" && provider !== "gemini") {
    throw new Error(
      `MB_SEARCH_PROVIDER is ${JSON.stringify(provider)}; it is openai or gemini`,
    );
  }
  const model = environment.MB_SEARCH_MODEL;
  if (model === undefined || model === "") {
    throw new Error(
      `MB_SEARCH_MODEL is missing while MB_SEARCH_PROVIDER is ${provider}`,
    );
  }
  try {
    priceMicroUsdPerMillionTokens(provider, model);
  } catch (error) {
    throw new Error(
      `MB_SEARCH_MODEL ${JSON.stringify(model)} has no price: ${error instanceof Error ? error.message : "unpriced"}`,
    );
  }

  const apiKey =
    provider === "openai"
      ? environment.OPENAI_API_KEY
      : environment.GEMINI_API_KEY;
  if (apiKey === undefined || apiKey === "") return null;
  return { provider, model, apiKey };
}
