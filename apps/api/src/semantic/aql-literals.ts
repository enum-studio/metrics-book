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
 * The name is looked for in the raw text, quoted or not, with a quote mark or a
 * comment allowed between it and its parenthesis, so no way of reading the
 * quotes or the comments around it can hide it. A value that merely contains
 * `repeat (` is refused too, which is the price of not trusting a lexer.
 */
const WIDENING_CALL = new RegExp(
  String.raw`\b(lpad|rpad|repeat|space)\b(?:\s|["'\x60]|/\*[\s\S]*?\*/|//[^\n]*(?:\n|$))*\(`,
  "iu",
);

export type AqlConstants = {
  /** Bytes of the longest quoted run. */
  longest: number;
  /** Bytes of all quoted runs together. */
  total: number;
  /** The first `lpad`, `rpad`, `repeat` or `space` call. */
  widening: string | undefined;
};

type Reading = { block: boolean; doubled: boolean };
const READINGS: Reading[] = [
  { block: false, doubled: false },
  { block: true, doubled: false },
  { block: false, doubled: true },
  { block: true, doubled: true },
];

/**
 * One reading of the quoted runs. `//` comments end at a line break; with
 * `block`, `/* ... *\/` ones are skipped; a quote mark ends its run unless a
 * backslash escapes it, or with `doubled` unless it is written twice.
 * An unterminated run counts to the end of the text.
 */
function readRuns(aql: string, reading: Reading) {
  let longest = 0;
  let total = 0;
  let index = 0;
  while (index < aql.length) {
    const char = aql[index] as string;
    if (char === "/" && aql[index + 1] === "/") {
      const lineEnd = aql.indexOf("\n", index);
      index = lineEnd === -1 ? aql.length : lineEnd + 1;
    } else if (reading.block && char === "/" && aql[index + 1] === "*") {
      const close = aql.indexOf("*/", index + 2);
      index = close === -1 ? aql.length : close + 2;
    } else if (QUOTES.has(char)) {
      const start = index + 1;
      let end = start;
      while (end < aql.length) {
        const here = aql[end];
        if (here === "\\") end += 2;
        else if (here !== char) end += 1;
        else if (reading.doubled && aql[end + 1] === char) end += 2;
        else break;
      }
      end = Math.min(end, aql.length);
      const bytes = Buffer.byteLength(aql.slice(start, end), "utf8");
      longest = Math.max(longest, bytes);
      total += bytes;
      index = end + 1;
    } else index += 1;
  }
  return { longest, total };
}

/**
 * The constants in `aql`, read every way a reader of the text could: with and
 * without block comments, with backslash escapes or doubled quotes. The
 * widest reading counts, so a quote mark in a comment cannot turn the body of
 * a long literal into text outside any run. A reading anfra does not use can
 * only make a run longer, so it can refuse a long AQL text that holds an
 * apostrophe in a comment by mistake.
 */
export function aqlConstants(aql: string): AqlConstants {
  let longest = 0;
  let total = 0;
  for (const reading of READINGS) {
    const found = readRuns(aql, reading);
    longest = Math.max(longest, found.longest);
    total = Math.max(total, found.total);
  }
  return {
    longest,
    total,
    widening: WIDENING_CALL.exec(aql)?.[1]?.toLowerCase(),
  };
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
