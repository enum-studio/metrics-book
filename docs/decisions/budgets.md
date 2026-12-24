# Budgets: period records and budget owners

The spec is `docs/specs/2026-11-30-metric-budgets.md`. Martin asked on 30
November 2026 that one session own the permissions for budgets. These are
the calls wave A made where the spec leaves a choice. Each says when it stops
being right. The security boundary is in `docs/security/threat_model.md`,
"Period records and budget owners".

## A period record stores its grain

**`record.attach_grain` holds the grain; `attach_from` and `attach_to` hold
the period's first and last day.** A grain could be derived from the two
dates, but a stored grain lets Postgres check the dates against it, and lets
the plan filler and the screen read the period without working it out again.
The type limits the grains with `attach.grains`; left out, every grain is
allowed. A period type has no `narrow_by`.

Stops being right when a record must cover several independent periods.

## A split uses one level per metric and period

**A period type may declare top-level `split_by`, mapping attached metrics
to their offered `semantic/metric_values.yml` breakdown keys.** `narrow_by`
stays refused on period types. The deploy stores the map in the type's
`attach.split_by`; record targets carry `narrow: {country: DK}` or `{}` for
a total. `mb check` checks each requested key against the dataset's offered
breakdowns and the metric's own `breakdowns` override in the project files.
Postgres checks keys against the deployed `split_by` map. It does not query
dimension members. All five requested template pairs pass.

Postgres checks every live overlapping record under the type/metric advisory
lock. A total beside a split is `records.split_and_total`; different split
keys are `records.split_conflict`. Equal keys and values keep
`records.period_taken` or `records.period_overlaps`. Different values of the
same key are allowed only at the same grain and start. Values have no leading
or trailing whitespace or control characters and must already be NFC.
The declared format characters, fillers, variation selectors, interlinear
annotation controls and Unicode tags are refused anywhere in a value.
Postgres compares aliases with
`casefold(normalize(value, 'NFKC') COLLATE pg_catalog.pg_unicode_fast)`.
The pinned Postgres 18 builtin provider makes this independent of the
cluster's libc locale. A different spelling with the same folded value is
`records.split_value_case`, naming the record that holds the existing
spelling by id; it never quotes the spelling, which a policy tag may mask
for the writer. The check
covers every live record of the type, metric and dimension, across all
periods, so January and February keep the same member key. The spelling can
change after every record with its folded value has been hidden. These checks refuse these character
sets and Unicode aliases; they do not prove dimension membership or equate
all visually similar characters. B2 sums the accepted entered values. Hidden records
free their level. Targets, including period and narrow, are immutable;
edits only add field versions. Changing level means hiding and recreating
open records. The closed-period lock and READ COMMITTED guard stay in force.

The metric's budget owner sets every split value, exactly as a total.
No ownership per value is introduced. Period publishing adds `_attach_metric`,
`_period_start`, `_period_end`, `_grain`, `_split_dimension`, `_split_value`
to `raw_records.<type>` on both warehouses. The last two are null for a total.
Other types keep their columns. Removing a metric or key from `split_by`
stops new splits but keeps existing live split rows and their metadata
published. A deploy that changes a type's date kind while live records exist
is refused as `records.declaration_narrowed`, field `attach.date`. Hide those
records first, or keep the date kind. The type lock serializes this check
with creates. Record resources use dlt's destination-preferred writer so an
empty type, including a populated type replaced by no rows, keeps every
declared column on both warehouses. Record read answers include `attach_grain`.
No function signature, restore inventory entry or database grant changes.
`record_apply` remains security definer; its target trigger remains security
invoker with a pinned search path and qualified calls. Denied creates audit
the attempted metric, period, grain and narrow; denied edits and hides audit
the stored target. The down migration refuses live splits, restores the
0101 functions and recreates the old publish view and its grants.

Stops being right when a budget needs multiple dimensions at once or owners
per value. Either changes the budget level and authorization contract.

## A period closes at the first day of the current UTC month

