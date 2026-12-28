import {
  projectFileValidator,
  readAccessFile,
} from "../access/project-access.js";
import { askPrice } from "./prices.js";

export const ASK_PROVIDERS = ["anthropic", "openai", "gemini"] as const;
export type AskSettings = {
  provider: (typeof ASK_PROVIDERS)[number];
  model: string;
  /** What people call the assistant; without it the app says Ask AI. */
  name?: string;
};

/** The variable that holds each provider's key (core.yml). */
const KEY_NAMES = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
} as const;

/**
 * The operator's key for the chosen provider, or null: none is set, and Ask AI
 * answers that it is unavailable. It goes into one request header as it is, so
 * a value that could not is a start-up error that names the variable, never
 * the value.
 */
export function readAskKey(
  settings: AskSettings,
  environment: Record<string, string | undefined>,
): string | null {
  // Each read by its own name: the test of the secret manifest looks for that.
  const key = {
    anthropic: environment.ANTHROPIC_API_KEY,
    openai: environment.OPENAI_API_KEY,
    gemini: environment.GEMINI_API_KEY,
  }[settings.provider];
  if (key === undefined || key === "") return null;
  if (!/^[!-~]+$/.test(key))
    throw new Error(
      `${KEY_NAMES[settings.provider]} must be one header value of visible ASCII`,
    );
  return key;
}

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
        name: { type: "string", minLength: 1, maxLength: 24 },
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
