import type { operations } from "../api/schema";

type PolicyTag =
  operations["get_policy_tag"]["responses"][200]["content"]["application/json"];
export type Mask = PolicyTag["mask"];
export type Aggregates = PolicyTag["aggregates"];

/** What a reader gets in place of a masked value, after "You see" or on its own. */
export function maskResult({
  mask,
  round_step: step,
}: Pick<PolicyTag, "mask" | "round_step">): string {
  switch (mask) {
    case "sha256":
      return "a hash";
    case "sha256_number":
      return "a stand-in number";
    case "null":
      return "nothing";
    case "constant":
      return "the word (masked)";
    case "round":
      return step === null
        ? "a rounded number"
        : `the number rounded down to the nearest ${new Intl.NumberFormat("en").format(BigInt(step))}`;
    case "last4":
      return "the last four characters";
    case "year":
      return "the year only";
    case "deny":
      return "a refusal";
  }
}

/** What that means for someone who works with the column. */
export function maskMeaning(mask: Mask): string {
  switch (mask) {
    case "sha256":
    case "sha256_number":
      return "The same value always gives the same stand-in, so rows still match and count, but nobody can read the value.";
    case "null":
      return "The column is there, with every value left empty.";
    case "constant":
      return "Every value reads the same, so it says only that there is one.";
    case "round":
      return "The number is cut to its step, so the size shows and the exact value does not.";
    case "last4":
      return "Enough to check a value you already know, and no more.";
    case "year":
      return "The date is cut to its year.";
    case "deny":
      return "Any question that reads the column is refused.";
  }
}

/** Whether totals over the column still work for someone who sees the mask. */
export const TOTALS: Record<Aggregates, { label: string; meaning: string }> = {
  allowed: {
    label: "All",
    meaning: "Counts, sums and averages are worked out on the real values.",
  },
  count_only: {
    label: "Counts only",
    meaning: "Rows can be counted. Sums, averages and extremes are refused.",
  },
  deny: {
    label: "None",
    meaning: "No total over the column is answered.",
  },
};

export const sentenceCase = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);
