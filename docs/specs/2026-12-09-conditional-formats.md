# Conditional metric formats, 9 December 2026

Status: built on `claude/conditional-formats`.

## Problem

`formatValue` in `packages/charts` reads only the first `;` section of a
metric's `format`. A health level formatted
`[>=2]"At risk";[>=1]"Watch";"Healthy"` renders every value as
`2 >=2 At risk`: a wrong label, printed silently. `mb check` reads no format
at all, so nothing warns the author. Projects need Excel-style sections: a
level 0, 1 or 2 shown as Healthy, Watch or At risk, ideally as a coloured
chip.

## Grammar

A subset of Excel's number format, so a person who knows Excel reads it:

- Up to 4 sections, separated by `;` outside quotes.
- A section starts with up to one condition `[<op><number>]`, `op` one of
  `=`, `<>`, `<`, `<=`, `>`, `>=`, and up to one status tag
  `[status:better]`, `[status:warning]` or `[status:worse]`, in any order.
- The rest is the body: a number pattern as today (`#,##0.00`, `0.0%`,
  `[$€]#,##0.00`), a quoted literal (`"Healthy"`), or both (`0" visits"`).
  A body of quoted literals and escapes alone is text: it shows only the
  text. An empty body shows nothing, as in Excel.
- `\` escapes the next character, inside quotes or out: `"say \"hi\""`,
  `\;`. A `;` inside quotes never splits.
- Any other bracket (an Excel colour such as `[Red]`, a time code such as
  `[h]`) is refused, since no renderer would show it.

Without conditions, sections keep Excel's meaning: one section formats every
number; with two, the second formats negatives; the third formats zero; the
fourth formats a text value, where `@` stands for the text. A negative
section shows the number without its sign, wrapped in parentheses when its
body has them, as Excel shows `#,##0;(#,##0)`.

With a condition in any section, the first section whose condition matches
wins and shows the signed number. A section without a condition matches
everything, so it belongs last as the fallback. A value no section matches
shows as a plain number, never another section's label. Null stays
"No value". A format a renderer cannot read renders as if the metric had no
format: the number, never a wrong label. A section no value reaches is
refused by `mb check` but stops no renderer.

## One parser, two languages

`packages/charts/src/number-format.ts` parses and renders; every web caller,
KPI tiles, tables, charts and the PDF and PowerPoint exports (they render the
SPA) go through `formatValue`. The Markdown and MCP exports return raw values
with each column's format and format nothing today; that stays.
`apps/cli/src/metrics_book/semantic_rules/number_format.py` is the Python
twin that `mb check` uses: it parses only. Both test suites read
`packages/charts/src/number-format-cases.json`, so the twins agree on what
parses and what is refused; the TypeScript suite also checks each case's
rendered text.

## Chips

The kit already has three status colours: `--mb-better`, `--mb-warning` and
`--mb-worse`, each with a `-soft` ground. A status tag names one of them, in
the section it colours, so the format stays one Excel-like string and needs
no second property. `formatStatus(value, format)` returns the matching
section's status or null. KPI tiles and table cells show a value with a
status as a chip: the `-soft` token as ground, the status token as ink and
`--mb-radius-chip`, through the app's `bg-*-soft text-*` classes. No hex. A
value without a status renders as text, as today. There is no pivot on main.

## What `mb check` refuses

`semantic.format_invalid` on a metric's `format`, with the field, the format,
the rule and a suggestion that passes:

- an unclosed quote or a trailing `\`;
- more than 4 sections;
- a bracket that is no condition, status or currency (`[$€]`);
- a status other than better, warning or worse;
- two conditions or two statuses in one section;
- a section no value can reach: after a fallback, or covered by the
  conditions before it (`[>=1]` then `[>=2]`).

Every format in the templates and `examples/ecommerce` passes.

## Left out

Excel colours, dates and times, `?` and fraction patterns, scaling commas,
`*` fill and `_` spacing beyond what `formatValue` already does, and
formatting in the Markdown and MCP exports.
