---
title: Report interactions
description: Add filters, drills and comparisons to a report, starting from anfra's gallery of interaction patterns.
---

Metrics Book supports Pages declared in `pages/` and anfra Data App reports under `semantic/apps/`. The e-commerce template now uses Pages. This guide covers interactions in HTML Data App reports; their SDK is separate from the built-in Pages blocks.

For Pages, use `mb page list --json`, `mb page preview PATH --png` and `mb page export PATH --markdown`. The [CLI reference](/docs/reference/cli/commands/#mb-page-export) lists the export formats and filters.

To make an HTML report do more, start from the [interaction gallery](https://anfra.ai/interaction-patterns/interaction-gallery.html) that anfra, from Holistics, publishes.

## What the gallery holds

Interaction patterns in 9 groups, plus a "Top picked" group of the ones readers reach for most:

- **Dates and time:** pick the period, its detail and what to compare it with.
- **Selections:** click or drag on one chart to filter the others.
- **Filters:** decide which rows count.
- **Tables and calculations:** top N, percent of total, running totals and the like.
- **Drilling:** go from a number to the detail behind it.
- **Scenarios and analyses:** what-if parameters, trend lines, cohorts.
- **Controls:** decide what each control and click changes.
- **Save and share:** bookmarks, saved views, undo.
- **Annotation:** notes, targets and flags, all marked as proposed.

Each pattern shows the interaction working, and its "Copy magic" button copies a prompt that adds the pattern to your own Data App.

## How your agent adds one

1. Pick the pattern for the question the report should answer. "Drill down" shows which days made a spike; "What-if parameter" tests a price change before you make it.
2. Copy its prompt with "Copy magic", and give it to your agent with the report, for example `semantic/apps/executive/flash.html`.
3. The agent adds the interaction through anfra's SDK. The report still asks for metrics by name, so every number keeps its one definition.
4. Run `mb check`. It compiles every query in every report with anfra, so a broken one fails before anyone reviews it. Then review the change in a pull request like any other.

## What works differently here

- **Rows behind a number.** anfra's own "View underlying data" menu item needs a plugin that Metrics Book does not load. Your agent lists the rows with a second query, which keeps your row rules and masks. On a Page a reader opens them with a click, and `mb metric rows` or `get_metric_rows` writes the query for your agent to reuse.
- **Narrowing the rest of the page.** On a Page, give a `table` `filter:` with the name of a page filter on its rows, and a press on a row's name sets that filter, so every block narrows and Back undoes it; see [Narrow the Page from a table row](/docs/guides/pages/#narrow-the-page-from-a-table-row). Every table also offers it in a [row's menu](/docs/guides/pages/#open-a-rows-menu), which a drawn table has too. In an HTML app, use `app.mapCrossFilter`.
- **Images.** A report runs in a sandboxed frame and shows only images stored inside the report itself. It cannot load one from another site.
- **Opening another page.** A link in an HTML app goes nowhere. To open an entity Page, declare it in the report's `_meta.yaml` entry and call `mb.open(key)`; see [Save and open from an HTML app](/docs/guides/pages/#save-and-open-from-an-html-app).

`mb help reports` tells your agent which pattern fits which question.

The gallery is anfra's work and publishes no licence, so Metrics Book links to it and does not copy its prompts.
