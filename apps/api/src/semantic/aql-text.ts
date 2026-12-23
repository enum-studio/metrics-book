/**
 * How anfra reads the text of a query, where that is not as it stands. A check
 * of ours that reads AQL reads it through these, or it checks another query
 * than the one anfra runs (security review, 23 December 2026).
 */

import { fieldFilters, type QueryTransforms } from "./query-input.js";

/** A character that ends a line for anfra, inside a string too. */
const LINE_END = /[\n\r\u2028\u2029]/u;

/**
 * Where the AQL string that opens at `at` ends, past its closing quote, or
 * undefined. anfra lets a backslash escape a quote only where another quote
 * closes the string on the same line; else it ends the string at that quote.
 * So text that needs a string to run over a line break is read as code by
 * anfra, and must not pass as a string here.
 */
export function aqlStringEnd(text: string, at: number): number | undefined {
  const quote = text[at];
  for (let end = at + 1; end < text.length; end++) {
    if (text[end] === "\\") {
      // anfra prints a query with structured input anew, and writes the two
      // line ends it has no escape for as they are.
      if (/^u\{?0*202[89]/iu.test(text.slice(end + 1, end + 24)))
        return undefined;
      end++;
    } else if (text[end] === quote) return end + 1;
    // An escaped line break ends the line too.
    if (LINE_END.test(text[end] ?? "\n")) return undefined;
  }
  return undefined;
}

// anfra takes `limit: <number>` and all that follows it on its line out of the
// text before it reads any of it.
const LIMIT = /\}\s+limit:\s*[^\n]*/gu;
const LIMIT_ALONE = /^\}\s+limit:[ \t]*\d+[ \t\r]*$/u;

/**
 * The text anfra reads after its `limit:` directive is taken out, or undefined
 * where that would take out more than one plain limit.
 */
export function withoutLimit(aql: string): string | undefined {
  const limits = aql.match(LIMIT) ?? [];
  return limits.length > 1 || !limits.every((limit) => LIMIT_ALONE.test(limit))
    ? undefined
    : aql.replace(LIMIT, "}");
}

// Operators whose value anfra writes as a date, whatever the field is.
const DATE_OPERATORS = new Set(["matches", "before", "after"]);

/** What can take up the `)` anfra adds: a bracket, a comment, an open string. */
const TAKES_BRACKET = ["(", "//", "'", '"'];

/** Whether one follows the first `)`. No pattern: a long value would be slow. */
const codeAfterBracket = (value: string) => {
  const at = value.indexOf(")");
  return at >= 0 && TAKES_BRACKET.some((each) => value.includes(each, at));
};

/**
 * The first filter whose value anfra would read as code, or undefined. anfra
 * prints a filter into the query's text and reads that again. A text's value is
 * quoted, but a line end it has no escape for ends the quoting early. A date's
 * value is written `@(<value>)` as it stands. anfra refuses one that is no
 * date first; should it not, a `)` ends it, and what follows must take up the
 * `)` anfra adds (TAKES_BRACKET). So "Acme (UK)" stays a value.
 */
export function codeInValue(
  input: Partial<QueryTransforms> | undefined,
  /** Whether a field is declared as text. */
  textField: (field: string) => boolean,
): { field: string; value: string } | undefined {
  for (const { at, filter } of fieldFilters({
    filters: input?.filters ?? [],
  })) {
    const quoted =
      textField(filter.field) &&
      !DATE_OPERATORS.has(filter.operator.trim().toLowerCase());
    for (const value of filter.values)
      if (
        typeof value === "string" &&
        (/[\u2028\u2029]/u.test(value) || (!quoted && codeAfterBracket(value)))
      )
        return { field: `input.${at}.values`, value };
  }
  return undefined;
}
