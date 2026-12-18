---
title: Goals
description: A plan is one file a year, with the number at the root, the numbers under it and the levels to hold. Each goal shows where it stands against its target to date.
---

## Track each number against its plan

The Goals page draws the year's plan as a tree. Each goal shows what it has reached so far, its target to date, its progress and whether it is on track.

## Read the gap as a number or a percent

A small market's miss reads best as a number: 5 sales short is clear where 60% of target is not. Each goal shows its gap beside its progress, and the "Percent gap" and "Absolute gap" switch above the tree changes every row at once. The absolute gap is so far minus target to date, signed and in the metric's own unit; a rate's gap is in points. It is green when it helps and red when it hurts, by the metric's `direction:`. The choice is kept in the address (`?gap=absolute`), so a link opens on it.

## Sort the rows by any number

Click So far, Target to date, Progress, Landing or Goal to order the rows by it. A second click reverses, and a third returns to the plan's own order. The sort applies within each level: sibling goals among themselves, and the rows of an opened split among themselves. A goal keeps its children, so the tree never flattens. Progress sorts by what the gap switch shows: the percent of target to date, or the absolute gap in the metric's own unit. Rows with no value come last whichever way you sort, and so does a goal whose numbers you may not read. A split's rows sort by the name you are shown for a value, where the project names them.

Numbers compare only like with like. Every row of a split is one metric, so every column sorts. Sibling goals measured in different units (a count beside a rate) keep the plan's order for So far, Target to date and Landing, and say so under the table; Goal and Progress as a percent sort every level. The choice is kept in the address (`?sort=so_far&direction=desc`), so a link opens on it and switching the split, the period or the gap keeps it. Below 1280 pixels the table is cards, and a Sort by control above them offers the same choices.

## Write the plan in a file

- The plan is `goals/<year>.yml` in your project, written by your agent and tested by `mb check`.
- `target_gap: absolute` (or `percent`, the default) sets which gap the page opens on. It is the only setting: the reader's switch decides after that. Any other value is refused as `goals.target_gap`.
- `split_sort: gap` (or `so_far` or `name`) sets the order a split opens in: `gap` puts the market furthest behind its target first, reading the gap as the page shows it, `so_far` the largest first and `name` A to Z. Without it a split keeps its own order, and the reader's sort replaces it. Any other value is refused as `goals.split_sort`.
- `mb goals show` reads the goals through the same governed queries as the Goals page. `--json` and MCP `get_goals` carry both `gap` and `pace`; the text reads the plan's `target_gap`, or `--gap absolute|percent`.
- `mb goals show --sort so_far|target|progress|landing|name [--desc]` orders the rows as the page's headers do, and MCP `get_goals` takes `sort`, `direction` and `gap`. The answer's `sort` says which order was applied: the request's, or the plan's `split_sort` for splits. `direction` alone is refused as `goals.direction_without_sort`, and `--gap` alone is not sent, since it only changes how the text prints.

## Learn more

- [Goals on metricsbook.io](https://metricsbook.io/read/goals/)
- [Build Pages and team navigation](/docs/guides/pages/)
- [`mb goals`](/docs/reference/cli/commands/#goals)
