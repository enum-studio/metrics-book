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
/** The whole AQL text, far above the REST route's 100,000 characters. */
export const AQL_TEXT_MAX_BYTES = 256 * 1024;
/**
 * Character steps one scan may take: readings times text length. A step costs
 * 25 to 65 ns, so this keeps the scan near 6 ms of the event loop that every
 * other reader shares. A text with no comment or escape feature has one
 * reading, so it may use 100,000 characters, the REST route's own limit; one
 * with every feature may use about 1,000.
 */
export const AQL_SCAN_BUDGET = 100_000;
/** The bytes of every quoted run in one query, which `concat` can join. */
export const AQL_LITERALS_TOTAL_MAX_BYTES = 16 * 1024;

const QUOTES = new Set(["'", '"', "`"]);
/**
 * Functions whose output is as wide as an argument asks, with no bound the api
 * can read from the text (`repeat('a', 7.3e4)`, `rpad(x, 2 * 40000, 'b')`,
 * nested calls). No template or example uses one, so a caller's AQL may not.
 * The name is looked for in the raw text, quoted or not, followed by its
 * parenthesis with only blanks, quote marks and comments between, read every
 * way `readRuns` reads comments, so no way of reading the quotes or the
 * comments around it can hide it. A value that merely contains `repeat (` is
 * refused too, which is the price of not trusting a lexer.
 */
const WIDENING_NAME = /\b(lpad|rpad|repeat|space)\b/giu;
/** More name matches than any query has: refused without looking further. */
const WIDENING_NAME_MAX = 8;
/** How far past a name the walk looks for its parenthesis. */
const WIDENING_WALK_MAX = 1000;

/**
 * Whether a `(` follows `from` after only blanks, quote marks and comments, in
 * one reading. Linear in the window; a window used up counts as a hit, so
 * padding cannot push the parenthesis out of sight.
 */
function parenFollows(aql: string, from: number, reading: Reading): boolean {
  const limit = Math.min(aql.length, from + WIDENING_WALK_MAX);
  let index = from;
  while (index < limit) {
    const char = aql[index] as string;
    if (/\s/u.test(char) || QUOTES.has(char)) index += 1;
    else if (char === "(") return true;
    else {
      const after = skipComment(aql, index, reading, limit);
      if (after === index) return false;
      index = after;
    }
  }
  return index < aql.length;
}

/** The first widening function called in `aql`, in any reading. */
function wideningCall(aql: string): string | undefined {
  const names = [...aql.matchAll(WIDENING_NAME)];
  if (names.length === 0) return undefined;
  if (names.length > WIDENING_NAME_MAX) return names[0]?.[1]?.toLowerCase();
  const readings = commentReadings();
  for (const name of names) {
    const from = name.index + name[0].length;
    if (readings.some((reading) => parenFollows(aql, from, reading)))
      return name[1]?.toLowerCase();
  }
  return undefined;
}

export type AqlConstants = {
  /** Bytes of the longest quoted run. */
  longest: number;
  /** Bytes of all quoted runs together. */
  total: number;
  /** The first `lpad`, `rpad`, `repeat` or `space` call. */
  widening: string | undefined;
};

type Reading = {
  /** How `/* *\/` comments read: not at all, flat, or nested. */
  block: "none" | "flat" | "nested";
  /** Whether a quote written twice stays inside its run. */
  doubled: boolean;
  /** Whether a backslash escapes the character after it. */
  backslash: boolean;
  /** A second line-comment opener, besides `//`. */
  opener: "" | "--" | "#" | "both";
  /** Whether a line comment ends at a line feed only, or at any line break. */
  lineEnd: "lf" | "any";
};
/**
 * The readings that can differ on this text: a reading that turns on a feature
 * the text does not use reads it the same as the one without, so a typical
 * query is read once.
 */
