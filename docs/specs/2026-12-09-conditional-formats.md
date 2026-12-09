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
number; with two, the second formats negatives; the third formats zero. A
fourth section formats a text value, where `@` stands for the text, with
conditions or without, as in Excel; it takes no condition. A text value with
no fourth section is refused by the renderer, as before conditional formats.

A negative section receives the number without its sign, as Excel does, and
shows the `-` or `+` its body writes, in place: `#,##0;-#,##0` shows -5 as
`-5`, `0.0%;-0.0%` shows -0.5 as `-50.0%`, `[$€]#,##0.00;-[$€]#,##0.00`
shows -5 as `-€5.00`, and `#,##0;(#,##0)` shows `(5)`. A sign inside a
currency bracket, an exponent or `_` and `*` spacing is no literal. Every
other section, a single-section format's included, shows the number with its
own sign.

A number never shows two signs. Excel puts a negative number's minus in
front of a section's whole text, so it can show two: measured on LibreOffice
26.8, which follows Excel's rules here, `+0.0%` shows -0.05 as `-+5.0%`, `-0`
shows -5 as `--5` and `[<5]-0.0` shows -3 as `--3.0`. A section whose
condition admits only negatives, `[<0]-0.0;0.0`, already shows -5 as `-5.0`
there. A reader takes a doubled sign for a typo, so Metrics Book writes one,
decided by the sign written nearest before the number:

- `+` shows the value's sign always, in its place: `+0.0%` shows 0.05 as
  `+5.0%`, -0.05 as `-5.0%` and 0, which has no sign, as `0.0%` (Excel
  `+0.0%`).
- `-` is the sign itself, so the number shows without its own: `[<0]-0.0;0.0`
  shows -5 as `-5.0`, and `-0` shows -5 as `-5`. A section that writes `-`
  shows a positive value with it too, as Excel does.
- With neither, a negative number's own minus leads the section's text, as
  in Excel: `"€"#,##0` shows -5 as `-€5`.
- Signs and spaces written together before the number count as one, the
  nearest; a sign after the number stays after it (`0-`).

Quoted text and escaped characters before the number stay before it, as in
Excel: `#,##0;"minus "#,##0` shows -5 as `minus 5` and `#,##0;\-#,##0` as
`-5`. Text after the number follows it after a space, as before.

With a condition in any section, the first section whose condition matches
wins and shows the signed number. A section without a condition matches
everything, so it belongs last as the fallback. A value no section matches
shows as a plain number, never another section's label.

A difference between two values, such as a KPI tile's change, its biggest
gap, a sheet's change, a chart's variance and a budget's variance, is no
level, so a label such as "Watch" would misread it. `formatDifference`
writes it through the first number section with no condition and not text
alone, or as a plain number when there is none, with that section's sign
rules: `+0.0%;-0.0%;0.0%` shows ±0.05 as `+5.0%` and `-5.0%`, and 0 as
`0.0%`. A caller that shows the direction itself passes `signDisplay`, which
then owns the sign and drops the format's: a KPI tile's pill, its hint and a
sheet's change sit beside an arrow or Up and Down and pass `never`; a tile's
inline change and its biggest gap pass `exceptZero`. Null stays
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
status as a chip: the kit's Status component, `<span class="mb-status"
data-status="warning">Watch</span>`, so built-in blocks, reports and custom
blocks draw it from one kit (`docs/specs/2026-12-07-design-kit.md`, K3). It
shares the change's outcome colours and the pill's shape: the `-soft` token
as ground, the status token as ink and `--mb-radius-chip`. No hex. A value
without a status renders as text, as today. There is no pivot on main. The
Status chip raised the kit to 0.4.0 and its minified budget from 12 KB to
12.5 KB: 0.3.0 had 36 bytes left, and the chip needs about 160.

The default palettes differ on warning: Harbor's `warning` is an amber
(`#9a5b00` on `#fdf3e1`), while Bottle's, the default, is a grey
(`#444d54` on `#f1f3f4`), so a Watch chip in Bottle barely differs from a
neutral value. `packages/tokens` has an amber, `--load-warning`, but only for
a skipped load and outside the `--mb-` roles the kit may name. Follow-up for
the design system: give Bottle a warning hue of its own, measured for
contrast like the others.

## anfra

anfra compiles the metric's `format` and keeps it a free string. Its own
`validate`, which the anfra check runs, accepts
`[>=2][status:worse]"At risk";[>=1][status:warning]"Watch";[status:better]"Healthy"`
on anfra 0.25.0, so the status tag stays inside the format. A separate
metric property is no option: anfra refuses one it does not know
("Property 'not_a_property' does not exist on type 'Metric'.").

## What `mb check` refuses

`semantic.format_invalid` on a metric's `format`, with the field, the format,
the rule and a suggestion that passes:

- an unclosed quote or a trailing `\`;
- more than 4 sections;
- a bracket that is no condition, status or currency (`[$€]`); a condition
  number is ASCII digits;
- a condition on the fourth section, which is for text;
- a status other than better, warning or worse;
- two conditions or two statuses in one section;
- a section no value can reach: after a fallback, or covered by the
  conditions before it (`[>=1]` then `[>=2]`).

Every format in the templates and `examples/ecommerce` passes.

## Left out

Excel colours, dates and times, `?` and fraction patterns, scaling commas,
`*` fill and `_` spacing beyond what `formatValue` already does, and
formatting in the Markdown and MCP exports.
