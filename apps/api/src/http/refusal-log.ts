import { auditRequestOf, ServiceError } from "../services/service-error.js";

/*
 * Where a refusal of 500 or more came from, as log fields. A refusal's
 * message, value and rule, and any cause's message, can quote what the
 * caller sent, a row, a masked value, a connection string or a database
 * user, so none of them is ever logged: only names, codes and stack frames.
 * The answer itself still carries the refusal's own fields to the caller.
 */

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
// A code or constraint is logged only in a shape no value takes: a Postgres
// SQLSTATE, a Node or undici code, or a lowercase snake_case name such as the
// core's own codes and a schema's constraint names. A hyphen, a dot or an
// at sign never passes, so no host, address or value such as DK-7731 does.
const CODE =
  /^(?:[0-9A-Z]{5}|E[A-Z0-9_]{2,40}|ERR_[A-Z0-9_]{1,60}|UND_ERR_[A-Z_]{1,40}|[a-z][a-z0-9_]{1,63})$/u;
// One frame: an optional function name of code characters, then a file or
// node location with its line and column. Anything else is dropped.
const FRAME =
  /^\s+at (?:(?:async )?[\w$.<>[\] ]{1,200} \()?((?:file:\/\/|node:|\/)[^\s()]{1,400}:\d+:\d+)\)?$/u;
const FRAMES = 8;
const CAUSES = 4;

/**
 * The first frames of an error's stack: function names and files only. The
 * header repeats the name and message, which may run over lines that look
 * like frames, so frames are read only after the message's end, the header's
 * first line is always dropped, and a line counts only in a frame's exact
 * form. A stack that does not hold its message gives nothing.
 */
function frames(error: Error): string {
  const stack = error.stack ?? "";
  const at = error.message === "" ? 0 : stack.indexOf(error.message);
  if (at < 0) return "";
  return stack
    .slice(at + error.message.length)
    .split("\n")
    .slice(1)
    .filter((line) => FRAME.test(line))
    .slice(0, FRAMES)
    .map((line) => line.trim().slice(3))
    .join(" < ");
}

/** A word a log may hold, or nothing: never free text. */
const word = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value) ? value : undefined;

/** One error of the cause chain: its class name, code and constraint, and where. */
function described(error: Error): string {
  const named = word(error.name, NAME) ?? "Error";
  const code = "code" in error ? word(error.code, CODE) : undefined;
  const constraint =
    "constraint" in error ? word(error.constraint, CODE) : undefined;
  return [
    named,
    ...(code === undefined ? [] : [`code=${code}`]),
    ...(constraint === undefined ? [] : [`constraint=${constraint}`]),
    `at ${frames(error) || "?"}`,
  ].join(" ");
}

/**
 * The log fields of a refusal of 500 or more: its status, code and field, the
 * request id of its audit row, where it was made, and the chain of causes.
 */
export function refusalFields(error: ServiceError) {
  const causes: string[] = [];
  let current: unknown = error.cause;
  for (let depth = 0; depth < CAUSES && current instanceof Error; depth += 1) {
    causes.push(described(current));
    current = current.cause;
  }
  if (current !== undefined && causes.length === CAUSES) causes.push("...");
  else if (current !== undefined && !(current instanceof Error))
    causes.push(typeof current);
  return {
    status: error.status,
    code: error.code,
    field: word(error.field, /^[A-Za-z_][\w.]{0,127}$/u) ?? null,
    audit_request_id: auditRequestOf(error) ?? null,
    where: frames(error),
    cause: causes.length > 0 ? causes.join(" | caused by ") : null,
  };
}

/** Whether a refusal is the api's own failure, which the log must explain. */
export const loggedRefusal = (error: unknown): error is ServiceError =>
  error instanceof ServiceError && error.status >= 500;
