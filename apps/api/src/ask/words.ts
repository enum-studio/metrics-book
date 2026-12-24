import type { Answer, Gap } from "./build.js";

// The sentences a person reads about an answer
// (docs/specs/2026-12-23-ask-in-search.md, decision 3). The model writes none
// of them: each is composed from a governed name or the person's own word.

export const PART = "This answers only part of your question.";
export const NONE = "Your data cannot answer this.";

/** One thing that is missing; `nothing` where no block is shown at all. */
export function sentenceOf(
  { code, metric, field, typed }: Gap,
  nothing = false,
): string {
  if (code === "not_measured") {
    if (nothing) return "What you asked for is not measured.";
    return metric === undefined
      ? "Part of what you asked for is not measured."
      : `What you asked for is not measured. This shows ${metric} instead.`;
  }
  if (code === "not_split_by") {
    const by = field ?? "what you asked";
    return metric === undefined
      ? `Not split by ${by}.`
      : `${metric} is not split by ${by}.`;
  }
  if (code === "not_over_time")
    return "Shown as a table for the whole period, not over time.";
  if (code === "no_forecast") return "There is no forecast.";
  if (code === "cannot_change") return "This cannot change or send anything.";
  if (code === "will_not_list_people") return "This does not list people.";
  if (code === "value_not_found")
    return typed === undefined
      ? "A value you named was not found."
      : `No value matches "${typed}".`;
  if (code === "not_narrowed")
    return `Not narrowed to ${typed ?? field ?? "what you named"}.`;
  return "Something else you asked for is not here.";
}

/**
 * What stands above the block, or instead of it; null when what is drawn
 * answers all of it. With no answer, "something else" adds nothing to the
 * sentence that already says so.
 */
export function bannerOf(answer: Pick<Answer, "outcome" | "gaps">) {
  const none = answer.outcome === "none";
  const said = answer.gaps.filter(
    ({ code }) => !(none && code === "something_else"),
  );
  if (!none && said.length === 0) return null;
  return {
    heading: none ? NONE : PART,
    lines: [...new Set(said.map((gap) => sentenceOf(gap, none)))],
  };
}