**A period that starts before the first day of the current month, in UTC, is
closed.** That is the complete month the baseline's closed periods use
(`docs/decisions/rollback_prune_expected_changes.md`). A period with one
closed day is closed, because the plan spreads a period over every one of its
days: changing the 2026 budget in November would change January to October's
plan with no pull request (rule 15). So a year or quarter budget goes through
git, the seed import, once its first month closes. Postgres reads its own
clock, so no caller moves the boundary. Edits and hides of a closed record
are refused too, since both change the plan. A period write under REPEATABLE
READ is refused, so a stale snapshot cannot miss a concurrent period.

Stops being right when a project needs its own time zone or a later close,
such as month-end books that close on the fifth working day.

### Backfill fills closed periods that have no target (Martin, 17 December 2026)

Targets are the only plan concept, so a project that starts using them
mid-year must be able to fill its past months, or the past shows actual
against nothing. **A closed period with no live target may be set once, as a
backfill. A closed period that has a target never changes.** The closed
number stays immutable (rule 15): filling a gap moves no number that was ever
shown against a target, and the plan mart gains rows for those periods only.

- **Explicit.** `backfill: true` on the action request, `mb budgets set
  --backfill` on the CLI. Without it the refusal is `records.period_closed`,
  and its suggestion names the flag. With it, an item for a closed period that
  already has a target refuses the batch as `records.period_closed_has_target`,
  and an item for an open period is written as always.
- **No target at all.** Any live record of the metric in the closed period
  holds it: a total, a split value, even the same split dimension on another
  value. Adding a value beside a closed split target would move the plan
  mart's total for that period, so it is refused as
  `records.period_closed_has_target`. A quarter or year that started before the
  current month counts as closed, and is refused when any month in it holds a
  target: Q4 is refused when December has one. The records one batch writes do
  not hold the period against each other, so a whole set of split values fills
  an empty period in one call.
- **One plan source per period.** The gap check sees only `record` rows. A
  project that also supplies plan numbers for closed months another way (a
  file in git, a pipeline) would have that shown plan replaced by the record,
  so it backfills only where no other source covers the period. `--dry-run`
  does not warn about this yet.
- **Postgres decides (rule 3).** `record_apply_unchecked` is the only code that
  turns the transaction-local setting `metrics_book.record_backfill` on, for
  one record's two inserts, and only for a person on an owner-edited period
  type. `record_target_check` and `record_version_check` read that setting and
  skip the closed check for the first version of a new record; every later
  version, and any overlap with a live record, still refuses.
- **Who.** Cerbos decides the `backfill` action of the record type. The shipped
  policy gives it to `budget_owner_write` and `admin_write`, so those who set a
  metric's targets can set its past; a project that wants admin alone removes
  it from `budget_owner_write`. A policy copy from before this change lists no
  `backfill` action and so lets nobody backfill. A service account never
  writes a budget, as before.
- **Audit.** Every item's audit row, allowed or denied, carries
  `backfill: true` and the decision inputs the allow rested on.
- **Not covered.** `--replace` over closed targets, editing or hiding one, and
  a backfill of a record type that is not `edit: owner`.

Stops being right when a project needs to correct a wrong closed target: that
is a separate, reviewed path with its own `expected_changes`.

## Owners come from a metric tag through one derived role

**A type with `edit: owner` names `owners_from`, tag keys. A tag
`<key>:<team>` on the record's metric lets `<team>_budget_owner` write it,
through the derived role `budget_owner` in `access/policies/record_owners.yaml`.
admin writes every such record. The roles of an action that writes the type
do not.** The api reads the metric's tags from the catalog it serves and
sends them to Cerbos, so a new team is a tag in git and a role assignment
through Access or `mb access`, never a policy edit, where the action that
writes the type says `owners: true` (below), as the template's does. Budgets are for people:
the derived role needs `principal_kind` `person`, and admin still writes every
budget. The two rules that allow an owner write output the roles the allow
rested on; the api records those, and refuses, audited, an allow that names
none, such as one from an older project's `writers` rule. The tags, the
matched roles and the metric go into the write's audit row, and Postgres
refuses an allowed owner write without them, with no matched role, or for
another metric. A metric names one team: `mb check` refuses two `budget:`
tags on it.

