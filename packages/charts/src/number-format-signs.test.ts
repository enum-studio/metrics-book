import { describe, expect, it } from "vitest";
import cases from "./number-format-cases.json" with { type: "json" };
import signCases from "./number-format-sign-cases.json" with { type: "json" };
import { formatDifference, formatValue } from "./index.js";

// Python only parses, so the sign cases are TypeScript's alone
// (docs/specs/2026-12-09-conditional-formats.md, Signs).
const DISPLAYS = [undefined, "never", "exceptZero", "always"] as const;
type Display = (typeof DISPLAYS)[number];

const options = (locale: string, signDisplay: Display) => ({
  locale,
  currency: "EUR",
  ...(signDisplay === undefined ? {} : { signDisplay }),
});

const RENDERERS = { formatValue, formatDifference } as const;

describe.each(signCases)("$format in $locale", (each) => {
  it.each(Object.keys(RENDERERS) as (keyof typeof RENDERERS)[])(
    "%s writes one sign where the format puts it",
    (name) => {
      const render = RENDERERS[name];
      const shown = Object.fromEntries(
        Object.keys(each[name]).map((value) => [
          value,
          DISPLAYS.map((display) =>
            render(value, each.format, options(each.locale, display)),
          ),
        ]),
      );
      expect(shown).toEqual(each[name]);
    },
  );
});

/** A format's sections, split on `;` outside quotes and escapes. */
const sections = (format: string) => {
  const found: string[] = [];
  let current = "";
  let quoted = false;
  for (let at = 0; at < format.length; at++) {
    const character = format[at] ?? "";
    if (character === "\\") {
      current += character + (format[at + 1] ?? "");
      at++;
    } else {
      if (character === '"') quoted = !quoted;
      if (character === ";" && !quoted) {
        found.push(current);
        current = "";
      } else current += character;
    }
  }
  return [...found, current];
};

/**
 * A section's own literal text: its quoted text, its escapes, except a `\-`
 * or `\+` before the number, which is the sign, and any `+` or `-` it writes
 * after its first digit placeholder, as `0-` does.
 */
const literals = (section: string) => {
  const texts: string[] = [];
  let after = "";
  let number = false;
  for (let at = 0; at < section.length; at++) {
    const character = section[at] ?? "";
    if (character === "\\") {
      const next = section[at + 1] ?? "";
      if (number || !/[+-]/.test(next)) texts.push(next);
      at++;
    } else if (character === '"') {
      let quoted = "";
      for (at++; at < section.length && section[at] !== '"'; at++)
        quoted += section[at] === "\\" ? (section[++at] ?? "") : section[at];
      texts.push(quoted.trim());
    } else if (character === "[") {
      const end = section.indexOf("]", at);
      if (section[at + 1] === "$") texts.push(section.slice(at + 2, end));
      at = end;
    } else if (character === "_" || character === "*") at++;
    else if (/[0#?]/.test(character)) number = true;
    else if (number && /[+-]/.test(character)) after += character;
  }
  return { texts: texts.filter(Boolean), after, number };
};

const SIGNS = /[+\-\u2212]/gu;
const NONZERO = /[1-9\u0661-\u0669\u06f1-\u06f9]/u;

/** A text without its format's literals, each taken out once, from the end. */
const outside = (text: string, format: string, display: Display) => {
  let rest = text;
  const read = sections(format).map(literals);
  for (const literal of read.flatMap((each) => each.texts)) {
    const at = rest.lastIndexOf(literal);
    if (at >= 0) rest = rest.slice(0, at) + rest.slice(at + literal.length);
  }
  // A sign written after the number, as `0-`, follows the number's last
  // character. It shows as written only when the caller sets no signDisplay;
  // with one, the number's own sign is the only sign.
  const after =
    display === undefined
      ? Math.max(...read.map((each) => each.after.length))
      : 0;
  return after === 0
    ? rest
    : rest.replace(
        new RegExp(
          `(?<=[^\\s+\\-\\u2212\\u200e\\u200f\\u061c])[\\u200e\\u200f\\u061c]*[+-]{1,${after}}(?=[^+-]*$)`,
          "u",
        ),
        "",
      );
};

/** The literals every number section with a digit writes: every number shows them. */
const kept = (format: string) => {
  const all = sections(format)
    .slice(0, 3)
    .map(literals)
    .filter((each) => each.number)
    .map((each) => each.texts);
  return (all[0] ?? []).filter((text) =>
    all.every((each) => each.includes(text)),
  );
};

// A sign written after the number: with a signDisplay it must not add a second.
const TRAILING = ["0-", "0+", "0.0%+", "#,##0;0-", "0+;0-"];
const LISTED = [...new Set(signCases.map((each) => each.format))];
const SHARED = (cases as { format: string; problem?: string }[])
  .filter(
    (each) =>
      each.problem === undefined || each.problem === "unreachable_section",
  )
  .map((each) => each.format);
const LOCALES = [
  "en-GB",
  "sv-SE",
  "he-IL",
  "ar",
  "fa-IR",
  "nb-NO",
  "fi-FI",
  "de-DE",
  "nl-NL",
  "tr-TR",
];
const VALUES = [-1234.5, -5, -0.05, -0.0049, 0, 0.0049, 0.05, 5, 1234.5];

it("shows at most one sign, the value's, and keeps the format's literals", () => {
  const broken: string[] = [];
  let checked = 0;
  for (const format of new Set([...LISTED, ...SHARED, ...TRAILING])) {
    const listed = LISTED.includes(format);
    const conditional = /\[[<>=]/.test(format);
    for (const locale of LOCALES)
      for (const value of VALUES)
        for (const display of DISPLAYS)
          for (const notation of ["standard", "compact"] as const)
            for (const [name, render] of Object.entries(RENDERERS)) {
              const text = render(value, format, {
                ...options(locale, display),
                notation,
              });
              checked++;
              const rest = outside(text, format, display);
              const signs = rest.match(SIGNS) ?? [];
              const sign = signs[0];
              const wrapped = /^\(.*\)$/u.test(text);
              const problem = (rule: string) =>
                broken.push(
                  `${rule}: ${name}(${value}, ${JSON.stringify(format)}, ${locale}, ${display}, ${notation}) = ${JSON.stringify(text)}`,
                );
              // (a) one sign at most outside the format's own text.
              if (signs.length > 1) problem("two signs");
              // (b) the sign agrees with the value; never and parentheses show none.
              if (sign !== undefined) {
                if (display === "never") problem("sign under never");
                else if (value > 0 && sign !== "+") problem("wrong sign");
                else if (value < 0 && sign === "+") problem("wrong sign");
                else if (value === 0 && (display !== "always" || sign !== "+"))
                  problem("sign on zero");
              }
              if (display === "never" && wrapped)
                problem("parentheses under never");
              const shows = NONZERO.test(rest);
              if (
                shows &&
                value > 0 &&
                (display === "always" || display === "exceptZero") &&
                sign !== "+"
              )
                problem("missing plus");
              if (
                shows &&
                value < 0 &&
                display !== "never" &&
                (listed || name === "formatDifference") &&
                sign === undefined &&
                !wrapped
              )
                problem("missing minus");
              // (c) the format's literals survive intact.
              if (!conditional)
                for (const literal of kept(format))
                  if (!text.includes(literal)) problem(`lost ${literal}`);
            }
  }
  expect(broken).toEqual([]);
  expect(checked).toBeGreaterThan(50_000);
});
