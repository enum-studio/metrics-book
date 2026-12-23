/**
 * What caller AQL may hold while a row rule applies (security review, 6
 * December 2026). The warehouse may evaluate a caller's expression on a row
 * the rule excludes before the rule's filter or join drops it: Postgres ran
 * `1 / case(when: lines.customer_type == 'QZVIP', then: 0, else: 1) > 0` on
 * the order lines scan before the join that applied a rule on products, so
 * "division by zero", or a bare failure, answered whether a line outside the
 * rule held QZVIP. Postgres orders a scan's own conditions by cost too, so a
 * rule on the queried model gives no order either.
 *
 * So under a row rule, caller AQL and the code fields of its input may hold
 * only what cannot raise an error on a stored value: field and metric
 * references, literals, comparisons, the operator words of OPERATOR_WORDS,
 * the pipe, and calls to ROW_SAFE_FUNCTIONS. `like` and `ilike` take only a
 * string literal with no backslash: Postgres raises "LIKE pattern must not
 * end with escape character" on a pattern read from a stored value or ending
 * in one. `matches`, regular expressions, arithmetic (`/`, `%`, `*`, `+`, a
 * binary `-`), casts and every other function or operator word are refused,
 * wherever they sit. Anything this scan does not read is refused, which
 * fails closed. The scan covers every AQL the query service runs under a
 * rule, a person's or agent's own and a page's or report's from git alike.
 * Only metric and dimension definitions in git, which anfra expands after
 * this scan, may compute.
 */

import { aqlStringEnd, withoutLimit } from "./aql-text.js";
import { fieldFilters, type QueryTransforms } from "./query-input.js";

/**
 * AQL functions that cannot raise an error on a stored value: aggregates,
 * whose input rows the rules have already limited when they run, the date
 * grains (a truncation), anfra's metric modifiers and period comparisons,
 * and `case` and `coalesce`, which pick an argument.
 */
export const ROW_SAFE_FUNCTIONS: ReadonlySet<string> = new Set([
  "count",
  "count_distinct",
  "sum",
  "avg",
  "min",
  "max",
  "year",
  "quarter",
  "month",
  "week",
  "day",
  "hour",
  "minute",
  "where",
  "of_all",
  "relative_period",
  "interval",
  "with_relationships",
  "dimensionalize",
  "exclude_grains",
  "case",
  "coalesce",
]);

// Words after which a `-` is a number's sign, not a subtraction.
const SIGN_AFTER_WORDS = new Set([
  "and",
  "or",
  "not",
  "in",
  "is",
  "when",
  "then",
  "else",
  "between",
]);
/**
 * The only words AQL may hold where an operator goes, between two operands
 * (security review, 6 December 2026): the logical and set operators, `like`
 * and `ilike` (with a safe literal pattern, see likePattern), the sort words,
 * and `null`, `true` and `false` after `is` or `not`. Any other word there,
 * `matches` included, is refused.
 */
export const OPERATOR_WORDS: ReadonlySet<string> = new Set([
  "and",
  "or",
  "not",
  "in",
  "is",
  "between",
  "like",
  "ilike",
  "null",
  "true",
  "false",
  "asc",
  "desc",
  "nulls",
  "first",
  "last",
]);
// The operator words that take a pattern.
const PATTERN_WORDS = new Set(["like", "ilike"]);
// Operator words after which the next word is an operator word too.
const OPERATOR_CONTINUES = new Set(["not", "is"]);
// Operator words that end an operand: `x is null and y`.
const OPERAND_WORDS = new Set(["null", "true", "false"]);

/**
 * The named operators of a structured filter (query input) under row rules.
 * Comparisons read a stored value and a caller's literal, and cannot raise
 * on the stored value. The pattern operators need values without a
 * backslash. Any other operator, a regular expression match included, is
 * refused.
 */
const FILTER_OPERATORS = new Set([
  "is",
  "is_not",
  "in",
  "not_in",
  "==",
  "!=",
  "<>",
  ">",
  "<",
  ">=",
  "<=",
  "greater_than",
  "less_than",
  "greater_than_or_equal",
  "less_than_or_equal",
  "between",
  "not_between",
  "is_null",
  "is_not_null",
  "not_null",
]);
const PATTERN_FILTER_OPERATORS = new Set([
  "contains",
  "does_not_contain",
  "not_contains",
  "starts_with",
  "ends_with",
  "does_not_start_with",
  "does_not_end_with",
  "like",
  "ilike",
  "not_like",
  "not_ilike",
]);