Stops being right when a second `edit: owner` type appears: its owners would
share `<team>_budget_owner`. Then the role names the type, such as
`<team>_<type>_owner`.

## A month is set whole or by day, and its days are complete

**For an `edit: owner` type, a calendar month holds no day record or one for
every day, per metric and split value.** A deferred constraint trigger checks
it when the transaction commits (`records.days_incomplete`), so every route
meets it and one batch may create the days in any order. Switching grain is one
transaction: `set_budget` with `replace: true` hides the records at another
grain that the batch covers whole and creates the new ones. A record it would
cover only in part is `records.replace_uncovered`, since the rest of its period
would lose its target. Without `replace` the overlap is refused as before. A
replaced record keeps its versions and its audit row, and a closed record
cannot be replaced.

Day records written before this rule stay. A month of them that has a gap can
be completed, and it can be replaced whole, but one of its days cannot be
changed or hidden alone.

Stops being right when a campaign needs a target across part of a month beside
the month's own target. That is a second kind of target with its own name, not
a second grain of this one.

## A metric that does not sum takes a level

**The metric's `rollup:` tag decides how its target reads.** `rollup:sum` is
an amount: its parts add up. Every other rollup, and a missing one, is a level:
it holds in every part, is never shared over days and never added up. A
percentage is stored as a fraction and typed on the Targets tab as the percent
it reads as, so nobody types 62 for 0.62 by mistake. The
owners answer says which as `kind`, so the screen and an agent read it the same
way.

## A folder role sets the targets below it

**With `owners_from: [domain]`, the metric's nested `domain:` tag names its
owners: the role of its folder and of each folder above it.** A dot becomes two
underscores in the role, because a role name takes only lowercase letters,
digits and underscores. A team whose spelling could be read as another folder
matches no role, so only admin writes it. One underscore stays a plain name:
`sales_orders_budget_owner` is the flat team `sales_orders`, never
`sales.orders`. The role decides writes alone. Reading keeps the rule in
`docs/decisions/access.md`, where a nested domain grants nothing.

`mb check` asks for the current policies only when a tag is nested, since the
older ones decide a flat team the same way.

An action runs only for the roles its file names, and an owner's role is in no
file. So an action that says `owners: true` names them: the build writes the
owner roles of the type's metrics into its roles. A tag and a role assignment
are then all a new owner needs. An action without the key keeps its list, so
`roles: [admin]` closes the targets to their owners, and an approval beside
`set_budget` stays with the people it names. `mb check` warns
(`budgets.owner_cannot_run`) when `set_budget` leaves out an owner's role and
does not say `owners`, and `owners: false` says it is meant. An owner whom the action leaves
out is told so on the tab. Running the action decides
nothing about a metric: the record write does. A flat team whose name holds
two underscores, such as `ops__emea`, gets no role from the build, since the
name could be a folder. Under older policies that team still owns its targets,
so the action's file lists its role itself.

Stops being right when reading follows folders too. Then one role on a folder
should be able to name both.

## A target follows its metric's value

**A person sees and sets a metric's targets only where they may see the
metric's own value.** A target says about as much as the value it is set for,
so a policy tag that withholds the value withholds the target with the same
code. Being the target's owner does not open it: setting a number blind is
refused too, and the answer of a write would show the value it replaces.

`metricReading` in `apps/api/src/services/query-masking.ts` is the one
decision. It is the proof a query of the metric passes, on the SQL anfra
compiles for it, which never runs. The metric's published tags are not enough:
they leave out a tagged key the metric only joins on, and a definition newer
than the last catalog sync. So the target of a count of a masked key is shown
and the target of a sum is not, as their values are. A published tag that
denies every aggregate refuses without the proof. It fails closed when the
catalog, Cerbos or anfra cannot answer. A project without policy tags pays
nothing.

