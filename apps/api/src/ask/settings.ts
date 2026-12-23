import {
  projectFileValidator,
  readAccessFile,
} from "../access/project-access.js";
import { askPrice } from "./prices.js";

export const ASK_PROVIDERS = ["anthropic", "openai", "gemini"] as const;
export type AskSettings = {
  provider: (typeof ASK_PROVIDERS)[number];
  model: string;
};

const STACK = projectFileValidator<{ ask_in_search?: AskSettings }>({
  type: "object",
  properties: {
    ask_in_search: {
      type: "object",
      required: ["provider", "model"],
      additionalProperties: false,
      properties: {
        provider: { enum: ASK_PROVIDERS },
        model: { type: "string", minLength: 1 },
      },
    },
  },
});

/**
 * stack.yml's ask_in_search block, or null: Ask AI in search is off, there are
 * no limits and search spends as before (decisions 10 and 11). A project open
 * without a sign-in cannot turn it on, and a model the core has no price for
 * cannot be asked: the api refuses to start on either.
 */
export function readAskSettings(
  projectRoot: string,
  openToAnyone: boolean,
): AskSettings | null {
  const asked =
    readAccessFile(projectRoot, "stack.yml", STACK).ask_in_search ?? null;
  if (asked !== null && openToAnyone)
    throw new Error("Anonymous access cannot turn Ask AI in search on");
  if (asked !== null) askPrice(asked);
  return asked;
}
