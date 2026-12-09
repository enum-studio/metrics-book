/**
 * A metric's number format: Excel's sections, conditions and quoted text, plus
 * a status tag that names a kit colour (docs/specs/2026-12-09-conditional-formats.md).
 * apps/cli/src/metrics_book/semantic_rules/number_format.py is the Python twin
 * mb check reads; number-format-cases.json keeps the two in step.
 */

export const FORMAT_STATUSES = ["better", "warning", "worse"] as const;
export type FormatStatus = (typeof FORMAT_STATUSES)[number];

export const MAX_FORMAT_SECTIONS = 4;

export type FormatProblem =
  | "unclosed_quote"
  | "trailing_escape"
  | "too_many_sections"
  | "unknown_bracket"
  | "unknown_status"
  | "two_conditions"
  | "two_statuses"
  | "text_condition"
  | "sign_with_parentheses"
  | "unreachable_section";

type Operator = "=" | "<>" | "<" | "<=" | ">" | ">=";
export type FormatCondition = { operator: Operator; number: number };

export type FormatSection = {
  condition: FormatCondition | null;
  status: FormatStatus | null;
  /** What follows the condition and status: a number pattern, text, or both. */
  body: string;
  /** True when the body is quoted text and escapes only: it shows no number. */
  text: boolean;
};

export type ParsedFormat =
  | {
      ok: true;
      sections: FormatSection[];
      conditional: boolean;
      /** The first section no value reaches, 1-based, or null. */
      unreachable: number | null;
    }
  | { ok: false; problem: FormatProblem; section: number };

const CONDITION = /^(<>|<=|>=|=|<|>)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/;

/** Split on `;` outside quotes; `\` escapes the next character anywhere. */
const split = (
  format: string,
): string[] | { problem: FormatProblem; section: number } => {
  const sections: string[] = [];
  let current = "";
  let quoted = false;
  for (let at = 0; at < format.length; at++) {
    const character = format[at] ?? "";
    if (character === "\\") {
      const next = format[at + 1];
      if (next === undefined)
        return { problem: "trailing_escape", section: sections.length + 1 };
      current += character + next;
      at++;
    } else if (character === '"') {
      quoted = !quoted;
      current += character;
    } else if (character === ";" && !quoted) {
      sections.push(current);
      current = "";
    } else current += character;
  }
  if (quoted)
    return { problem: "unclosed_quote", section: sections.length + 1 };
  sections.push(current);
  return sections;
};

/** A body without its quoted text and escaped characters. */
const unquoted = (body: string): string => {
  let plain = "";
  let quoted = false;
  for (let at = 0; at < body.length; at++) {
    const character = body[at] ?? "";
    if (character === "\\") at++;
    else if (character === '"') quoted = !quoted;
    else if (!quoted) plain += character;
  }
  return plain;
};

const section = (
  raw: string,
  index: number,
): FormatSection | { problem: FormatProblem; section: number } => {
  let condition: FormatCondition | null = null;
  let status: FormatStatus | null = null;
  let rest = raw;
  const refuse = (problem: FormatProblem) => ({ problem, section: index + 1 });
  while (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    if (end < 0) return refuse("unknown_bracket");
    const inside = rest.slice(1, end);
    if (inside.startsWith("$")) break;
    const compared = CONDITION.exec(inside);
    if (compared) {
      if (condition !== null) return refuse("two_conditions");
      condition = {
        operator: compared[1] as Operator,
        number: Number(compared[2]),
      };
    } else if (inside.startsWith("status:")) {
      if (status !== null) return refuse("two_statuses");
      const name = inside.slice("status:".length);
      const known = FORMAT_STATUSES.find((each) => each === name);
      if (known === undefined) return refuse("unknown_status");
      status = known;
    } else return refuse("unknown_bracket");
    rest = rest.slice(end + 1);
  }
  const plain = unquoted(rest);
  for (const bracket of plain.matchAll(/\[([^\]]*)\]?/g))
    if (!bracket[0].endsWith("]") || !(bracket[1] ?? "").startsWith("$"))
      return refuse("unknown_bracket");
  return {
    condition,
    status,
    body: rest,
    text: plain.trim() === "" && rest.trim() !== "",
  };
};