Records ask through `target-access.ts`. A query that names `plan_<metric>` or
`plan_variance_of_<metric>` asks too, before anfra compiles it, since no column
of the plan carries the metric's tag. The names come from the metrics targets
are set for, so a plan metric the catalog does not list yet is covered. A
record named by its id alone answers like a missing one, so the refusal
confirms no id. `can_set` is only a preview: when the value cannot be decided
it offers nothing, and the write decides again.

The published targets of every metric share one value column. The tag on that
column alone decides who reads it any other way: in a query written against the
plan mart, which any reader of the dataset can write, in a metric that reads
the column or a plan metric under another name, in a sync, and in the mart's
preview. A project that tags a metric it sets targets for gives those targets a
column of their own in the plan and tags it.

`mb check` warns where it can trace both the metric and its plan column
(`policy_tags.target_untagged`). It reads the files alone: the tags of the
columns a metric's definition reaches and the metric's own, against the column
`plan_<metric>` takes its value from. It stays silent where the tag leaves the
value open, as `aggregates: allowed` does for a total and `count_only` for a
count. It may warn about a total divided by such a count, whose value and
targets the API shows. The API may withhold a metric it says nothing about: one that only joins
on a tagged key, reads a column no dbt YAML declares or a `type: 'query'` model,
or calls a function the catalog does not know, which gives it every tag of its
models. It is a warning because the split is the project's own model to change,
and an upgrade should not fail a project for it.

The new column's tag must hide a sum of numbers. One with `aggregates: allowed`,
or a mask that fits no number, leaves the targets readable there or cannot sit on
the column, so such a metric needs a second tag for its targets.

The new column is split off in a thin plan mart over an `int_` model that holds
the old SQL. The template's plan spreads a period with a date spine `mb check`
cannot trace, and a tagged column made inside that SQL is refused. The shared
column is then null on the metric's rows, so the tests on targets move to the
`int_` model too: `not_null`, the unit tests, and the tests that compare a
period's sum with its record. Left on the mart, the first fails the build and the
last compare with null and prove nothing. The marts and
models the plan reads keep every target in one column: keep them out of datasets
and syncs, and that column out of their previews.

Two more limits. A metric added by a publish is known only from the next catalog
sync, so until then its `plan_` metrics follow their own columns. And a plan
metric published in another dataset than its metric is open to that dataset's
readers, unless a policy tag withholds the metric: keep the pair together.

Stops being right when a target may be shown to people who may not see the
value, such as a public goal on a private number. That is then a setting of the
record type.

## A saved target is served in minutes

**A save of a `publish: true` record starts one small run, `records_refresh`,
that serves that type.** Anyone who sets a target expects to see it in the plan
right away, and a chain run can be a day away. Martin first set the bound at
under a minute, then asked for a few seconds. Measured on the example on a
shared test server, it takes about two minutes, nearly all of it dbt: 27 s to
select the models, 57 s to build them, 32 s for policy tag lineage, of which
28 s is `dbt docs generate`. Reusing the served lineage and dbt's partial parse
are the next steps.

A trigger on `record_version`, in the writer's transaction, raises the type's
version in `record_publish_change` and sends a notify. A batch of 400 targets
is one transaction, so the worker sees it only once it commits, as one change,
and Postgres sends the notify once. The idle worker listens: it wakes at the
commit, waits one second for more writes, and asks for a run of the type that
waited longest. The worker takes that request before any other but a rollback.

It asks only when the type has a version no publish served yet, and only while
no other `records_refresh` and no chain waits or works, at most once every five
seconds. It asks nothing unless the served generation is a publish by the
worker's own code: not before the first publish, not over a rollback a person
chose, and not between a deploy and the chain that builds the new code, which
would mix two versions of the models in one generation. A rollback whose worker
died after the switch and before its record counts too: its `publish_intent` is
later than the last recorded switch, so the worker asks nothing, and a run that
was already asked for also refuses when the warehouse serves another run than
the last recorded one. The next chain that loads then serves the save.

