# Budgets people enter for a metric

Proposed 30 November 2026, for Martin's review. People enter a budget for one
metric at a time grain on the metric page or with `mb`. It is stored in
Postgres like an annotation, and it becomes the metric's governed plan in
anfra, so plan and variance read the same on a page, in MCP and in a report.

## What exists

Two parts of the stack already do most of this:

- **Records** (`docs/specs/2026-11-24-pages-blocks-actions.md`, migrations
  `0043_records.sql` and `0050_record_publish.sql`) are the generic store for
  annotations. A type is declared in git (`records/<name>.yml`). Every write goes
  through `record_apply`, which is insert-only and versioned, writes its
  `audit_event` row in the same transaction, is decided by Cerbos on
  `record_type`, and is refused while impersonating. With `publish: true`, each
  chain run copies the type into the warehouse as `raw_records.<type>`
  (`stack/runner/src/metrics_book_runner/jobs/load.py`, `write_record_inputs`).
- **Plans** are already data in the template (`templates/ecommerce/GUIDE.md`,
  "A plan is data, not metadata"). The staging contract
  `stg_planning_base__budget` gathers every source's `budget` rows. The marts
  produce `fct_planning_base__targets` (per month) and
  `fct_planning_base__daily_targets` (spread over days). anfra's
  `plan_<metric>` and `plan_variance_of_<metric>` read the daily table. Today the
  rows come from a generated sample source.

So a budget a person enters is a published record that fills the plan contract
the template already reads. Nothing new reaches anfra, and the API runs no
second calculation.

## Decisions

### B1. A budget is a published record type

`records/budget.yml` in the project, labelled like every template file:

```yaml
attach: {metrics: [total_net_sales_excl_vat, number_of_orders, ...], date: period}
fields:
  - {name: value, type: number, required: true}
  - {name: comment, type: text, max: 280}
edit: owner
owners_from: [budget]   # the metric tag that names who sets its budget
publish: true
```

- `metrics` lists the metrics that may have a budget, in git (rule 6). `mb check`
  refuses a listed metric that has no `plan_<metric>` in the semantic layer
  (`budgets.no_plan_metric`), and suggests the plan and variance metrics to add.
- The value is a decimal in the metric's unit, never rounded (rule 8). It is
  stored as a JSON number in the record. The dbt filler casts it to the plan
  contract's decimal on each warehouse (rule 11).
- A budget has no dimension scope in this version (`narrow_by` is refused for
  this type). A budget per channel or country needs dimension columns in the
  plan contract and anfra relationships. That is a later version.

Why a record and not a new table: records already give versions, history,
audit in the write's transaction, Cerbos, the impersonation refusal, backup,
the restore allowlist and publishing to every warehouse. A `budget` table would
repeat all of it.

### B2. Budget owners are assigned through a metric tag, apart from its business owner

Martin, 30 November 2026: the person who sets a metric's budget is often not
the person who owns the metric. The CMO owns revenue; someone in finance sets
its budget. So the two are separate, and budget ownership comes from a tag.

- **Business owner** stays as it is: the person assigned in `metric_owner`,
  shown as Owner on the metric page and filtered with `owner is me`.
- **Budget owner** comes from a tag on the metric in git, `budget:<team>`,
  such as `budget:finance`. A role named `<team>_budget_owner` may set budgets
  for every metric tagged `budget:<team>`. So `finance_budget_owner` sets the
  revenue budget the CMO is measured against, and a project that wants
  marketing to set its own spend budget tags that metric `budget:marketing`.
  - A person may hold several such roles. `admin` may set every budget.
  - `owners_from` names the tag key; the template uses `budget`. A project
    could use another key, such as `domain`, to make each domain's team set
    its own budgets.
- This is one Cerbos derived role, `budget_owner`, written like `domain_reader`
  in `docs/decisions/access.md`. A new team needs no policy edit: it is a tag in
  git and a role assignment managed through People or `mb access`, which is
  database state, under the access design's `access:write` grant and audit. An
  agent assigns one only when a person tells it to.
- For a write to a `budget` record, the API sends Cerbos the attached metric's
  tags as resource attributes, read from the catalog. The decision and its
  inputs go into the write's `audit_event` row. A metric whose tag changes in
  git changes budget owners at the next deploy.
- Anyone who may read the metric may read its budget, since `plan_<metric>`
  sits in the metric's dataset. The metric page names the business owner. Its
  Budget tab names the owning team from the `budget:<team>` tag, sentence-cased,
  and never a person. When the reader may not set the budget, every cell is
  locked with "Only Finance's budget owners and admins can set this budget.",
  or "Only admins can set this budget." on a metric without a `budget:` tag
  (1 December 2026).
- `mb check` refuses a listed metric without a `budget:` tag
  (`budgets.no_owner_tag`), suggesting the teams other metrics use, and a
  `budget:` tag on a metric the record type does not list. `mb budgets owners
  <metric>` lists who may set it, and through which role.
- A budget owner can turn on "Budgets you set with a month missing" in the
  home's Needs attention. It is off by default: housekeeping shows only when a
  person asks for it.

### B3. A new attach option: `date: period`, with a grain

A record today pins to a `point` or a `range`. Budgets add `period`: the record
names a grain (`day`, `week`, `month`, `quarter`, `year`) and a start, and
`attach_from` and `attach_to` hold that period's first and last day.

