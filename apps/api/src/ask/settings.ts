import {
  projectFileValidator,
  readAccessFile,
} from "../access/project-access.js";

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
 * no limits and search spends as before (decisions 10 and 11).
 */
export const readAskSettings = (projectRoot: string): AskSettings | null =>
  readAccessFile(projectRoot, "stack.yml", STACK).ask_in_search ?? null;