**After a run that was never served, a save waits for the next good chain.** A
target's run builds on what the last run left. The worker asks for none, and a
run already asked for refuses, once a run since the last good chain began to load
or build and was never served: it failed, it stopped, or it was a load on its
own. A good chain built the whole project, passed its tests and was served. A
chain that built a selection and was served holds nothing back itself, but does
not end the wait after another run, since it says nothing of the rest. The save
is kept, and the good chain serves it. A target's own run that failed after its
load holds back only the other record types: the next run of its type builds the
same models again, so a person who corrects a target does not wait, unless a
chain has failed since. One that failed or stopped while it loaded holds back
its own type too, since its next run would refuse the half-loaded rows. The
Targets tab says that a save waits
(`waits_for_run` on the metric's budget), from the same question asked by the
api. We chose waiting over rebuilding everything upstream for a save, which
would be a chain of its own outside the chain's limits.

**A target's run takes the place of the run it was built on.** It is the last
chain with new targets, so the warehouse keeps it instead of that chain, not
beside it. The three kept runs stay three chains however many targets are saved,
and a rollback goes to the chain before, with the targets saved while that one
was served. A target saved since is in the plan again after the next chain.
While only one chain was ever served, there is nothing to roll back to.

Every records load, a chain's or a refresh's, keeps the versions it read before
the rows, and once its publish passes they are served. So a save the chain
served asks for no run, a save during a run asks for exactly one after it, and
a save whose run stopped before its publish is kept. A refresh that was skipped,
or that a restart told to stop outside its load and its publish, is asked for
again too. Stopped in its load or its publish, it waits for the next good chain,
and after a deploy for the new code's chain, as above. Asked for again as well
is one that refused because an earlier run was never served, after the next good
chain. Any other that failed is not, until the next save, so a build that cannot
pass does not run every five seconds. Nor is one that was killed, since its
build may be what the container ran out of memory on: asked for again, it would
take the worker down each time. The next chain that loads serves the save too.

The run loads only that type's `raw_records` table, builds what reads it
(`source:records.<type>+`, which takes in every synced mart too) without loading
a pipeline, and publishes switch first: the new generation is served at once
from views over its sealed Parquet, the right numbers, and its tables follow
while the save is already served (`serve_storage.md`). It asks, as a chain's
`skip_load` does, that the last load ended; a refresh whose records load passed
counts as one that ended, whatever its build did after. It is not a `chain`:
`manual_runs_per_day` does not count it, and it checks no alert rule; the next
chain does. A sync follows its publish as it follows any, within the sync's own
minimum interval: a sync may send only the newest publish, so holding syncs
back would hold back the chain's own. It reports to monitoring like any job,
without a heartbeat, since nothing schedules it.

After a save, the Targets tab asks the api's cache version every second for up
to a minute, so it shows the new plan once the publish lands, not at its next
minute's check.

Only a warehouse that keeps the marts a build skips (`duckdb`) builds part of a
project. On the others (`postgres`, BigQuery, Snowflake) each save would be a
whole build outside the chain's daily limits, so the worker asks for none there
and the next chain serves the save, as before.

The worker inserts the request with `jobs_rw`, which may only read
`record_publish_change` and set `requested_version` and `served_version` up to
`version`; the trigger owns every other column. The api inserts nothing new and
gets no grant.

Backups leave `record_publish_change`'s rows out, and the sandbox restore skips
them in an archive from 0.5.31. App backups leave the marts out too, so restored
counts would say that a warehouse from another time serves a save. Empty, the
next save of a type starts its count again, and the next chain serves every save
from before the restore. The saves themselves are in `record_version`, which is
backed up. A full recovery from an archive made by 0.5.31 brings its counts
back; at worst a save then waits for the next chain, which builds from the
restored records.

We chose this over letting anfra read the app database live, which would give
it a Postgres login and functions, and over writing rows into the served
generation from the jobs lane, which would serve marts no build made and skip
their dbt tests and policy tag lineage.

Stops being right when saving must show in the plan in under a second, when a
project on another warehouse needs targets before its next chain, or when
saves come so often that the five-second gap keeps the lane building all day.

## The template budgets five metrics

**`records/budget.yml` lists the five metrics that have `plan_<metric>`:
net sales, orders and expected contribution profit, set by `budget:finance`,
and marketing spend and new customers, set by `budget:marketing`.** Each is
`rollup:sum`. `mb check` refuses a listed metric without a `budget:` tag, a
`budget:` tag on an unlisted one, one without a plan metric, and one that is
not `rollup:sum`.

Stops being right when the template adds a plan metric; the type lists it in
the same change.


## Split plans use shared dimensions and the same row scope

**Country and channel are conformed dimensions.** Orders and daily targets
relate one way to countries and channels; spend relates one way to channels.
Their members include actuals and winning daily plans. A country split sums
to its total. A total, or a channel split read by country, appears in anfra's
null member, which the reader labels "No budget at this level".

A row permission belongs on the shared dimension, for example
`dim_ecommerce_high_level__countries.shipping_country_code`, with the user's
`markets` attribute. A rule on `fct_orders_base__orders.shipping_country_code`
only scopes orders. `mb check` refuses a rule on a fact foreign key when
several facts use its shared dimension, including aliases of that column.
The same physical row permission must be declared in every dataset exposing
any protected fact, including daily targets. A project adds the countries
model and relationship to its other plan datasets before declaring that
scope there. The shared-source consistency check refuses a missing rule.

The API injects the shared-dimension restriction and verifies the compiled
SQL before execution. The verifier is unchanged by budgets: it proves a plan
only when every table in it reaches the restricted dimension through declared
relationships. The calendar does not reach the country dimension, so a
DK-limited reader gets only undated answers. Undated actuals by country, and
undated `plan_<metric>` in total or by country, are proved and show DK alone.
Every Values dataset buckets by `dim_ecommerce_high_level__dates.calendar_date`,
so that reader's actuals and plans dated through the calendar are refused with
403 before any row is read. A plan dated by the plan's own `target_date` (a
grouping or a filter) stays country-scoped and is accepted: every row it
reads is DK. A plan by channel and a plan beside an actual are refused too.
Values shows that reader "This is not available to you", and Goals, which
paces dated actuals against dated plans, has nothing it can show them. No
other country's plan, total-only plan or channel-only plan can reach that
reader by any route. Plan metrics read daily targets without the calendar;
the dbt test `assert_ecommerce_high_level__target_dates_exist` proves every
target day is a calendar day, so an undated plan still equals the sum of its
dated buckets. Golden queries prove the warehouse result without a
restriction, not authorization. `apps/api/src/semantic/row-plan_security_test.ts`
proves the undated DK plan on Postgres, and it and
`apps/api/src/semantic/row-plan-shared_security_test.ts` pin the shapes that
stay refused.