- Postgres refuses a period that does not start on its grain's boundary (a
  month on the 1st, an ISO week on a Monday, a quarter on 1 Jan, 1 Apr, 1 Jul or
  1 Oct) and refuses an end that is not that period's last day. This happens in
  the same target check `record_apply` runs (rule 3).
- One budget per metric and period: a second live record for the same metric
  and period is refused with `records.period_taken`, and the suggestion is to
  edit that record. Overlaps across grains (a quarter and a month inside it)
  are refused too (`records.period_overlaps`), since they would count twice.
  The check runs in `record_apply` against the type's live versions.
- The record type may limit the grains (`grains: [month, quarter, year]`). The
  template allows `month`, `quarter` and `year`.

### B4. Budgets fill the plan contract the template already has

- A filler `stg_planning_base__records_budget.sql` reads `raw_records.budget`
  and emits contract rows: `metric_name`, `series = 'budget'`, period start and
  end, and `target_value`.
- `fct_planning_base__daily_targets` spreads any period, not only a month,
  evenly over its days. Each day is cut to 4 decimals, and the last day takes the
  remainder, as today. So a quarter's budget reads correctly against a week or
  a month in anfra.
- Where a sample or git source and a record cover the same metric and day, the
  record wins. The contract test refuses two rows for one key after that rule.
- Budgets suit additive metrics only (amounts and counts). The plan is summed
  over days, so a rate such as return rate cannot be spread that way. `mb check`
  refuses a rate or average metric in `metrics` (`budgets.not_additive`). A
  target level for a rate is a different feature.

### B5. Closed periods are locked

Rule 15 says a closed period's number changes only when a pull request says
so. `plan_<metric>` for a closed month is such a number.

- `record_apply` refuses to create, edit or hide a budget record whose period
  starts before the current closed boundary (`records.period_closed`). That
  boundary is the same complete month
  `docs/decisions/rollback_prune_expected_changes.md` uses. The refusal carries
  the boundary as the measured value.
- A period with one closed day is closed, because B4 spreads a period over
  every one of its days: a change to the year would change the plan of its
  closed months, which rule 15 forbids. So a year or quarter budget goes
  through git once its first month closes, as below.
- A budget for a past year, such as last year's plan loaded when a project
  starts, or a restatement, goes in through git. `mb budgets import <file.csv>`
  writes `transform/seeds/budgets.csv`, which a seed filler feeds into the same
  contract. This is the first dbt seed a project carries, so `mb check` learns
  seeds too. Its pull request names the changes in `expected_changes`.
- An open period can be edited until it closes. Each edit is a new version,
  with history on the metric page.

### B6. Where people enter it

- **The metric page** gets a Budget tab next to Values and Definition. Pick a
  grain and a year to see a grid of periods with budget, actual and variance.
  Edit a cell, or paste a row from a spreadsheet. The trend chart draws the plan
  as a dotted line with the variance in its tooltip.
- Entries show at once in the grid, read live from the records endpoint. The
  chart's plan line comes from anfra, which has it about two minutes after the save
  on `duckdb` and after the next chain elsewhere (`docs/decisions/budgets.md`,
  A saved target is served in minutes).
- **`mb budgets`**:
  - `set <metric> --grain month --from 2027-01 --values 120000,118000,...` and
    `set --file budget.csv` write through the existing action route.
  - `list <metric> --json` reads.
  - `--dry-run` shows the change.
  - A refusal carries the code, field, measured value and suggestion.
  - A write needs the person's own sign-in and budget ownership of the metric
    (B2), like any action.
- **MCP** reads plans through the existing metric tools, `plan_<metric>` and
  its variance. No MCP tool writes a budget, as no MCP tool writes a record
  today.

## What this costs

- `record_apply` and the stored type format gain `date: period`, the grain
  checks, the one-per-period rule and the closed-period lock (migration, the
  record type parser in the CLI, `mb check`, and security tests on the
  function).
- The daily spreading becomes period-generic, with its contract test and both
  warehouses.
- A filler for records, a seed filler, and `mb budgets` with import.
- The Budget tab and the plan line on the trend chart.

## Waves

| Task | Owns |
|---|---|
| A. Period records and owners | `apps/api/drizzle/` (record_apply, period checks, lock), the metric tags as Cerbos attributes on record writes, the `budget_owner` derived role, `apps/cli` record type format and checks, security tests |
| B. Plan contract | `templates/ecommerce/transform/.../planning_base/`, the records and seed fillers, the daily spreading, contract tests on `duckdb` and `postgres` |
| C. `mb budgets` | `apps/cli/src/metrics_book/commands/budgets.py`, import, help, the project `AGENTS.md` block |
| D. The screen | `apps/web/src/catalog/metric/` Budget tab, the plan line on the trend chart |

A and B can run in parallel. C and D need A. A gets a security review because
it changes a security-definer function on the audit path and adds an
authorization rule.

## Open for Martin

- **Week budgets.** Weeks do not nest inside months. Allowing `week` means a
  metric budgeted by week cannot also take a month budget. The template leaves
  week out.

## Later

- **Budget owners named on the metric page.** Naming the people who hold a
  metric's `<team>_budget_owner` role needs a read of role assignments, which
  gets its own security review. This version names the team only.
