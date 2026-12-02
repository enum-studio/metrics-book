import type { ValuesAnswer } from "@metrics-book/charts";
type Grain = ValuesAnswer["grain"];

const NUMBER = /^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/u;
export const day = (date: Date) => date.toISOString().slice(0, 10);
export const addDays = (date: string, days: number) =>
  day(new Date(Date.parse(date) + days * 86_400_000));

export function bucketOf(date: string, grain: Grain, weekStart: number) {
  if (grain === "day") return date;
  if (grain === "month") return `${date.slice(0, 7)}-01`;
  return addDays(date, -((new Date(date).getUTCDay() - weekStart + 7) % 7));
}

/** anfra answers every number as text: a decimal's digits or a double's shortest form. */
export function numeric(cell: unknown): string | null {
  if (cell === null || cell === undefined) return null;
  // A double divided by zero: no number the wire can carry, and no value to read.
  if (cell === "NaN" || cell === "Infinity" || cell === "-Infinity")
    return null;
  if (typeof cell !== "string" || !NUMBER.test(cell))
    throw new Error("A values query answered a cell that is not a number");
  return cell;
}

export function compared(
  { value, comparison }: { value: string | null; comparison: string | null },
  direction: string | undefined,
) {
  const change =
    value === null || comparison === null || Number(comparison) === 0
      ? null
      : (Number(value) - Number(comparison)) / Math.abs(Number(comparison));
  if (change === null) return { change, verdict: null };
  if (Math.abs(change) < 0.005) return { change, verdict: "flat" as const };
  if (direction !== "higher_is_better" && direction !== "lower_is_better")
    return { change, verdict: null };
  return {
    change,
    verdict:
      change > 0 === (direction === "higher_is_better")
        ? ("better" as const)
        : ("worse" as const),
  };
}

// What a terminal acts on when a shown query is pasted: every C0 control but
// tab, newline and carriage return, which are written as escapes, then DEL and
// C1 (ESC [201~ ends a bracketed paste, Ctrl-C interrupts).
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
// AML's string escapes (semantic_rules/aml.py ESCAPES), written in one pass.
const ESCAPED: Record<string, string> = {
  "\\": "\\\\",
  "'": "\\'",
  $: "\\$",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/**
 * A value as an AQL literal: text in single quotes with AML's escapes, so it
 * reads back as exactly the value. Text holding any other control character
 * cannot be shown safely, and is null.
 */
export function aqlLiteral(value: string | number | boolean): string | null {
  if (typeof value !== "string") return String(value);
  if (CONTROL.test(value)) return null;
  return `'${value.replace(/[\\'$\n\r\t]/gu, (character) => ESCAPED[character] ?? character)}'`;
}

/**
 * A picked member as the AQL filter clause it stands for, or null when its text
 * holds a control character a pasted command could act on. The service sends
 * the member as a structured filter; the shown query writes it out, so the
 * query a reader copies is the query that ran.
 */
export function memberFilter(
  field: string,
  member: string | number | boolean | null,
): string | null {
  if (member === null) return `${field} is null`;
  const literal = aqlLiteral(member);
  return literal === null ? null : `${field} == ${literal}`;
}

/** The one query of a view: each level's numbers are columns of the same rows. */
export function valuesAql(view: {
  metric: string;
  date: string;
  field: string | null;
  shift: string | null;
  grain: Grain;
  start: string;
  end: string;
  /** One more filter clause, as memberFilter writes it. */
  filter?: string | null;
}) {
  const { metric, date, field, shift } = view;
  const pair = (name: string, ...over: string[]) => {
    const value = over.length
      ? `${metric} | of_all(${over.join(", ")}, keep_filters: true)`
      : metric;
    return [
      `${name === "" ? "" : `${name}_`}value: ${value}`,
      ...(shift === null
        ? []
        : [
            `${name === "" ? "" : `${name}_`}comparison: ${value} | relative_period(${date}, interval(${shift}))`,
          ]),
    ];
  };
  const measures = [
    ...pair(""),
    ...(field === null
      ? []
      : [...pair("period", field), ...pair("member", date)]),
    ...pair("total", date, ...(field === null ? [] : [field])),
  ];
  return `explore {
  dimensions {
    period: ${date} | ${view.grain}()${field === null ? "" : `,\n    member: ${field}`}
  }
  measures {
    ${measures.join(",\n    ")}
  }
  filters { ${date} >= @${view.start}, ${date} <= @${view.end}${view.filter ? `, ${view.filter}` : ""} }
  sorts { period asc }
}`;
}