function readingsFor(aql: string): Reading[] {
  const blocks: Reading["block"][] = aql.includes("/*")
    ? ["none", "flat", "nested"]
    : ["none"];
  const doubles = /(['"`])\1/u.test(aql) ? [false, true] : [false];
  const backslashes = aql.includes("\\") ? [true, false] : [true];
  const openers: Reading["opener"][] = [""];
  if (aql.includes("--")) openers.push("--");
  if (aql.includes("#")) openers.push("#");
  if (aql.includes("--") && aql.includes("#")) openers.push("both");
  const ends: Reading["lineEnd"][] = /[\r\u0085\u2028\u2029]/u.test(aql)
    ? ["lf", "any"]
    : ["lf"];
  return blocks.flatMap((block) =>
    doubles.flatMap((doubled) =>
      backslashes.flatMap((backslash) =>
        openers.flatMap((opener) =>
          ends.map((lineEnd) => ({
            block,
            doubled,
            backslash,
            opener,
            lineEnd,
          })),
        ),
      ),
    ),
  );
}

/** Every way of reading comments, for finding a call hidden behind one. */
function commentReadings(): Reading[] {
  return (["flat", "nested"] as const).flatMap((block) =>
    (["", "--", "#", "both"] as const).flatMap((opener) =>
      (["lf", "any"] as const).map((lineEnd) => ({
        block,
        doubled: false,
        backslash: true,
        opener,
        lineEnd,
      })),
    ),
  );
}
const LINE_END = /[\r\n\u0085\u2028\u2029]/u;

/** Index just past the comment that starts at `index`, or `index` if none. */
function skipComment(
  aql: string,
  index: number,
  reading: Reading,
  limit = aql.length,
): number {
  const opens = (opener: string) => aql.startsWith(opener, index);
  const opener =
    (reading.opener !== "#" && reading.opener !== "" && opens("--")) ||
    (reading.opener !== "--" && reading.opener !== "" && opens("#"));
  if (opens("//") || opener) {
    let cursor = index;
    while (cursor < limit) {
      const here = aql[cursor] as string;
      cursor += 1;
      if (reading.lineEnd === "lf" ? here === "\n" : LINE_END.test(here)) break;
    }
    return cursor;
  }
  if (reading.block !== "none" && opens("/*")) {
    let depth = 1;
    let cursor = index + 2;
    while (cursor < limit && depth > 0) {
      if (aql.startsWith("*/", cursor)) {
        depth -= 1;
        cursor += 2;
      } else if (reading.block === "nested" && aql.startsWith("/*", cursor)) {
        depth += 1;
        cursor += 2;
      } else cursor += 1;
    }
    return cursor;
  }
  return index;
}

/**
 * One reading of the quoted runs. A comment is skipped by `skipComment`; a
 * quote mark ends its run unless a backslash escapes it, or with `doubled`
 * unless it is written twice. An unterminated run counts to the end.
 */
function readRuns(aql: string, reading: Reading) {
  let longest = 0;
  let total = 0;
  let index = 0;
  while (index < aql.length) {
    const char = aql[index] as string;
    const after =
      char === "/" || char === "-" || char === "#"
        ? skipComment(aql, index, reading)
        : index;
    if (after !== index) index = after;
    else if (QUOTES.has(char)) {
      const start = index + 1;
      let end = start;
      while (end < aql.length) {
        const here = aql[end];
        if (here === "\\" && reading.backslash) end += 2;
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
 * without block comments (flat or nested), with `--` or `#` comments too, with backslash escapes or doubled quotes. Dollar-quoted strings are not read. The
 * widest reading counts, so a quote mark in a comment cannot turn the body of
 * a long literal into text outside any run. A reading anfra does not use can
 * only make a run longer, so it can refuse a long AQL text that holds an
 * apostrophe in a comment by mistake.
 */
export function aqlConstants(
  aql: string,
  readings: Reading[] = readingsFor(aql),
): AqlConstants {
  let longest = 0;
  let total = 0;
  for (const reading of readings) {
    const found = readRuns(aql, reading);
    longest = Math.max(longest, found.longest);
    total = Math.max(total, found.total);
  }
  return {
    longest,
    total,
    widening: wideningCall(aql),
  };
}

/** The byte width of the longest quoted run in `aql`. */
export function longestAqlLiteral(aql: string): number {
  return aqlConstants(aql).longest;
}

/** A refusal of AQL text, with the request field that holds the text. */
export type WideAql = {
  field: string;
  message: string;
  value: number;
  rule: string;
};

/**
 * The first wide constant in any of `texts`, each a raw AQL field of one
 * request (`aql`, or `input.conditions[0].expr`), or undefined. The texts share
 * one step budget, so a request cannot spread a scan over many fields.
 */
export function wideAqlTexts(
  texts: readonly { field: string; text: string }[],
): WideAql | undefined {
  const sizes = texts.map(({ text }) => Buffer.byteLength(text, "utf8"));
  for (const [index, size] of sizes.entries())
    if (size > AQL_TEXT_MAX_BYTES)
      return {
        field: texts[index]?.field ?? "aql",
        message: `the AQL text is ${String(size)} bytes; a query may carry at most ${String(AQL_TEXT_MAX_BYTES)}`,
        value: size,
        rule: `AQL text is at most ${String(AQL_TEXT_MAX_BYTES)} bytes, so reading it for wide constants stays cheap.`,
      };
  // A text that fits in one constant's budget cannot hold a wider constant,
  // so the many readings are only for the texts that could.
  const longIndexes = sizes.flatMap((size, index) =>
    size > AQL_LITERAL_MAX_BYTES ? [index] : [],
  );
  // Each long text has at least one reading: its length alone is a floor on
  // the steps, checked before any text is read for its features.
  const floor = longIndexes.reduce(
    (sum, index) => sum + (texts[index]?.text.length ?? 0),
    0,
  );
  const readings = new Map<number, Reading[]>();
  let steps = floor;
  if (floor <= AQL_SCAN_BUDGET) {
    steps = 0;
    for (const index of longIndexes) {
      const text = texts[index]?.text ?? "";
      const found = readingsFor(text);
      readings.set(index, found);
      steps += found.length * text.length;
    }
  }
  if (steps > AQL_SCAN_BUDGET)
    return {
      field: texts[longIndexes[0] ?? 0]?.field ?? "aql",
      message: `the AQL of this request would take ${String(steps)} steps to check; a query may take at most ${String(AQL_SCAN_BUDGET)}`,
      value: steps,
      rule: `Checking AQL for wide constants is bounded to ${String(AQL_SCAN_BUDGET)} steps per request (about 10 ms), counted as text length times the ways its comments and quotes could be read, all fields together; remove comments or escapes, or send less text.`,
    };
  const refusal = (
    field: string,
    what: string,
    value: number,
    limit: number,
  ) => ({
    field,
    message: `${what} is ${String(value)} bytes; a query may carry at most ${String(limit)}`,
    value,
    rule: `AQL string constants are at most ${String(limit)} bytes each and ${String(AQL_LITERALS_TOTAL_MAX_BYTES)} together, since the engine builds a whole answer before it pages it.`,
  });
  for (const [index, { field, text }] of texts.entries()) {
    const { longest, total, widening } = readings.has(index)
      ? aqlConstants(text, readings.get(index))
      : { longest: 0, total: 0, widening: wideningCall(text) };
    if (longest > AQL_LITERAL_MAX_BYTES)
      return refusal(
        field,
        "an AQL string literal",
        longest,
        AQL_LITERAL_MAX_BYTES,
      );
    if (total > AQL_LITERALS_TOTAL_MAX_BYTES)
      return refusal(
        field,
        "the AQL string literals together",
        total,
        AQL_LITERALS_TOTAL_MAX_BYTES,
      );
    if (widening !== undefined)
      return {
        field,
        message: `the AQL function ${widening} builds a value of any width; a query may not call it`,
        value: 1,
        rule: "AQL may not call lpad, rpad, repeat or space, since their width is not bounded by the query text and the engine builds a whole answer before it pages it.",
      };
  }
  return undefined;
}

/** The constant a query writes that is too wide to repeat on a row, if any. */
export function wideAqlConstant(aql: string): WideAql | undefined {
  return wideAqlTexts([{ field: "aql", text: aql }]);
}
