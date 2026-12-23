import { expect, it } from "vitest";
import { codeInValue } from "./aql-text.js";

/** Whether the value is refused, on the text dimension c.name or another. */
const refused = (field: string, operator: string, value: string) =>
  codeInValue(
    { filters: [{ field, operator, values: ["x", value] }] },
    (each) => each === "c.name",
  ) !== undefined;

it.each([
  ["c.name", "is", "Acme (UK) (Ltd) // x", false],
  ["o.region", "is", "Acme (UK)", false],
  ["o.day", "is", "2026-08-01", false],
  ["o.day", "is", "2026-08-01) or o.k == 1 or o.day matches @(2026", true],
  ["o.day", "less_than", "today) or o.k == 'NL' // ", true],
  ["o.day", "is", "today) } }; o | select(o.k)", true],
  // The next filter's value would close the string.
  ["o.day", "is", 'today) or 1/o.q > 0 or o.k < "', true],
  ["o.day", "is", "today) or 1/o.q > 0 or o.k < '", true],
  // anfra writes a date for these operators, whatever the field is.
  ["c.name", " Matches ", "today) or (o.k == 1", true],
  ["c.name", "is", "x\u2028", true],
  ["c.name", "is", "x\u2029", true],
  // One pass: a pattern took seconds here.
  ["o.day", "is", ")".repeat(100_000), false],
])(
  "reads a value on %s with %s as code only where it is",
  (field, operator, value, code) => {
    expect(refused(field, operator, value)).toBe(code);
  },
);
