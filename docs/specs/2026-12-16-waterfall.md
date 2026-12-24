# Waterfall on a page

A reader can follow a balance from the day before the period to the last day, see the changes and compare each with the prior period. Any project can use the same block. Keep the existing metric tree bridge unchanged.

```yaml
- waterfall:
    count: closing_stock
    label: Units in stock
    steps:
      - units_received
      - {metric: units_sold, sign: -1, label: Sold}
      - label: Other shipments
        sign: -1
        sum:
          - {metric: units_shipped, where: {channel: wholesale}}
          - units_donated
    rest: Other
    scale: zoomed
```

## File and catalog

Require a dated balance metric in count and 1 to 8 steps. Refuse additive rollup:sum counts. Optional start names a different balance metric on the first day. Without it read count on the preceding day. Read count on the closing day. A step names one dated metric or a sum of 2 to 4 terms. Use the existing figure where syntax and checks. Require a parent label for a sum or a filtered step. Each step may set sign (1 or -1), label and better (up, down, neither). Reject duplicate steps and ambiguous labels. Optional label names the unit in the headline, rest labels the residual, scale is zoomed (default) or zero. Optional compare:false disables comparison. Optional completed_days:true draws the complete days of the period alone, against the same days of the comparison (docs/decisions/pages.md, "A change ends on the last complete day"). Optional empty_start: zero treats an observed empty opening as zero for newly covered populations. No other missing balance becomes zero.

Catalog inputs hold count and optional start as resolved {dataset, metric}, steps as [{terms: [{dataset, metric, where?}], label?, sign?, better?}], using the usual resolved figure where arrays. Preserve other declared keys. Do not change other blocks.

## Read and present

Use ordinary page read scalar parts, the same page, entity and figure filters, permissions and number formats as other blocks. Shared functions in @metrics-book/charts/waterfall resolve a flattened set of requests, periods, labels and signed rows for web, page Markdown and exports. Opening and closing row names apply across periods. Suppress the derived residual and plot if any input is refused, masked or unavailable. Never infer a restricted value. Empty movement results may count as zero only on authorized, successful reads. Show a residual when nonzero in either period. Omit percentages with zero denominators. The change of a loss uses its original signed denominator and colours follow the signed benefit. Never colour the residual as good or bad.

Desktop shows headline, net change and a linear waterfall beside the table. Zoomed chooses a rounded, explicitly labelled nonzero baseline below the lowest running balance where possible. From zero switches to full totals. Both views cover all running balances on one scale. No minimum bar height. Preserve labels, row and bar highlighting by hover and keyboard, fixed kit text and both themes. A container too narrow to set them side by side, under 56rem, sets the plot above the table, so a half width block keeps its chart; under 35rem the table stands alone. Check comparison off, different day ranges, missing data and withheld inputs. Verify browser layout at 1920, 1280, 768 and 375 pixels and both modes.

## Delivery

One coordinated change covers the CLI schema, catalog and plan, API planning and Markdown, shared chart model, web and preview handling. Use focused tests on a test node, then independent general and security review. Adoption is a page file change after a core release. Revert the page file before downgrading core.