/**
 * Whether a pattern cannot make Postgres or DuckDB raise: no backslash at
 * all, so no escape can end it or escape what follows. Over-refuses a
 * pattern that only escapes a `%`, which fails closed.
 */
const safePattern = (raw: string) => !raw.includes("\\");

// Punctuation after which a `-` is a number's sign.
const SIGN_AFTER = new Set(["(", ",", ":", "[", "{", "=", "!", "<", ">"]);
// An interval's units in years; a shift beyond MAX_SHIFT_YEARS could push a
// stored date out of the warehouse's range, and the error would answer for it.
const UNIT_YEARS: Record<string, number> = {
  year: 1,
  quarter: 0.25,
  month: 1 / 12,
  week: 7 / 365,
  day: 1 / 365,
  hour: 1 / 8760,
  minute: 1 / 525_600,
};
const MAX_SHIFT_YEARS = 1000;
const DATE_LITERAL =
  /^@\d{4}(?:-\d{2}(?:-\d{2}(?:T\d{2}(?::\d{2}(?::\d{2}(?:\.\d{1,6})?)?)?Z?)?)?)?(?![\w-])/;

/** What the scan refused, and where. */
export type RowScopedExpression = {
  field: string;
  /** The refused construct as the caller wrote it, at most 64 characters. */
  construct: string;
};

type Token =
  | { kind: "word"; text: string; afterDot: boolean }
  | { kind: "number"; text: string }
  | { kind: "punct"; text: string }
  | { kind: "literal"; text: string };

/** What one scan lets a text hold. */
type Allowed = {
  functions: ReadonlySet<string>;
  /** Every number is smaller than this. */
  numbersUnder: number;
  /** Whether a text may declare a dimension, measure or metric before its query. */
  declares: boolean;
};
const DECLARES = new Set(["dimension", "measure", "metric"]);
/**
 * A number with more digits makes DuckDB cast the value beside it to a
 * DECIMAL(38) with no room for it: `q > 0.<36 zeros>1` fails on a q of 120.
 * Six places leave room for any sum of whole numbers, and 19 digits hold any
 * 64-bit id.
 */
const NUMBER = /^\d{1,19}(?:\.\d{1,6})?(?:[eE]\d+)?$/u;

/**
 * The same for a filter's value, which anfra writes into the SQL as it stands
 * where the field is a number, an exponent written out as zeros. The scan cannot tell a number from a text of
 * digits, such as a long reference, so it lets as many digits through as a
 * decimal with ten places still has room for.
 */
const longValue = (value: string) => {
  const [, whole = "", places = "", power = "0"] =
    /^[-+]?(\d*)(?:\.(\d*))?(?:e([-+]?\d+))?$/iu.exec(
      value.replaceAll("_", "").trim(),
    ) ?? [];
  if (whole + places === "") return false;
  return (
    whole.length + Number(power) > 28 || places.length - Number(power) > 15
  );
};

/** The run of text a refusal names. */
const piece = (text: string, at: number) =>
  /^\S{1,32}/u.exec(text.slice(at))?.[0] ?? "";

/**
 * The construct one text refuses, or undefined when every part is safe.
 * `shift` collects the years every interval of the request moves a date.
 */
