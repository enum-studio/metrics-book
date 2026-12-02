import { DrizzleQueryError } from "drizzle-orm";

/*
 * What a failed query may say, to a log and to a person. A DrizzleQueryError's
 * message and stack hold the query's parameters: a session token, a reset
 * code, an email. So neither is ever kept; only what Postgres itself reports.
 */

/** user_groups_count_check's bound, checked before the write as well (auth.ts). */
export const MAX_GROUPS = 256;
export const TOO_MANY_GROUPS = `A person can be in at most ${String(MAX_GROUPS)} of the provider's groups.`;

/** Each CHECK constraint on Better Auth's tables, as a sentence (drizzle/0003 and 0004). */
const CONSTRAINT_SENTENCES: Record<string, string> = {
  user_name_length_check: "A name can be at most 256 characters.",
  user_email_length_check: "An email address can be at most 254 characters.",
  user_image_length_check:
    "A picture's address can be at most 2048 characters.",
  user_groups_count_check: TOO_MANY_GROUPS,
};

type PostgresError = { code: string; constraint?: string; message: string };

/** Better Auth wraps errors, so the query's own is looked for along the cause chain. */
function queryErrorIn(error: unknown): DrizzleQueryError | undefined {
  let current = error;
  for (let depth = 0; depth < 10 && current instanceof Error; depth += 1) {
    if (current instanceof DrizzleQueryError) return current;
    current = current.cause;
  }
  return undefined;
}

function postgresErrorOf(query: DrizzleQueryError): PostgresError | undefined {
  const cause: unknown = query.cause;
  if (
    !(cause instanceof Error) ||
    !("code" in cause) ||
    typeof cause.code !== "string"
  )
    return undefined;
  const constraint =
    "constraint" in cause && typeof cause.constraint === "string"
      ? cause.constraint
      : undefined;
  return { code: cause.code, constraint, message: cause.message };
}

/**
 * An error as log fields. For a failed query: its SQLSTATE, constraint and
 * Postgres's message, except for a data exception (class 22), whose message
 * quotes the value it refused ('invalid input syntax for type integer: "..."').
 */
export function describeError(error: unknown): Record<string, string> {
  const query = queryErrorIn(error);
  if (query === undefined)
    return {
      error:
        error instanceof Error ? (error.stack ?? error.message) : String(error),
    };
  const postgres = postgresErrorOf(query);
  if (postgres === undefined) return { error: "database query failed" };
  return {
    error: "database query failed",
    sqlstate: postgres.code,
    ...(postgres.constraint === undefined
      ? {}
      : { constraint: postgres.constraint }),
    ...(postgres.code.startsWith("22") ? {} : { cause: postgres.message }),
  };
}

/** The sentence for a CHECK constraint a write broke, if it is one of ours. */
export function refusalFor(error: unknown): string | undefined {
  const query = queryErrorIn(error);
  const constraint =
    query === undefined ? undefined : postgresErrorOf(query)?.constraint;
  return constraint === undefined
    ? undefined
    : CONSTRAINT_SENTENCES[constraint];
}
