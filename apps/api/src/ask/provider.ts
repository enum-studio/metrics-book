// The one interface a model provider is asked through
// (docs/specs/2026-12-23-ask-in-search.md, decision 9). No provider's tools,
// agents, files or stored conversation is used: one request, one answer.

/** What a call used, in tokens, the same four numbers for every provider. */
export type Usage = {
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
};

export type Failure = "refused" | "cut_off" | "unreadable" | "unavailable";

export type ProviderAnswer =
  | { reply: unknown; model: string; usage: Usage }
  | { why: Failure; model?: string; usage?: Usage; status?: number };

export type ProviderInput = {
  instructions: string;
  /** What the person may see. The same text for the same rights, so it caches. */
  list: string;
  /** The message: today's date and the typed question. */
  question: string;
  schema: Record<string, unknown>;
  maxOutputTokens: number;
  signal?: AbortSignal;
};

export interface AskProvider {
  ask(input: ProviderInput): Promise<ProviderAnswer>;
}