function refusedIn(
  text: string,
  shift: { years: number },
  allowed: Allowed,
): string | undefined {
  const tokens: Token[] = [];
  let i = 0;
  const last = () => tokens.at(-1);
  while (i < text.length) {
    const c = text[i] ?? "";
    if (/\s/u.test(c)) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      // Backslash escapes, as aqlLiteral writes them. A `$` may start an
      // interpolation, which is code; refused.
      const end = aqlStringEnd(text, i);
      if (end === undefined) return "an unterminated string";
      const literal = text.slice(i + 1, end - 1);
      if (literal.replace(/\\./gu, "").includes("$")) return "$";
      tokens.push({ kind: "literal", text: literal });
      i = end;
      continue;
    }
    if (c === "@") {
      // A date or time literal only: any other `@` form (a macro, a raw
      // block) is not read here, so it is refused.
      const date = DATE_LITERAL.exec(text.slice(i));
      if (!date) return piece(text, i);
      tokens.push({ kind: "literal", text: date[0] });
      i += date[0].length;
      continue;
    }
    if (/[A-Za-z_]/u.test(c)) {
      const word = /^[A-Za-z_]\w*/u.exec(text.slice(i))?.[0] ?? c;
      tokens.push({
        kind: "word",
        text: word,
        afterDot: last()?.kind === "punct" && last()?.text === ".",
      });
      i += word.length;
      continue;
    }
    if (/\d/u.test(c)) {
      const number = /^\d+(?:\.\d+)?(?:[eE]\d+)?/u.exec(text.slice(i))?.[0];
      if (number === undefined || /^[\w.]/u.test(text.slice(i + number.length)))
        return piece(text, i);
      if (!NUMBER.test(number) || Number(number) > allowed.numbersUnder)
        return piece(text, i);
      tokens.push({ kind: "number", text: number });
      i += number.length;
      continue;
    }
    if (c === "-") {
      const before = last();
      const sign =
        /\d/u.test(text[i + 1] ?? "") &&
        (before === undefined ||
          (before.kind === "punct" && SIGN_AFTER.has(before.text)) ||
          (before.kind === "word" &&
            !before.afterDot &&
            SIGN_AFTER_WORDS.has(before.text.toLowerCase())));
      if (!sign) return "-";
      tokens.push({ kind: "punct", text: "-" });
      i++;
      continue;
    }
    if (c === "*") {
      // Only count(*).
      if (last()?.text !== "(" || !/^\*\s*\)/u.test(text.slice(i))) return "*";
      tokens.push({ kind: "punct", text: "*" });
      i++;
      continue;
    }
    if (c === ":" && text[i + 1] === ":") return "::";
    if (!/[.,:(){}[\]=!<>|]/u.test(c) && !(c === ";" && allowed.declares))
      return c;
    tokens.push({ kind: "punct", text: c });
    i++;
  }
  // Indexes of the bare words read in an operator's place.
  const operators = new Set<number>();
  // An operator word sits where an operand ended: after a literal, a number,
  // a closing bracket or a name. A bare operator word read as an operand,
  // such as `first` in `filters { first like '%' }`, is a name too, unless it
  // takes an operand after it, as `not` and `in` do (recheck L1).
  const endsOperand = (index: number) => {
    const token = tokens[index];
    if (token === undefined) return false;
    if (token.kind !== "word")
      return (
        token.kind === "literal" ||
        token.kind === "number" ||
        token.text === ")" ||
        token.text === "]"
      );
    const word = token.text.toLowerCase();
    return (
      token.afterDot ||
      OPERAND_WORDS.has(word) ||
      !OPERATOR_WORDS.has(word) ||
      (!operators.has(index) && !SIGN_AFTER_WORDS.has(word))
    );
  };
  // Only a declaration may stand before the query: anfra answers the last of
  // two queries and describes the columns of the other.
  let first = tokens[0];
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "punct" || token.text !== ";") continue;
    const next = tokens[index + 1];
    if (next && !(first?.kind === "word" && DECLARES.has(first.text)))
      return ";";
    first = next;
  }
  let operatorNext = false;
  // Where the name a declaration gives stands: `metric <name> = ...`.
  let declared = -1;
  for (const [index, token] of tokens.entries()) {
    const next = tokens[index + 1];
    if (token.kind !== "word") continue;
    if (
      allowed.declares &&
      next?.kind === "word" &&
      DECLARES.has(token.text) &&
      (index === 0 ||
        (tokens[index - 1]?.kind === "punct" &&
          tokens[index - 1]?.text === ";"))
    ) {
      declared = index + 1;
      operatorNext = false;
      continue;
    }
    if (index === declared && (next?.text === "." || next?.text === "="))
      continue;
    // A bare word in an operator's place: a name is followed by `.`, a call
    // by `(`, an alias or a named argument by `:`.
    const bare =
      !token.afterDot &&
      !(next?.kind === "punct" && [".", "(", ":"].includes(next.text));
    const word = token.text.toLowerCase();
    // An interval's unit after its number: intervalYears reads it.
    if (
      tokens[index - 1]?.kind === "number" &&
      UNIT_YEARS[word.replace(/s$/u, "")] !== undefined
    ) {
      operatorNext = false;
      continue;
    }
    if (bare && (operatorNext || endsOperand(index - 1))) {
      operators.add(index);
      if (!OPERATOR_WORDS.has(word)) return token.text;
      if (
        PATTERN_WORDS.has(word) &&
        (next?.kind !== "literal" ||
          next.text.startsWith("@") ||
          !safePattern(next.text))
      )
        return token.text;
      operatorNext = OPERATOR_CONTINUES.has(word);
      continue;
    }
    operatorNext = false;
    if (next?.kind !== "punct" || next.text !== "(") continue;
    const name = token.text.toLowerCase();
    // `in (...)`, `not (...)`: an operator before a parenthesis, not a call.
    if (!token.afterDot && SIGN_AFTER_WORDS.has(name)) continue;
    if (!allowed.functions.has(name)) return `${token.text}(`;
    if (name === "interval") {
      // Summed over every interval of the request: chained shifts add up.
      const years = intervalYears(tokens, index + 2);
      if (years === undefined) return "interval(";
      shift.years += years;
      if (shift.years > MAX_SHIFT_YEARS) return "interval(";
    }
  }
  return undefined;
}

