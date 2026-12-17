---
title: Goals
description: A plan is one file a year, with the number at the root, the numbers under it and the levels to hold. Each goal shows where it stands against its target to date.
---

## Track each number against its plan

The Goals page draws the year's plan as a tree. Each goal shows what it has reached so far, its target to date, its progress and whether it is on track.

## Read the gap as a number or a percent

A small market's miss reads best as a number: 5 sales short is clear where 60% of target is not. Each goal shows its gap beside its progress, and the "Percent gap" and "Absolute gap" switch above the tree changes every row at once. The absolute gap is so far minus target to date, signed and in the metric's own unit; a rate's gap is in points. It is green when it helps and red when it hurts, by the metric's `direction:`. The choice is kept in the address (`?gap=absolute`), so a link opens on it.

## Write the plan in a file

- The plan is `goals/<year>.yml` in your project, written by your agent and tested by `mb check`.
- `target_gap: absolute` (or `percent`, the default) sets which gap the page opens on. It is the only setting: the reader's switch decides after that. Any other value is refused as `goals.target_gap`.
- `mb goals show` reads the goals through the same governed queries as the Goals page. `--json` and MCP `get_goals` carry both `gap` and `pace`; the text reads the plan's `target_gap`, or `--gap absolute|percent`.

## Learn more

- [Goals on metricsbook.io](https://metricsbook.io/read/goals/)
- [Build Pages and team navigation](/docs/guides/pages/)
- [`mb goals`](/docs/reference/cli/commands/#goals)
