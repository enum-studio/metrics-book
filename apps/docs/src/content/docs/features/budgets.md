---
title: Budgets
description: A metric's target owners set each day, month, quarter or year in Metrics Book. Each write is checked and logged, and where the metric has a plan, every page, agent and API reads it there.
---

## Set the plan beside the metric

Which metrics take a target, and who sets each, are in git. The numbers are entered by the people who own them, on the metric's Targets tab or with `mb budgets set`. Both write the same record, checked by Cerbos and logged.

## Know the rules

- `records/budget.yml` lists the metrics that take a target, each with a plan metric beside it. `metrics: any` gives every metric one, a rate or an average included.
- A month has one target or a target for every day, never both. Its days add up to the month.
- A rate or an average takes a level. It holds on each day and is never added up.
- A percentage is stored as a fraction: 62% is 0.62, in a CSV file too. The Targets tab takes 62. For 62.5% the type's `value` field needs `scale: 3` or more.
- A target follows its metric's value: who may not see the value sees no target and sets none.
- `owners_from` names who sets a target: a team tag, or the metric's folder. A role on a folder covers the folders below it. `owners: true` on the action lets them run it.
- A month's target is locked on the first day of the next month, in UTC.
- An edit adds a version, and a second target for the same metric and period is refused.
- No MCP tool writes a target. An agent sets one only with a person's own sign-in, when that person asks.

## Learn more

- [Budgets on metricsbook.io](https://metricsbook.io/plan/budgets/)
- [`mb budgets`](/docs/reference/cli/commands/#budgets)
