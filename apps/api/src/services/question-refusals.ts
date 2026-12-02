import { ServiceError, unavailable } from "./query.js";

/** Invalid text representation, untranslatable or unsupported character. */
const UNSTORABLE = new Set(["22P02", "22P05", "22021"]);

const invalid =
  (field: string, message: string, rule: string, suggestion: string) => () =>
    new ServiceError(400, "invalid_body", message, undefined, {
      field,
      rule,
      suggestion,
    });

/**
 * What a person reads back for each question or answer constraint that
 * refused their write (docs/decisions/saved_usage_questions.md). The
 * database decides; this only names the rule.
 */
const REFUSALS: Record<string, () => ServiceError> = {
  question_title_check: invalid(
    "title",
    "Use a title of 1 to 200 characters with no control characters.",
    "1 to 200 characters after trimming, no control characters",
    "Ask the question in one line, such as Why did net sales drop in March?",
  ),
  question_body_check: invalid(
    "body",
    "Use a body of 1 to 10000 characters with no control characters other than newline and tab, or leave it out.",
    "null or 1 to 10000 characters, no control characters except newline and tab",
    "Leave body out, shorten it, or remove the control characters.",
  ),
  question_resource_key_check: invalid(
    "resource_key",
    "Use the resource's name: dataset.metric, a dataset, a page path or a report path ending .html.",
    "a bare resource name of its kind",
    "Use the key search or the catalog returns, without a kind: prefix.",
  ),
  question_asked_client_check: invalid(
    "asked_client",
    "The agent's client name cannot be stored.",
    "1 to 80 characters, no control characters",
    "Rename the OAuth client and ask again.",
  ),
  answer_body_check: invalid(
    "body",
    "Use an answer of 1 to 10000 characters with no control characters other than newline and tab.",
    "1 to 10000 characters, no control characters except newline and tab",
    "Write the answer in plain text, keep it under 10000 characters and remove the control characters.",
  ),
  answer_verified_uidx: () =>
    new ServiceError(
      409,
      "questions.already_verified",
      "Another answer was verified at the same time. Read the question and try again.",
      undefined,
      {
        field: "id",
        rule: "one verified answer per question",
        suggestion: "Read the question again with GET /api/v1/questions/{id}.",
      },
    ),
  question_rate: () =>
    new ServiceError(
      429,
      "questions.rate_limited",
      "You have asked 50 questions in the last 24 hours. Ask again tomorrow.",
      3600,
      {
        field: "questions",
        value: 50,
        rule: "at most 50 questions a day per person",
        suggestion:
          "Search the definitions first, then ask the remaining question tomorrow.",
      },
    ),
  unstorable: invalid(
    "body",
    "Send text without NUL or other characters Postgres cannot store.",
    "storable UTF-8 text",
    "Remove control characters from the title and body.",
  ),
};

/** A ServiceError as it is, a constraint refusal by name, and anything else as unavailable. */
export function questionRefusal(cause: unknown): ServiceError {
  if (cause instanceof ServiceError) return cause;
  const failure =
    typeof cause === "object" && cause !== null
      ? (cause as { constraint?: unknown; code?: unknown })
      : {};
  const name = UNSTORABLE.has(String(failure.code))
    ? "unstorable"
    : String(failure.constraint);
  return REFUSALS[name]?.() ?? unavailable(cause);
}