const matches = (condition: FormatCondition | null, value: number) => {
  if (condition === null) return true;
  const { operator, number } = condition;
  return operator === "="
    ? value === number
    : operator === "<>"
      ? value !== number
      : operator === "<"
        ? value < number
        : operator === "<="
          ? value <= number
          : operator === ">"
            ? value > number
            : value >= number;
};

/**
 * The first section no value can reach, 1-based, or null. Every condition is
 * constant between two of their numbers, so the numbers, the midpoints and
 * one past each end stand for every value.
 */
const unreachable = (sections: FormatSection[]): number | null => {
  const numbers = [
    ...new Set(sections.flatMap((each) => each.condition?.number ?? [])),
  ].sort((left, right) => left - right);
  const first = numbers[0];
  const last = numbers.at(-1);
  if (first === undefined || last === undefined) return null;
  const points = [
    first - 1,
    ...numbers.flatMap((number, at) => {
      const next = numbers[at + 1];
      return next === undefined ? [number] : [number, (number + next) / 2];
    }),
    last + 1,
  ];
  const left = [...points];
  for (const [at, each] of sections.entries()) {
    if (!left.some((point) => matches(each.condition, point))) return at + 1;
    left.splice(
      0,
      left.length,
      ...left.filter((point) => !matches(each.condition, point)),
    );
  }
  return null;
};

/** The sections a number shows through: all but a fourth, which is for text. */
export const numberSections = (sections: FormatSection[]) =>
  sections.slice(0, MAX_FORMAT_SECTIONS - 1);

/** Read a format into its sections, or the first problem that stops a renderer. */
export const parseFormat = (format: string): ParsedFormat => {
  const raw = split(format);
  if (!Array.isArray(raw)) return { ok: false, ...raw };
  if (raw.length > MAX_FORMAT_SECTIONS)
    return {
      ok: false,
      problem: "too_many_sections",
      section: MAX_FORMAT_SECTIONS + 1,
    };
  const sections: FormatSection[] = [];
  for (const [at, text] of raw.entries()) {
    const read = section(text, at);
    if ("problem" in read) return { ok: false, ...read };
    sections.push(read);
  }
  // Excel keeps the fourth section for text, with conditions or without.
  if (sections[MAX_FORMAT_SECTIONS - 1]?.condition)
    return {
      ok: false,
      problem: "text_condition",
      section: MAX_FORMAT_SECTIONS,
    };
  const numbers = numberSections(sections);
  const conditional = numbers.some((each) => each.condition !== null);
  // Without conditions, the second section is the negative one: it may write a
  // sign or parentheses, not both (docs/specs/2026-12-09-conditional-formats.md, Signs).
  const negative = conditional ? undefined : numbers[1];
  if (negative !== undefined && !negative.text) {
    const parts = bodyParts(negative.body);
    if (parts.sign !== null && parenthesised(parts.pattern))
      return { ok: false, problem: "sign_with_parentheses", section: 2 };
  }
  return {
    ok: true,
    sections,
    conditional,
    unreachable: conditional ? unreachable(numbers) : null,
  };
};

/**
 * What mb check refuses: a format no renderer reads, or a section no value
 * reaches. A renderer still shows the reachable sections of the second kind.
 */
export const formatProblem = (
  format: string,
): { problem: FormatProblem; section: number } | null => {
  const parsed = parseFormat(format);
  if (!parsed.ok) return { problem: parsed.problem, section: parsed.section };
  return parsed.unreachable === null
    ? null
    : { problem: "unreachable_section", section: parsed.unreachable };
};

/** The section a number shows through, and whether it shows without its sign. */
export const sectionFor = (
  parsed: Extract<ParsedFormat, { ok: true }>,
  value: number,
): { section: FormatSection; unsigned: boolean } | null => {
  const sections = numberSections(parsed.sections);
  if (parsed.conditional) {
    const found = sections.find((each) => matches(each.condition, value));
    return found === undefined ? null : { section: found, unsigned: false };
  }
  const [positive, negative, zero] = sections;
  if (positive === undefined) return null;
  if (value < 0 && negative !== undefined)
    return { section: negative, unsigned: true };
  if (value === 0 && zero !== undefined)
    return { section: zero, unsigned: false };
  return { section: positive, unsigned: false };
};