Stops being right when restricted readers need dated values or Goals. Proving
a calendar or channel dimension next to a scoped fact, or actual and plan
aggregates joined in one plan, is a verifier change with its own security
review.

Stops being right when budgets are allocated across several dimensions.
That needs an explicit allocation contract, never an implicit distribution.

## Values freshness follows actual history

**`freshness_date` in `semantic/metric_values.yml` supplies metadata bounds.**
When absent, the date used for chart buckets remains the default. Every
template dataset with orders uses the order fact date, so each offered
breakdown has a fact path. Site uses the session date. Inventory, with no
breakdowns, keeps the calendar's nullable `actual_calendar_date`. Future plan dates are available
for Goals without making stale actual loads appear current or extending their
history backwards.

The sample order history runs from 26 October 2023 through 24 October 2026.
The plan starts later, so only the last boundary extends an existing month.
At the 1 November 2026 closed boundary, October 2026 changes as follows:

All rows below name the closed period `2026-10-01` through `2026-10-31`.
The old calendar stopped at the last actual order, 24 October, and omitted
seven daily plan shares. The new calendar includes the complete budget period.
These are the plan entries for the pull request's `expected_changes`:

| Metric | Old | New |
| --- | ---: | ---: |
| ecommerce_customers.plan_number_of_new_customers | 69.6768 | 90.0000 |
| ecommerce_sales.plan_number_of_orders | 214.4496 | 277.0000 |
| ecommerce_profit.plan_total_expected_contribution_profit_excl_vat | 10845.9384 | 14009.3400 |
| ecommerce_marketing.plan_total_marketing_spend_excl_vat | 5408.0808 | 6985.4400 |
| ecommerce_sales.plan_total_net_sales_excl_vat | 29739.4992 | 38413.5200 |

