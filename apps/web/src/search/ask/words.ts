import type { AskAnswer, AskUse } from "./data";
import { money } from "../../settings/ai-spending-data";

// The sentences of the panel (docs/specs/2026-12-23-ask-in-search.md,
// decisions 2, 3 and 10). The model writes none of them.

const PROVIDERS = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google",
} as const;

/** The button's words, with the name a project gives the assistant. */
export const askLabel = (name: string | undefined) => `Ask ${name ?? "AI"}`;

export const silent = (name: string | undefined) =>
  `${name ?? "The assistant"} did not answer.`;

/**
 * What pressing the button sends, to whom, and what is left of the month. Under
 * a name of its own, first that it is an AI, which "Ask AI" says by itself.
 */
export function sends(
  {
    provider,
    spent_micro_usd: spent,
    limit_micro_usd: limit,
  }: AskUse & { provider: NonNullable<AskUse["provider"]> },
  locale: string,
  name?: string,
): string {
  const who = name === undefined ? "" : `${name} is an AI. `;
  const of = limit === null ? "" : ` of your ${money(limit, locale)}`;
  return `${who}Your question and the names of pages and metrics go to ${PROVIDERS[provider]}. No figures do. You have used ${money(spent, locale)}${of} this month.`;
}

const listed = (names: readonly string[]) =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

const COMPARED = {
  prior_period: "compared with the period before",
  prior_year: "compared with the year before",
  none: "compared with nothing",
} as const;

/**
 * How the question was read: metrics, split, values, period. It is all there is
 * against an answer to another question, so nothing may shorten it.
 */
export function readAs(
  { read_as: read, filters, selection, compare }: AskAnswer,
  period: string | undefined,
  nameOf: (value: string, field: string) => string,
): string {
  return [
    listed(read?.metrics ?? []),
    read === undefined || read.by.length === 0 ? "" : `by ${listed(read.by)}`,
    ...(filters ?? selection?.values ?? []).map(
      ({ field, label, values }) =>
        `${label}: ${values.map((value) => nameOf(value, field)).join(" or ")}`,
    ),
    read?.dated === "none"
      ? "all dates"
      : period === undefined
        ? ""
        : `${period.replaceAll("_", " ")}${read?.dated === "some" ? " where a metric has a date" : ""}`,
    compare ? COMPARED[compare] : "",
  ]
    .filter((part) => part !== "")
    .join(", ");
}

/** Which limit was reached, and when questions start again. */
export function limitWords(
  { limit, resets_at: at }: AskAnswer,
  locale: string,
): { heading: string; line: string } {
  const heading =
    limit === "person_month"
      ? "You have used your questions for this month."
      : limit === "project_month"
        ? "Everybody's questions for this month are used."
        : "Everybody's questions for today are used.";
  const day = limit === "project_day";
  const when = new Intl.DateTimeFormat(
    locale,
    day
      ? { hour: "2-digit", minute: "2-digit" }
      : { day: "numeric", month: "long" },
  );
  const again =
    at === undefined
      ? ""
      : `They start again ${day ? "at" : "on"} ${when.format(new Date(at))}. `;
  return { heading, line: `${again}Search still works.` };
}
