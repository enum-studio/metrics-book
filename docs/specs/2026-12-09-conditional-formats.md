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

With a condition in any section, the first section whose condition matches
wins and shows the signed number. A section without a condition matches
everything, so it belongs last as the fallback. A value no section matches
shows as a plain number, never another section's label.

### Signs

A number shows at most one sign, and it is the value's own. Excel puts a
negative number's minus in front of a section's whole text, so it can show
two: measured on LibreOffice 26.8, which follows Excel's rules here, `+0.0%`
shows -0.05 as `-+5.0%`, `-0` shows -5 as `--5` and `[<5]-0.0` shows -3 as
`--3.0`. A reader takes a doubled sign for a typo, and a `+` written into the
format must never show a loss as a gain. So the format says where the sign
goes, and the number says which sign it is:

- **Where.** The format's sign is the last `+` or `-` outside quotes before
  the first digit placeholder, whatever text sits between it and the number:
  `+"€"#,##0` writes the sign, then `€`, then the number, so it shows 5 as
  `+€5` and -5 as `-€5`. An escaped `\-` or `\+` there is the sign too
  (`#,##0;\-#,##0` shows -5 as `-5`). It leaves the format's text, and any
  other unquoted sign before the number is dropped. A body that writes no
  sign puts the number's sign before all of its text, as Excel does:
  `"€"#,##0` shows -5 as `-€5`. A sign inside quotes, inside a currency
  bracket, in an exponent or after the number (`0-`) is the format's own
  text and shows as written.
- **Which.** The renderer writes the number with
  `Intl.NumberFormat#formatToParts` and takes the sign only from its
  `minusSign` or `plusSign` part, never from the format's character. So the
  symbol is the locale's, with any bidi mark Intl writes beside it: sv-SE
  shows `"€"#,##0` -5 as `−€5`, with U+2212, and he-IL keeps the
  left-to-right mark before its `-`.
- **Whether.** A caller's `signDisplay`, `never`, `exceptZero` or `always`,
  decides whether a sign shows. Without one, a `+` in the format shows a sign
  on every value but zero: `+0.0%` shows 0.05 as `+5.0%`, -0.05 as `-5.0%`
  and 0 as `0.0%`. Otherwise Intl's auto applies: a negative value shows its
  minus and a positive one none, so `-"€"0` shows 5 as `€5`.

Without conditions, a negative section receives the number without its
sign, as Excel does, and the `-` it writes is the sign: `#,##0;-#,##0` shows
-5 as `-5`, `0.0%;-0.0%` shows -0.5 as `-50.0%`,
`[$€]#,##0.00;-[$€]#,##0.00` shows -5 as `-€5.00` and
`+"€"#,##0;-"€"#,##0;"€"0` shows -5 as `-€5`. A negative section that writes
no sign shows none, and `#,##0;(#,##0)` shows `(5)`, parentheses and no
minus. A caller's `never` still drops the sign or the parentheses: `5`.
Every other section, a single-section format's included, shows the number
with its own sign. A section with a condition shows the signed number:
`[<0]-"€"0.0;0.0` shows -5 as `-€5.0`.

A negative section writes a sign or parentheses, never both: `0;-(0)` and
`0;(-0)` would drop the written minus, so `mb check` refuses them with
`semantic.format_invalid` (`sign_with_parentheses`, section 2) and suggests
`#,##0;(#,##0)` or `#,##0;-#,##0`. Both parsers refuse it, and the shared
cases hold it. A sign written after the number (`0-`) is the format's own
text and shows as written, but a caller's `signDisplay` owns the sign: under
`never` the trailing sign is dropped, and under `exceptZero` or `always` it is
not added beside the number's own, so a pill beside an arrow shows `5`, never
`5-`. Text after the number stays.

Quoted text and escaped characters before the number stay before it, as in
Excel: `#,##0;"minus "#,##0` shows -5 as `minus 5`. Text after the number
follows it after a space and stays whole: `0" - -"` shows -5 as `-5 - -`.

A difference between two values, such as a KPI tile's change, its biggest
gap, a sheet's change, a chart's variance and a budget's variance, is no
level, so a label such as "Watch" would misread it. `formatDifference`
writes it through the first number section with no condition and not text
alone, or as a plain number when there is none, with that section's sign
rules: `+0.0%;-0.0%;0.0%` shows ±0.05 as `+5.0%` and `-5.0%`, and 0 as
`0.0%`, and `+"€"#,##0;-"€"#,##0;"€"0` shows -5 as `-€5`. A caller that
shows the direction itself passes `signDisplay`, which then decides whether
the sign shows while the format still places it: a KPI tile's pill, its hint
and a sheet's change sit beside an arrow or Up and Down and pass `never`; a
tile's inline change and its biggest gap pass `exceptZero`. Null stays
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

A chip at a tile's value size read as a button, so kit 0.5.0 draws a status
in a tile's value (`.mb-kpi-value > .mb-status`) as a dot and the word in
the status colour, with no ground. A status whose section is words alone, such
as "At risk", draws one type step below the value; a section that shows a
figure (`data-figure`, for example `[<0][status:worse]0.0%;[status:better]0.0%`)
keeps the value's size, so the headline number never shrinks. A table cell
keeps the chip. The SPA keeps a second look behind one constant,
`HEADLINE_STATUS` in `apps/web/src/shell/status-chip.tsx`: the chip at
body size in the value line, under the label. It ships as the dot.

Under a status, a tile's or a metric sheet's change line is muted text with
no outcome colour, so the status alone carries the colour. It compares the two
values' statuses in words: "1 level worse than last year", "Same level as the
prior period" (`statusChangeText` in `packages/charts`). A section of words
alone shows only the words. A section that shows a figure keeps its change
figure in front, muted: "↓ 5.1% · 1 level worse than last year". With no
comparison, or a comparison without a status, the line disappears and the dot
stays. A metric without a status format keeps the coloured change line.

The three status colours are one family, derived from the shared amber
(`--load-warning` in `packages/tokens`, `#905f00` and `#f2be55`): the same
OKLCH lightness and chroma, only the hue changes, on grounds derived the same
way (`docs/design/palettes.md`, The status trio). Dark texts sit at L 0.78 so
the red reads as red, not salmon. Every palette gets the trio derived on its
own resolved surface, a core palette, one that extends it and `mb brand theme`
alike, unless it sets a status role itself. The token
stays outside the `--mb-` roles the kit may name; the chip reads the
palette's roles.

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
- a negative section that writes both a sign and parentheses (`0;-(0)`);
- a section no value can reach: after a fallback, or covered by the
  conditions before it (`[>=1]` then `[>=2]`).

Every format in the templates and `examples/ecommerce` passes.

## Left out

Excel colours, dates and times, `?` and fraction patterns, scaling commas,
`*` fill and `_` spacing beyond what `formatValue` already does, and
formatting in the Markdown and MCP exports.