The same October period's variance metrics change because their plan
denominators and differences change. Fractions below are exact ratios, not
rounded percentages. Actuals remain respectively 33, 160, 8775.1627,
4703.4800 and 26596.3583. Each variance is `(actual - plan) / abs(plan)`;
all five plans are positive here.

| Metric | Old | New |
| --- | ---: | ---: |
| ecommerce_customers.plan_variance_of_number_of_new_customers | -7641/14516 | -19/30 |
| ecommerce_sales.plan_variance_of_number_of_orders | -34031/134031 | -117/277 |
| ecommerce_profit.plan_variance_of_total_expected_contribution_profit_excl_vat | -20707757/108459384 | -52341773/140093400 |
| ecommerce_marketing.plan_variance_of_total_marketing_spend_excl_vat | -880751/6760101 | -57049/174636 |
| ecommerce_sales.plan_variance_of_total_net_sales_excl_vat | -31431409/297394992 | -118171617/384135200 |

The all-history net sales plan changes from 697664.4092 to 814818.1400.
That total includes the newly queryable November and December plans, which
are not closed periods at the 1 November boundary. It is not the only
closed-period change. No earlier plan month's total changes in this sample.

One more closed-period entry for `expected_changes`, on DuckDB only: the
daily plan values of June 2026 (`2026-06-01` through `2026-06-30`) for
`ecommerce_marketing.plan_total_marketing_spend_excl_vat` and its variance
`plan_variance_of_total_marketing_spend_excl_vat`, in any day or week bucket
or custom range inside June. The old model divided a decimal month value by
the days in DuckDB, which returns a float, then cut it to 4 decimals. The new
`planning_daily_share` macro divides exact integer ten-thousandths, so the
share is 202.6330 where the old float gave 202.6329. Days 1 to 29 each rise by
0.0001 (202.6329 to 202.6330) and day 30, which takes the remainder, falls by
0.0029 (202.6359 to 202.6330). The June total stays 6078.9900 and every month
total stays as it was. Postgres already divided exactly and does not change.
Of the 24 months by 5 metrics in the sample (January 2025 to December 2026),
two (month, metric) pairs have days that change; October 2026 is named above
for its seven added days alone.

The second pair, found later by the anfra upgrade e2e answers, has the same
cause: the daily plan values of September 2026 (`2026-09-01` through
`2026-09-30`) for `ecommerce_sales.plan_total_net_sales_excl_vat` and its
variance `plan_variance_of_total_net_sales_excl_vat`, on DuckDB only. The
share is 1055.2540 where the old float gave 1055.2539. Days 1 to 29 each rise
by 0.0001 and day 30 falls by 0.0029 (1055.2569 to 1055.2540). The September
total stays 31657.6200. The measurement below missed it: the dev build loads
`testkit.budgets`' split records, which include a September 2026 net sales
budget, so split records replaced that source total and the query, which
keeps only rows without records, compared none of September's net sales days.
The e2e sample loads no records, so the source total takes the new share.
Applying both formulas to every plan month of the e2e answers reproduces
every day before and after, and only these two pairs change.

