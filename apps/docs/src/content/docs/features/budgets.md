---
title: Budgets
description: A metric's budget owners set each month, quarter or year in Metrics Book. Each write is checked and logged, and the budget becomes the plan every page, agent and API reads.
---

## Set the plan beside the metric

Which metrics take a budget, and which team sets each, are in git. The numbers are entered by the people who own them, on the metric's Budget tab or with `mb budgets set`. Both write the same record, checked by Cerbos and logged.

## Know the rules

- `records/budget.yml` lists the metrics that take a budget, each with a plan metric beside it. `mb check` refuses a rate or an average.
- A month's budget is locked on the first day of the next month, in UTC.
- An edit adds a version, and a second budget for the same metric and period is refused.
- No MCP tool writes a budget. An agent sets one only with a person's own sign-in, when that person asks.

## Learn more

- [Budgets on metricsbook.io](https://metricsbook.io/plan/budgets/)
- [`mb budgets`](/docs/reference/cli/commands/#budgets)
