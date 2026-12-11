/**
 * What the api lets a caller's AQL write into a row. anfra's DuckDB worker
 * (canal-query) builds a whole result before it pages it, so a constant that a
 * dimension repeats on every row costs its width times the table's rows. A
 * 73,000-byte literal over 21,000 rows took the worker past the container's
 * memory limit, the kernel killed it, and anfra never started it again
 * (docs/decisions/anfra.md, "A sidecar that died").
 *
 * The api cannot know a query's row count, so these are tripwires on the
 * constants a caller writes into the query text, not a bound on every answer:
 * a table with millions of rows can still make a short constant wide. The
 * answer caps and the anfra query slots bound what the api reads and holds,
 * and the anfra health check restarts a worker the kernel killed. 4 KiB is far
 * above any value a filter or a label carries, and over a table of 21,000 rows
 * it is about 86 MB in the worker.
 */
export const AQL_LITERAL_MAX_BYTES = 4096;
/** The bytes of every quoted run in one query, which `concat` can join. */
export const AQL_LITERALS_TOTAL_MAX_BYTES = 16 * 1024;

const QUOTES = new Set(["'", '"', "`"]);
/**
 * Functions whose output is as wide as an argument asks, with no bound the api
 * can read from the text (`repeat('a', 7.3e4)`, `rpad(x, 2 * 40000, 'b')`,
 * nested calls). No template or example uses one, so a caller's AQL may not.
 */
const WIDENING_CALL = /\b(?:lpad|rpad|repeat|space)\s*\(/iu;

export type AqlConstants = {
  /** Bytes of the longest quoted run. */
  longest: number;
  /** Bytes of all quoted runs together. */
  total: number;
  /** The first `lpad`, `rpad`, `repeat` or `space` call outside a quoted run. */
  widening: string | undefined;
};

/**
 * The constants in `aql`. Every quote character opens a run that the same
 * character closes, and a backslash escapes the next character, as anfra's
 * string literals do. Comments are not recognised: an apostrophe in one can
 * only make a run longer, never hide one, so a long AQL text with an apostrophe
 * in a comment can be refused by mistake. An unterminated run counts to the end
 * of the text.
 */
export function aqlConstants(aql: string): AqlConstants {
  let longest = 0;
  let total = 0;
  let outside = "";
  let copied = 0;
  for (let index = 0; index < aql.length; index += 1) {
    const quote = aql[index] as string;
    if (!QUOTES.has(quote)) continue;
    outside += aql.slice(copied, index) + " ";
    const start = index + 1;
    let end = start;
    while (end < aql.length && aql[end] !== quote) {
      end += aql[end] === "\\" ? 2 : 1;
    }
    end = Math.min(end, aql.length);
    const bytes = Buffer.byteLength(aql.slice(start, end), "utf8");
    longest = Math.max(longest, bytes);
    total += bytes;
    index = end;
    copied = Math.min(end + 1, aql.length);
  }
  outside += aql.slice(copied);
  const widening = WIDENING_CALL.exec(outside)?.[0].replace(/\s*\($/u, "");
  return { longest, total, widening };
}

/** The byte width of the longest quoted run in `aql`. */
export function longestAqlLiteral(aql: string): number {
  return aqlConstants(aql).longest;
}

/** The constant a query writes that is too wide to repeat on a row, if any. */
export function wideAqlConstant(
  aql: string,
): { message: string; value: number; rule: string } | undefined {
  const { longest, total, widening } = aqlConstants(aql);
  const refusal = (what: string, value: number, limit: number) => ({
    message: `${what} is ${String(value)} bytes; a query may carry at most ${String(limit)}`,
    value,
    rule: `AQL string constants are at most ${String(limit)} bytes each and ${String(AQL_LITERALS_TOTAL_MAX_BYTES)} together, since the engine builds a whole answer before it pages it.`,
  });
  if (longest > AQL_LITERAL_MAX_BYTES)
    return refusal("an AQL string literal", longest, AQL_LITERAL_MAX_BYTES);
  if (total > AQL_LITERALS_TOTAL_MAX_BYTES)
    return refusal(
      "the AQL string literals together",
      total,
      AQL_LITERALS_TOTAL_MAX_BYTES,
    );
  if (widening !== undefined)
    return {
      message: `the AQL function ${widening} builds a value of any width; a query may not call it`,
      value: 1,
      rule: "AQL may not call lpad, rpad, repeat or space, since their width is not bounded by the query text and the engine builds a whole answer before it pages it.",
    };
  return undefined;
}