The measurement: `dev_build.sh --warehouse duckdb --budget-records --keep DIR
"+fct_planning_base__daily_targets"` builds the new model. The old values are
the old model's formula applied to the same `fct_planning_base__targets` rows
(the base before the wave could not be built as a checkout here), without
split records, which are new in this wave:

```sql
with t as (
  select metric_name, period_start_date as ms, period_end_date as pe, target_value as v
  from 'fct_planning_base__targets.parquet'
  where dimension_name is null and record_id is null),
old_days as (
  select t.metric_name, d.d as target_date, t.v, t.pe,
    date_diff('day', t.ms, t.pe) + 1 as n,
    cast(trunc(t.v / (date_diff('day', t.ms, t.pe) + 1), 4) as decimal(18, 4)) as day_share
  from t, lateral (select unnest(generate_series(t.ms, t.pe, interval 1 day))::date as d) as d),
old_values as (
  select metric_name, target_date,
    cast(case when target_date = pe then v - day_share * (n - 1) else day_share end
      as decimal(18, 4)) as val
  from old_days),
new_values as (
  select metric_name, target_date, target_value as val
  from 'fct_planning_base__daily_targets.parquet'
  where dimension_name is null and record_id is null)
select o.metric_name, date_trunc('month', o.target_date)::date as plan_month,
  count(*) filter (where o.val <> n.val) as changed_days, count(*) as n_days,
  min(n.val - o.val) as min_delta, max(n.val - o.val) as max_delta,
  sum(o.val) as old_total, sum(n.val) as new_total
from old_values as o inner join new_values as n using (metric_name, target_date)
group by 1, 2
having count(*) filter (where o.val <> n.val) > 0
order by 2, 1
```

It returned one row: `total_marketing_spend_excl_vat`, 2026-06-01, 30 changed
days of 30, delta from -0.0029 to 0.0001, old and new total 6078.9900.
These amounts were compared directly on the DuckDB dev-build Parquet using
the old order-history bounds against the full calendar. Actual-history models
retain their order-history filter; a maintainer also proves semantic outputs.

## Actuals stop at the last order day

**An actual answers no period that lies wholly after the last order day, and
neither does a variance; plans keep their future days.** Issue 44 found two
leaks once the calendar ran over future plan days:

- `ecommerce_customers.number_of_active_customers` joins its customer months
  to the calendar by month, so every day of the last order month repeated that
  month's count, also after the last order. It now keeps calendar days with
  `is_within_order_history`.
- The five `plan_variance_of_*` metrics answered -1 on every future plan day
  and month, an actual of nothing against a plan. In each, the plan reads null
  unless the same plan has a day within order history:
  `case(when: (plan | where(dim_ecommerce_high_level__dates.is_within_order_history == true)) is not null, then: plan)`.

A period that holds the last order day still compares its actuals so far with
its whole plan, as the October 2026 entries above record. A past day without
orders still reads -1, as the anfra 0.18.0 approval in
`docs/decisions/anfra.md` records. Three other guards were tried on anfra
0.24.0 and refused: the whole variance inside the `case` drops the gift card
rows of the profit variance by product category; a count of the calendar's
actual days cannot be sliced by channel or country, so `mb check`'s metric
values check refuses it; and a count of all planned days adds every plan
metric's name as a row to a grouped profit query.

On the e2e sample (last order day 2026-10-24) this removes 7 daily active
customer rows (2026-10-25 to 2026-10-31) and, for each variance, 68 daily rows
(2026-10-25 to 2026-12-31), the November and December 2026 months, and the
same future days when read by the plan's own `target_date`. No total, golden,
closed day, closed month, country or channel breakdown, or grouped August
answer changes, on anfra 0.24.0 or 0.14.2. Two goldens pin the rule.
`stack/e2e/anfra_answers.json` is renewed for exactly these removals and the
two goldens; its grouped digest does not change, and the 0.14.2 to 0.24.0
comparison keeps only the approved -1 days.

Stops being right when a dataset's actual ends on another day than the orders,
such as ad spend that loads on its own schedule: that variance then needs its
own fact's last day.
