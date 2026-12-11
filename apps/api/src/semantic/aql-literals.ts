/**
 * The longest string literal, in bytes, that the api lets a caller's AQL carry
 * to anfra. anfra's DuckDB worker (canal-query) builds a whole result before it
 * pages it, so a literal that a dimension repeats on every row costs its width
 * times the table's rows, and a 73,000-byte literal over 21,000 rows took the
 * worker past the container's memory limit. The kernel then killed it and anfra
 * never started it again (docs/decisions/anfra.md, "A sidecar that died").
 *
 * The api cannot know a query's row count, so this is a tripwire on the one
 * amplifier a caller writes into the query text, not a bound on every answer.
 * The answer caps and the anfra query slots stay the bound on what the api
 * reads and holds. 4 KiB is far above any value a filter or a label carries
 * and keeps a 50,000-row answer of one such literal near 200 MB in the worker.
 */
export const AQL_LITERAL_MAX_BYTES = 4096;

const QUOTES = new Set(["'", '"', "`"]);

/**
 * The byte width of the longest quoted run in `aql`. Every quote character
 * opens a run that the same character closes, and a backslash escapes the next
 * character, as anfra's string literals do. Comments are not recognised: an
 * apostrophe in one can only make a run longer, never hide one, so the check
 * errs toward refusing. An unterminated run counts to the end of the text.
 */
export function longestAqlLiteral(aql: string): number {
  let longest = 0;
  for (let index = 0; index < aql.length; index += 1) {
    const quote = aql[index] as string;
    if (!QUOTES.has(quote)) continue;
    const start = index + 1;
    let end = start;
    while (end < aql.length && aql[end] !== quote) {
      end += aql[end] === "\\" ? 2 : 1;
    }
    end = Math.min(end, aql.length);
    // UTF-8 takes at most three bytes for a UTF-16 unit, so a run that cannot
    // pass the limit even at that width is not measured exactly.
    const units = end - start;
    longest = Math.max(
      longest,
      units * 3 <= longest
        ? 0
        : Buffer.byteLength(aql.slice(start, end), "utf8"),
    );
    index = end;
  }
  return longest;
}