/** An interval's span in years from its tokens, or undefined if unread. */
function intervalYears(tokens: Token[], from: number): number | undefined {
  let years = 0;
  let i = from;
  for (;;) {
    let token = tokens[i];
    if (token?.kind === "punct" && token.text === "-") token = tokens[++i];
    const unit = tokens[i + 1];
    if (token?.kind !== "number" || unit?.kind !== "word") return undefined;
    const per = UNIT_YEARS[unit.text.toLowerCase().replace(/s$/u, "")];
    if (per === undefined) return undefined;
    years += Number(token.text) * per;
    i += 2;
    const after = tokens[i];
    if (after?.kind === "punct" && after.text === ")") return years;
    if (after?.kind === "punct" && after.text === ",") i++;
  }
}

/**
 * The first construct in caller AQL, or in the code fields of its structured
 * input, that could raise an error on a stored value: refused while a row
 * rule applies. Filter values are data the service quotes, not code.
 */
export const rowScopedExpression = (
  aql: string,
  input?: Partial<QueryTransforms>,
): RowScopedExpression | undefined =>
  scan(aql, input, {
    functions: ROW_SAFE_FUNCTIONS,
    numbersUnder: Infinity,
    declares: false,
  });

// The steps of a pipeline: they pick, group and drop rows, and compute nothing.
const PIPELINE_FUNCTIONS: ReadonlySet<string> = new Set([
  ...ROW_SAFE_FUNCTIONS,
  "select",
  "group",
  "filter",
  "unique",
]);

/**
 * The same for a query that names a measure hidden from the caller, which no
 * rule of rows limits, so it may group, select and declare a field first. Here
 * the aggregates run on the hidden value itself, so no number may be large
 * enough for a sum of them to overflow either.
 */
export const raisingExpression = (
  aql: string,
  input?: Partial<QueryTransforms>,
): RowScopedExpression | undefined =>
  scan(aql, input, {
    functions: PIPELINE_FUNCTIONS,
    numbersUnder: 1e15 - 1,
    declares: true,
  });

function scan(
  aql: string,
  input: Partial<QueryTransforms> | undefined,
  allowed: Allowed,
): RowScopedExpression | undefined {
  const read = withoutLimit(aql);
  if (read === undefined) return { field: "aql", construct: "limit:" };
  const texts: [string, string][] = [["aql", read]];
  const filters = fieldFilters({ filters: input?.filters ?? [] });
  for (const { at, filter } of filters)
    for (const key of ["field", "operator", "modifier", "aggregation"] as const)
      if (filter[key] !== undefined)
        texts.push([`input.${at}.${key}`, filter[key]]);
  for (const [index, condition] of (input?.conditions ?? []).entries())
    texts.push([`input.conditions[${String(index)}].expr`, condition.expr]);
  for (const [index, sort] of (input?.sorts ?? []).entries())
    texts.push([`input.sorts[${String(index)}].field`, sort.field]);
  for (const [index, drill] of (input?.dateDrills ?? []).entries())
    for (const key of ["field", "grain"] as const)
      texts.push([`input.dateDrills[${String(index)}].${key}`, drill[key]]);
  const shift = { years: 0 };
  for (const [field, text] of texts) {
    const construct = refusedIn(text, shift, allowed);
    if (construct !== undefined)
      return { field, construct: construct.slice(0, 64) };
  }
  for (const { at, filter } of filters) {
    const long = filter.values.find((value) => longValue(String(value)));
    if (long !== undefined)
      return {
        field: `input.${at}.values`,
        construct: String(long).trim().slice(0, 64),
      };
    const operator = filter.operator.trim().toLowerCase();
    const pattern = PATTERN_FILTER_OPERATORS.has(operator);
    if (
      (!pattern && !FILTER_OPERATORS.has(operator)) ||
      (pattern &&
        filter.values.some(
          (value) => typeof value !== "string" || !safePattern(value),
        ))
    )
      return {
        field: `input.${at}.operator`,
        construct: filter.operator.slice(0, 64),
      };
  }
  return undefined;
}
