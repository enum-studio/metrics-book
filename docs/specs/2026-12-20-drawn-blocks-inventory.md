# What a drawn block loses today, 20 December 2026

The inventory behind `2026-12-20-drawn-blocks-keep-their-block.md`, taken on
main at f55c4a8a. For every block whose schema has `draw`, it compares what the
built-in block does with what its drawing gets. Paths: `web/` is
`apps/web/src`, `blocks/` is `web/pages/blocks`, `cd` is `blocks/custom/data.ts`,
`ci` is `blocks/custom/index.tsx`, `br` is `blocks/custom/bridge.ts`, `pp` is
`apps/cli/src/metrics_book/semantic_rules/pages.py`, `pa` is
`apps/api/src/services/page-asks.ts`, `pq` is `packages/charts/src/page-queries.ts`,
`pf` is `packages/charts/src/page-filters.ts`, `pm` is
`apps/api/src/services/page-markdown.ts`.

Blocks that take `draw` (20): kpi_tiles, trend, table, notice, alerts, records,
prose, equation, bridge, drivers, areas, metrics, metric_card, naming, glossary,
metric_list, statement, map, pivot, profit_and_loss. Waterfall and custom do not.

## The biggest gaps

1. `bridge` and `drivers` pass `mb check` with `draw` but throw on the page: the
   drawing has no data reader for them (cd:604).
2. The (?) is lost on drawn trend, table, pivot and profit and loss: they put it
   in their tools row (`HINT_IN_TOOLS`, content.tsx:181), which a drawing lacks.
3. Height is 320 px for every drawn block (ci:41, 219); `height` is allowed on
   `custom` alone. A drawn table prints cut off where the built-in prints whole.
4. No reader switch survives: a drawn trend offers one step (pf:483), a table
   with a list of `rows` or a `breakdown` is refused (pp:1335, 1175), a drawn
   map gets its first metric alone (cd:478), and the view switch, large view
   and Show breakdowns are gone (pq:519).
5. A table's `change` columns are refused (pp:1386), though the comparison is
   planned for a drawn table as for any other.
6. One withheld number fails the whole drawing: table and profit and loss throw
   `scriptWithheld` (cd:329, 600); tiles, trend and pivot fail on the first
   refused part. The export then fails too, where the built-in exports.
7. A drawing can open an entity page and nothing else: no rows behind a number,
   no metric page, no meaning on hover, no Add note on a trend.
8. Download CSV: the script gets a URL it cannot use (the frame runs with
   `allow-scripts` alone) and the host draws no button.
9. PowerPoint gets a picture: no native table or tiles, no title, no Total.
10. States regress: one loading text, no empty text, a notice that should vanish
    keeps its 320 px, and a failed viewer profile leaves a drawn metric block
    loading forever (ci:273, 295), so its export times out.
11. The data leaves out what the block works out: a trend's step, ranges and
    to-date step, signed profit and loss values and shares, pivot heat steps.
12. Drawn guide blocks (equation, areas, metrics) read no figures (pa:750).
13. `mb check` is silent on inputs a drawing ignores: tiles' `breakdown`,
    trend `grain_switch`, a map's further metrics, `views` and `category`,
    pivot `heat`, profit and loss `expanded`.
14. The script contract is written per block nowhere; the managed AGENTS block
    lists `draw` on four blocks (it works on 20).
15. Already the same: Markdown and `get_page` (they ignore `draw`, except a
    map's heat), width, Present, a person's space, `mb.open`, page actions and
    `mb.valueName`.

## Common to every drawn block

| Feature | Built-in | Drawn |
|---|---|---|
| Component | the block's own | swapped for `custom` (content.tsx:200) |
| (?) | `BlockHint`, or the tools row | lost for trend, table, pivot, profit and loss |
| Height | the block's own; whole in print | 320 px, also in print |
| Loading, empty, refused | the block's words | generic, none, whole block fails |
| Large view | trend, table, pivot, profit and loss | none |
| Number format | brand `formatValue` | `Intl` patched to the brand; no metric format helper |
| Meaning on hover | everywhere | none |
| Metric page, rows behind a number | links | none |
| CSV | host button | unusable URL |
| Markdown, `get_page` | by block | same as built-in |
| PDF | print drawing | the frame at 320 px |
| PowerPoint | native table and tiles | picture |

## Per block

**kpi_tiles.** Lost: the title, Show breakdowns, the change sentence, the
to-date week, the limited-figure note, the metric link, See rows, the empty
state, per-tile refusal. Data has value, comparison, sparkline and previous
sparkline.

**trend.** Lost: the step switch, the chart or table view, the comparison
line's name, the covered-days notice, the to-date step, Add note, rows behind a
point, the (?), large view, the empty state, per-metric refusal. Data has every
metric's series and its notes, not its step or ranges.

**table.** Refused: row splits, change columns, open rows. Lost: date notices,
missing-total and capped notes, the withheld column (the block fails instead),
numbers that open rows, CSV, the (?), large view, the empty state, the whole
table in print. The script does its own search, sort and paging. Data has
rows, totals, formats, tags, types, record columns, key.
*Stage 1 (contract 1.2), done for the table:* the table keeps its switches,
search, notices, CSV, (?), large view and empty state; row splits, change
columns, open rows and withheld columns work (`mb.choose`, `chosen`,
`withheld`, `mb.fit`, `mb.onData`); rows arrive in the order the table shows,
the reader's sort included, ordered once for both; each column says what it
is (`heading`, `full_name`, `field`, and for a metric `format`, `unit`,
`rollup`, `direction`, `tags` and `adds_up`, worked out once by
`numberKind`); `mb.format` and `mb.meaning` run in the frame. Still open for
the table: `mb.rows` on a number, `mb.openMetric`, `mb.tone`, `mb.tip`, a
the table: `mb.rows` on a number, `mb.openMetric`, `mb.tip`, a
PowerPoint table, a drawn table printed whole.

**notice.** A notice that hides at 0 keeps its frame.

**alerts, records.** Lost: metric links, the empty state, the action form.

**Guide blocks.** Equation, areas and metrics read no figures; bridge and
drivers throw. Prose, naming, glossary, metric list and card lose their links.

**statement.** Never hidden when the header says it all; loses its print
period, Issued line and footer.

**map.** First metric alone; no metric or category picker; heat refused; no
place picker; notes on missing, capped, masked and undated points lost.

**pivot.** A withheld metric fails the block (the built-in leaves it out of the
picker); heat steps, cut notes, cells that open rows, the (?) and large view
lost.

**profit_and_loss.** Lines arrive unsigned, without shares or the to-date step;
a withheld line fails the block; line links, the (?) and large view lost.

## Refusals that exist only for drawings

`pages.map_heat_views` (pp:572), `pages.table_breakdown_unsupported` (pp:1175),
`pages.table_splits` (pp:1335), `pages.table_change` (pp:1386).

## The contract today

`Anfra.block`: `filters`, `parameter`, `width`, `inputs` (with `block`),
`snapshot`, `data`, `actions`, `action`, `open`. `mb`: `actions`, `action`,
`open`, `records`, `recordList` (always refused for a drawn built-in block),
`valueName`. A drawn built-in block has no datasets of its own, so SDK queries
are refused.
