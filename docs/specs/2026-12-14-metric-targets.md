# Targets on every metric, by month or by day

Extends `docs/specs/2026-11-30-metric-budgets.md`. The record type stays
`budget` and its action stays `set_budget`: renaming them would be a project
format change for no gain. People read "Targets".

## What a person can do

1. Open a metric, choose the Targets tab and set its targets there, when their
   role allows it.
2. Set a target for each day of a month, for example for a campaign.
3. Set a target on a ratio, an average or a count, not only on a metric that
   sums over days.

## Decisions (Martin, 14 December 2026)

### T1. A period has one grain, and that grain is the only source of its target

A month is set as a month or as days, never both. Switching June from a month
target of 900,000 to days replaces the month target. The days are then the
only target June has, and June's target is their sum.

- The screen fills the days from the target they replace: 30 days of 30,000.
  The person changes the campaign days, and sees the new sum beside the
  900,000 they started from. Nothing forces the two to match.
- The switch is one write: the month target is hidden and every day is created
  in one transaction, or nothing changes. It works the other way too.
- A write that meets a target at another grain is still refused with
  `records.period_overlaps`, unless the caller asks to replace it.
- A replaced target must be covered whole. Days in June cannot replace a
  target for the year, since the other eleven months would lose theirs
  (`records.replace_uncovered`). Split the year into months first.

### T2. A month set by day has every day

For one metric and split value, a calendar month holds no day targets or all
of them. Postgres checks this when the transaction commits
(`records.days_incomplete`, naming the first missing day), so no route can
leave a gap that reads as a target of nothing. A day with no expected sales
takes 0, which a person types.

The rule applies to types with `edit: owner`. Other period types keep theirs.

### T3. A metric that does not sum takes a level

The `rollup:` tag decides. `rollup:sum` is an amount to reach over the period.
Every other rollup is a level: an average order value of 80 for June means 80 for the
whole month.

- A level is never divided over days or added up. Switching a month to days
  fills each day with the month's level.
- A month set by day has no single level. The screen says "Set by day".
- A level can be split by a dimension, and has no Total row.

### T4. `metrics: any` lets a project give every metric a target

An `edit: owner` type may say `attach: {metrics: any}`. The build writes out
the list of metrics, so Postgres still refuses a metric that does not exist.
A name two datasets share is left out, since a record holds the bare name.

A metric named in the list keeps today's rules: it needs `plan_<metric>` and
`rollup:sum`, because pages and Goals read its plan from the warehouse. Under
`any`, a target is read from its record, so neither is needed. Goals counts a
metric as budgeted only when its plan metric exists, so a plan file may still
give the others a level.

### T5. The metric's folder can decide who sets its target

A metric's `domain:` tag is its place in the catalog's folders, such as
`domain:sales.orders.returns`. With `owners_from: [domain]`, a role on a
folder sets the targets of every metric in it and in the folders below it.

- A role name cannot hold a dot, so a dot becomes two underscores:
  `sales_budget_owner`, `sales__orders_budget_owner` and
  `sales__orders__returns_budget_owner` all set a metric in
  `sales.orders.returns`. `sales__orders_budget_owner` does not set one in
  `sales.discounts`.
- Moving a metric to another folder moves who sets its target, so it is a
  reviewed change in git.
- A folder part that itself holds two underscores in a row, or starts or ends
  with one, could be read as two folders. It names no one, and `mb check`
  refuses it (`budgets.owner_tag_invalid`).
- The action that sets targets names its owners with `owners: true`. Without
  it, an action runs for the roles its file lists and nobody else.
- A folder role sets targets and opens nothing to read. A person needs a role
  that reads the dataset too.

## Unchanged

- A period that starts before the current month is closed (budgets, B5). A day
  earlier in the current month can still be changed. A closed period with no
  target can be filled once with a backfill; see `docs/decisions/budgets.md`.
- The plan mart already spreads a period over its days, and a day is a period
  of one day. Its formula does not change.
- Week targets stay out of the template.

## Not in this version

- Reading by folder. Who reads a metric is decided by its dataset and the
  first part of its domain (`docs/specs/2026-11-29-access-by-domain.md`). Two
  folders of one dataset share its models, and a free query over the dataset
  can work out a metric from them, so hiding one folder's metrics is a change
  of the read boundary and not of a tag.
- Goals read a level from the plan file, not from a target record.
- `plan_<metric>` for a level.
- More than 400 targets in one write, so a split month set by day holds at
  most 12 values.