/** The text section, the fourth, if the format has one. */
export const textSection = (
  parsed: Extract<ParsedFormat, { ok: true }>,
): FormatSection | null => parsed.sections[MAX_FORMAT_SECTIONS - 1] ?? null;

/** A body's quoted text and escapes in order; `@` is the text value, if given. */
export const bodyText = (body: string, value?: string) => {
  let shown = "";
  let quoted = false;
  for (let at = 0; at < body.length; at++) {
    const character = body[at] ?? "";
    if (character === "\\") {
      shown += body[at + 1] ?? "";
      at++;
    } else if (character === '"') quoted = !quoted;
    else if (!quoted && character === "@" && value !== undefined)
      shown += value;
    else shown += character;
  }
  return shown.trim();
};

/**
 * A body's pattern, the text it writes before its number and its text after,
 * and the sign it writes before its number. Before the first digit, quoted
 * text, escapes and spaces stay in place, as Excel shows them:
 * `"minus "#,##0`. The last `+` or `-` outside quotes before the first digit,
 * `\-` and `\+` included, is the sign, where the number's own sign goes
 * (docs/specs/2026-12-09-conditional-formats.md, Signs): `before` is the text
 * ahead of it, `between` the text from it to the number, as `+"€"#,##0`
 * writes `+` then `€`. Any other sign there is dropped, so a number shows
 * one. Quoted text and escapes after the number follow it. A currency bracket
 * and `_` or `*` spacing write nothing here.
 */
export const bodyParts = (body: string) => {
  let pattern = "";
  let before = "";
  let between = "";
  let sign: "+" | "-" | null = null;
  const literals: string[] = [];
  let quoted: string | null = null;
  let number = false;
  const write = (text: string) => {
    if (number) literals.push(text);
    else between += text;
  };
  const signed = (character: string) => {
    before += between;
    between = "";
    sign = character === "+" ? "+" : "-";
  };
  for (let at = 0; at < body.length; at++) {
    const character = body[at] ?? "";
    const next = body[at + 1] ?? "";
    if (character === "\\") {
      if (quoted !== null) quoted += next;
      else if (!number && (next === "+" || next === "-")) signed(next);
      else write(next);
      at++;
    } else if (character === '"') {
      if (quoted === null) quoted = "";
      else {
        write(quoted);
        quoted = null;
      }
    } else if (quoted !== null) quoted += character;
    else if (character === "[") {
      const end = body.indexOf("]", at);
      const close = end < 0 ? body.length : end + 1;
      pattern += body.slice(at, close);
      at = close - 1;
    } else if (character === "_" || character === "*") {
      pattern += character + next;
      at++;
    } else {
      if (/[0#?]/.test(character)) number = true;
      if (!number && (character === "+" || character === "-"))
        signed(character);
      else if (!number && /\s/.test(character)) between += character;
      pattern += character;
    }
  }
  return {
    pattern,
    before: sign === null ? "" : before,
    sign: sign as "+" | "-" | null,
    between,
    suffix: literals
      .map((each) => each.trim())
      .filter(Boolean)
      .join(" "),
  };
};

/**
 * The `+` and `-` a pattern writes after its number, as in `0-`, shown in
 * place as Excel shows them. A currency bracket, an exponent and `_` or `*`
 * spacing carry no sign.
 */
export const trailingSigns = (pattern: string) => {
  const plain = pattern
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[_*]./g, "")
    .replace(/[eE][+-][0#]+/g, "");
  const last = [...plain.matchAll(/[0#?]/g)].at(-1)?.index;
  return last === undefined ? "" : plain.slice(last + 1).replace(/[^+-]/g, "");
};

/** True when a negative section's body asks for parentheses, as `(#,##0)`. */
export const parenthesised = (pattern: string) =>
  /\(/.test(pattern.replace(/[_*]./g, ""));
