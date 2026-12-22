# Compile each governed query once

Status: design note for #4, 2 December 2026. Built as proposed below, after
the probe ran on the test VM on 2 December: both premises hold on the path that
governed queries take, with the key holding the day. The code is
`apps/api/src/services/compiled-sql.ts` and its use in `query.ts`. The bounds
are a first guess until the hit rate over a demo session is counted. The api
also keeps answers, so a repeated query skips anfra: "Kept answers" below.

## The cost

Every governed query on a dataset with row rules or policy tags is compiled
by anfra twice. On the public demo (warm), that is about
135 ms of a 370 ms query, and about 0.7 s on a page of 11 charts.

1. `query.ts` calls `/core.query.compile` and proves the SQL with `verifyAll`
   (the row-plan verifier and the masking proof) before anything runs.
2. It then calls `/core.query`, which compiles the same AQL again inside
   anfra, streams a `compiled` event with that SQL, and runs it. The API proves
   the streamed SQL again in `verifyPlan` before it keeps any batch.

## What must hold

- **Rule 4.** Raw SQL never reaches anfra, so the API cannot send the SQL it
  proved back to be run. Since 14 December 2026 it can, when anfra compiled
  that SQL for the same request: `docs/specs/2026-12-13-run-compiled-sql.md`.
- **Rule 5, and the threat model's row policies line.** "The API verifies
  protected queries against the declared field and assigned values before
  execution" (`docs/security/threat_model.md`, row policies).
- **The masking spec.** The masking proof holds on the SQL anfra runs. It is
  never skipped, and it is proved on compiled SQL.

## What the pinned anfra does

anfra 0.24.0, from its source at the tag:

- **It has no compile cache per query.** anfra-node caches the compiled AML
  program, on disk and in memory (`docs/designs/sidecars.md`, "anfra-node's
  compile cache"). Each query's AQL is still compiled to SQL on every call.
  The result cache in `docs/designs/query-cache.md` is a proposal, not built.
- **It runs the SQL as soon as it announces it.** `execute` in
  `internal/command/query/run.go` sends the `compiled` event, then hands the
  SQL to its data source at once. It does not wait for the caller, so an API
  that verifies only the streamed SQL verifies it after the warehouse has
  started.

So the second direction in #4, one call that both proves and runs, would
give up "verified before execution". A refused plan would still return no row,
since the API drops every batch it has not proved. But the warehouse would
already have run the query. That costs a billed scan on BigQuery, opens a
timing channel, and contradicts the threat model. It is not an option without
an anfra change, such as a `compiled` event that waits for the caller's go
ahead. That change would be the upstream request worth filing.

## Proposal: a compile cache in the API

Keep both proofs. Skip only the first anfra call when the API has compiled the
same request before.

- **Key.** The SHA-256 of the dataset, the AQL and the full input, with the
  row rules' filters already joined (the input `query.ts` sends). Add the
  served semantic source digest, so a deploy changes every key. The runs in
  force are not in it: a publish or a rollback changes which generation the
  marts views read, never the SQL (A publish, below).
  - The UTC calendar day is in it only for SQL that holds through one UTC
    day (A new day, below). anfra compiles a relative date such as
    `last 7 days` to that day's literal dates.
  - The key does not hold the principal. Two readers with the same rule values
    send the same input and get the same SQL.
  - Verification is per request, as now, so a cache hit never skips a proof.
- **Value.** The compiled SQL only. Never a decision, a mask or a row.
- **On a hit.** `verifyAll(cachedSql)` runs before `/core.query`, exactly as
  today, so this request proves its SQL before execution.
- **On the stream.** `verifyPlan` proves the streamed SQL as now. On a hit
  it also compares the streamed SQL with the kept SQL. A mismatch evicts the
  key, logs `compiled_plan_changed`, and proves the streamed SQL as a fresh
  compile's before a row is read; nothing is kept from that run. (Until 12
  December 2026 it answered 503; see "Keyed by what a dataset reads".)
  - A fresh compile whose run anfra compiles differently is served as before
    this change: the streamed SQL is proved before any row is kept, and
    nothing is kept. A shape anfra compiled differently on every call (a
    sub-day relative time, if it resolves to the second) would otherwise
    answer 503 every time; the probe covers only whole days.
  - It compares with the stream only. The JSON page is another SQL (below),
    and no governed query is proved or run through it.
  - A relative date query whose two calls fall on both sides of UTC midnight
    compiles two days, and is served as a fresh compile, without being kept.
- **Bounds.** Per process, in memory, at most 1,000 entries and 16 MiB of
  SQL counted at two bytes a character, least recently used out first. One
  SQL over an eighth of that (1 Mi characters) is not kept. Each entry lives
  at most 10 minutes. The api is stateless, so a restart costs one
  compile per query and nothing else.
- **What is kept, and when.** SQL is kept only after a run that proved it
  and whose streamed SQL equalled it. A plan a proof refused on its first
  compile is never kept. A kept plan another reader's proof refuses stays
  kept: each request proves it again.
- **Anonymous demo queries share the cache.** Their key holds no principal
  either, so the demo's repeated pages gain the most. A demo visitor can fill
  the cache with distinct queries, but only up to its bound, and no more than
  their admission lanes already allow them to run.

Saving: about 135 ms on every repeat of a query in the cache's lifetime, such
as a dashboard opened twice, or two readers with the same rules. The first
open of a page is unchanged.

## What the probe found

`apps/api/src/semantic/compile-once-probe.test.ts` runs against the warm anfra
fixture, so it needs Docker:

```bash
pnpm --dir apps/api exec vitest run src/semantic/compile-once-probe.test.ts
```

It ran on the test VM on 2 December, against anfra 0.24.0. The first version
asserted both premises as written and failed in 13 of its 15 cases. Every
failure is explained below, and the probe now asserts what anfra does.

It reads six query shapes: a bare measure, a measure by month, a fixed date
range under one row rule, the values view with a comparison, the values view
with a picked member, and the ruled values view under two row rule values. Row
rules join the input as `query.ts` joins them.

1. **The stream compiles the same SQL as `/core.query.compile`, byte for
   byte.** This holds for all six shapes, read at 1 and at 1,000 rows. It is
   the path every governed query takes: `query.ts` compiles, proves, then
   streams with `queryRows`, which sends no `page_size` and stops reading at
   its limit.
   - **The JSON page is another SQL.** With `page_size`, anfra orders the
     query by every output column, extending its own `ORDER BY` if it has
     one, and adds a `LIMIT` one past the page (`LIMIT 2` for a page of 1).
     Without that ordering and limit, the two are the same.
   - Nothing proves a governed query on the page path, and the cache never
     serves or compares it.
2. **A query compiles to the same SQL every time within one UTC day.**
   - **Fixed dates:** two compiles more than a second apart give the same SQL,
     for all six shapes. The first version's failures here were the probe's
     own: it refused any date of the last 400 days, and the shapes' own
     filters are of August and September 2026.
   - **Relative dates** (`last 7 days`, `today`, `this month`) compile to
     literal dates of the day they run, in UTC. For example, `last 7 days`
     compiled on 2 December reads `>= '2026-11-25'` and `< '2026-12-02'`.
     Two compiles and the stream give the same SQL within the day.
   - So the key holds the UTC day, and a relative query costs one compile a
     day. Sending our own `seeds.referenceTime` is not needed.
3. **How often does a page repeat a query?** Not measured yet. Count the
   cache's hit rate over one demo session of the public pages, from the API's
   own query log. It shows whether 1,000 entries and 10 minutes are the right
   bounds; the cache is built with them as a first guess.

## The smaller cost in #4

`getMetric` in `catalog.ts` makes about 19 `catalog_node` lookups one after
another for one definition read, about 47 ms. Batching them is independent of
the compile cache. #10 does it.

## Kept answers

Built 2 December 2026 (`apps/api/src/services/query-answers.ts`). anfra's
compile is most of a query's time: on the demo, 180 to 690 ms to compile and
10 to 150 ms to run each goals query. Kept SQL saves the api's own compile,
but anfra still compiles to run. So the api also keeps the answer, and a
repeated query skips anfra.

anfra's own query cache does not replace this. Its key is computed during
the compile, so a hit still compiles; it saves only the run.

- **Key.** The compiled SQL's key, with the row limit and byte cap. The runs
  in force are in it, so a publish or rollback invalidates every entry, and
  nothing is kept while a switch is pending.
- **Mask set.** An entry names the mask set of the reader whose run filled
  it. It serves only a reader whose own decided mask set is the same, after
  that reader's proofs ran on the kept SQL and its masking was decided on
  the kept header.
- **Per request.** Cerbos, `audit_event`, both proofs and the masking of every
  row run as on a run. Only anfra is skipped.
- **No digest, nothing kept.** Without the served AML's digest, a definition
  change could not change the key.
- **Bounds.** 500 entries, 32 MiB charged at eight bytes a character of the
  rows' JSON, an hour each. The hour bounds memory, not freshness: the key
  already changes with a publish, a deploy and the UTC day.

### Kept answers by proved SQL and mask set, 11 December 2026

A request's key now finds a header (the SQL anfra ran and its columns); rows
are found by a second key over the proved SQL, the runs in force, the limits
the UTC day and the reader's mask set, so mask sets keep rows side by side.
An entry lives a day at most, since the keys already change with everything
that changes rows or SQL, and a byte budget sized from the api's heap
(`answerCacheBytes`, at least 32 MiB) bounds memory. Threat model: "Kept answers by proved SQL and
mask set".

### Kept across a restart, 12 December 2026

A restart or a deploy emptied every kept answer, so the first read of a
heavy page after one went back to the warehouse for every query (40 queries
and 4.2 s on a large project) though the served generation had not changed.
Kept answers are now also kept in Postgres (`kept_answer`, beside
`compiled_sql`), read when memory misses:

- A header under the request's key and the compiler; rows under the proved
  SQL, the runs in force, the UTC day, the limits, the mask set, the
  masking key's fingerprint and the version of the masking rules.
- Rows are kept masked for their mask set, and only for a mask set that
  unmasks no tag. A replay of stored rows is not masked again, so every row
  carries an HMAC under a key derived from the masking key, checked before
  it is served.
- Written after the answer, one at a time; read on a memory miss, one
  indexed lookup each for the header and the rows.
- A row rule's requests stay in memory only. A row is served at most 24
  hours after it was written; other runs and 256 MiB bound the table, and
  at most 32 writes wait.

Not `query_result`: its rows belong to one owner and its links check the
owner, while a kept answer serves every reader of the same SQL and mask set.
Threat model: "Kept answers across a restart".

## A publish

Changed 11 December 2026. A publish switches the marts views to a new
generation: on DuckDB the served file in anfra's data source, on Postgres and
BigQuery the views in the `marts` schema. anfra compiles AQL over the views'
names, so a publish leaves every compiled SQL as it was. Keying compiled SQL
on the runs in force made every page after a publish compile all its queries
again for nothing.

- The compiled SQL key drops the runs in force. The kept answer's key keeps
  them: a publish changes the rows.
- Each request still proves the kept SQL by the runs now in force, so a new
  run's lineage flags refuse it before anfra runs it, as on a fresh compile
  (`query-masking_security_test.ts`, "keeps a plan across a publish").
- A grouped KPI's SQL is kept however many KPIs the group has. Each measure
  must be one fixed absolute range; their count never made the SQL change.

## A new day

Changed 11 December 2026. The key held the UTC day, so the first reader of
each query each day paid both compiles again. But only SQL that no day
changes is kept: SQL with fixed page dates from a source with a fixed
calendar, or with no date literal at all. A relative date compiles to
literal dates, so its SQL is never kept. The compiled SQL key drops the day;
the kept answer's key keeps it. If anfra did compile a kept request
differently on another day, the stream check refuses it once with 503, drops
it and compiles afresh, as for a publish.

Changed 12 December 2026. Nearly every page of a larger real project filters
on a relative period, so none of its SQL was kept and a 28-block page compiled
every block twice on every read. SQL whose query holds through one UTC day
(the "one day" horizon, below) is now kept under a key that holds the UTC
day, beside SQL that holds on every day, keyed without it. Sub-day windows,
`now` and anything the check does not recognize still compile on every read.

- Within 30 seconds of midnight UTC a day-keyed request neither reads nor
  keeps SQL: anfra could compile its run on the next day.
- A kept hit whose day ended while it waited to run is served as a fresh
  compile: the SQL anfra streams is proved before any row is kept, and
  nothing is kept. Any other mismatch still answers 503.
- At boot the api compiles again, at most 200 per anfra process, what readers
  asked for in the last 7 days under another definition or compiler, or under
  an earlier day for SQL keyed by its day; before midnight it compiles the
  next day's (Compiled ahead, below). It reads no row.
- It never holds a decision, mask or row, and every request proves its SQL
  before anfra runs it, as before.

## A page's filters and relative periods

Changed 12 December 2026. "Fixed page dates" used to mean the page's AQL with
no structured input and no date but an absolute range. Every block a filter
bar narrowed, every reader with a row rule, and every query for "last month"
therefore failed it: a kept answer recompiled on every hit to check its dates,
100 to 370 ms a block on a larger project.

The check now has two horizons. SQL that holds on every day ("any day") may be
kept without the day, as compiled SQL is. SQL that holds through one UTC day
("one day") may be replayed under a key that holds the day, as a kept answer's
key does. The api sends anfra `timezone: Etc/UTC` with every compile and
query, which wins over any project default, so anfra expands a relative
period of a day or coarser to the same dates until midnight UTC
(`compile-once-probe.test.ts`, case b).
So a kept answer replays without a compile when its query holds for one day:

- filters that bound a plain field by an absolute date, by `today`,
  `yesterday` or `tomorrow`, or by a period of days, weeks, months, quarters
  or years (`last month`, `last 30 days`, `this year`, `2 weeks ago`,
  `month to date`), with `matches` or a comparison, and null checks;
- structured input of `is` filters on plain fields, with no modifier or
  aggregation, whose values are booleans or text that names no time of day:
  no `@`, no digit next to a letter (`2hours`, `PT2H`, `30m`), no digit
  outside a whole ISO date or month (`15`, `12/31`, `-1`, `12:30` could count
  from now), and no word such as `now`, `hour`, `hrs`, `minute`, `noon` or
  `midnight`. For "any day", a value that names a calendar period (`ytd`,
  `Monday`, `Jan`, `last month`) is refused too. A value filtered on a
  dimension its model declares `type: 'text'` skips these words and digits,
  because anfra reads text as a time only on a date field: on a text field
  the value is what the field is compared with, and a partner's key
  (`d0f1cd02-dfdc-...`) or a name such as "F45 Dubai" is held across days.
  Only `@`, which AQL writes a date literal with, and the clock words
  Postgres reads in a cast (`now`, `today`, `tomorrow`, `yesterday` beside no
  letter) stay refused. The value
  is in the key (`compiledSqlKey` hashes the whole input, row rules' filters
  included), so another value is another request with its own SQL, and the
  probe (`compile-once-probe.test.ts`, case d) compiles a time-like value on
  a text field to the SQL of any other value. The build lists those
  dimensions in the catalog (`text_fields`, `model.dimension`) and the api
  keys what it reads from them with the served source's digest. A catalog
  without the list, or a dimension that says no type or another, is judged
  as before;
- sorts on plain fields, and date drills to a day, week, month, quarter or
  year;
- a table's segment columns: before the explore, one line per segment exactly
  as `segmentDimension` writes it, `dimension <model>.page_segment_<alias> =
  coalesce(<plain field>, '');`. No other text ahead of an explore counts.
- a measure limited by a page's `where`, exactly as `figureAql` writes it,
  `<metric> | where(<plain field> == 'web')` or `in ['web', 'app']`: numbers,
  booleans, and text under the same rules as an `is` filter's.

A window of hours or minutes, `now`, a condition, a filter through a function
(`| month() == ...`), and anything else this check does not recognize count
as neither horizon: the hit compiles again and the stream check compares, as
before. So does any other clause with a quote, or one with unbalanced
parentheses, whose items cannot be told apart. Unknown means recompile. A name such as "Last Minute Deals" on a field not declared text is refused
with the periods and costs a compile. The answer key's UTC day means a key
written at 23:59:59 UTC is never read at 00:00.

The check reads text, not anfra's grammar. Should a future anfra read a value
this check passes as a time of day, a kept answer could repeat that day's
rows; `compile-once-probe.test.ts` pins the day periods anfra expands, and an
anfra upgrade reruns it.

## Shared across processes

Built 11 December 2026 (`apps/api/src/services/compiled-sql-store.ts`). The
in-memory cache is per process, so a deploy, a restart or a second api
process paid one anfra compile per query again: 13 compiles and about 340 ms
for a fresh Profit page.

- **Where.** Postgres table `compiled_sql`, keyed by the compiled SQL key and
  the compiler: anfra's version, its engine and the week start the api sends. A
  row from another anfra or engine is never served.
- **What.** The SQL and what it was compiled from: dataset, AQL, input,
  semantic source digest, and the UTC day it was compiled on. Never a decision, a mask, a principal or
  a row. A compile a row rule shaped is kept in its process only, because its
  input holds that reader's rule values.
- **Read.** Memory first, then one primary-key read. A hit goes into memory.
- **Trust.** Postgres is not trusted with what runs. Since 14 December 2026 a
  row counts only under a MAC the api alone can make
  (`docs/specs/2026-12-13-run-compiled-sql.md`): a changed row is deleted and
  that request compiles. A row that holds is still proved by each request like
  a fresh compile.
- **Bounds.** 5,000 rows and 256 KiB of SQL a row, the evidence table's bound.
  A row nobody read for 7 days is deleted. used_at is written at most hourly.
  Out of backups, like query evidence.
- **Boot.** Before it serves, the api reads its compiler's rows whose digest
  is their dataset's compile digest now into memory, the most recently used first, at most 1,000 and 8 MiB of
  SQL. Then, one at a time, it compiles a fixed probe for every dataset it
  serves, the most recently used first: anfra's first compile of a dataset in
  a fresh process loads the dataset, 0.1 to 4 seconds on a larger real
  project and about 0.1 seconds after that, and `/core.query` pays it even
  when the api holds the SQL. Then it compiles again up to 200 requests asked in the
  last day under another compiler or another digest of their dataset: an
  anfra upgrade, or a deploy that changed what that dataset reads. A stored request is sent only if
  it passes the checks that precede a reader (valid input, well-formed AQL,
  no reserved name, no passthrough off the list). It waits at most 15 seconds
  and never refuses to start; the rest are compiled by their readers.
- **Compiled ahead.** Built 12 December 2026 (`compile-ahead.ts`). A cold
  read should compile nothing on its critical path, so the api compiles
  before readers ask, and only compiles: no row, decision or mask.
  - At boot, the stored requests to compile again go one per anfra process
    at a time (`processes()`, from the process pool), never more at once than
    one page read's gate (`PAGE_READ_ANFRA_LANES`), so a pass weighs on anfra
    as one reader does. A compile names no process: the pool sends each to the
    least busy one. Up to 200 per process and 2,000 in all. A row compiled again or ahead keeps the age of
    the read it was compiled for, so nothing outlives 7 days unread. The boot waits at most 20 seconds, well
    inside the healthcheck's minute; the rest go on after it serves, each
    compile starting only while no reader's query waits for anfra and at
    least half its slots are free.
  - From 15 minutes before 00:00 UTC, the api compiles the next day's SQL
    for every request of the last 7 days keyed by its day, from the next
    day's start: anfra's `seeds.referenceTime`, set by the engine after
    admission to 00:00:30 UTC of that day, inside the day and clear of its
    midnight (readers read the day's key from 00:00:00). A request is kept for tomorrow only when a compile from
    today's 00:00:30 gives exactly the SQL kept for today, so a reference
    time that changes more than the dates keeps nothing. The probe's case
    (c) pins that a compile from any time of a UTC day gives the same SQL.
    It stops 30 seconds before midnight; what is left is compiled by its
    readers, as before.
  - It does not hold a page's planned queries that nobody read yet, nor a
    row-scoped request, which is never stored. A page's default plan is
    compiled ahead by the answer warm-up, per reader shape, once it lands.
- **anfra restarts alone.** A restart by anfra's healthcheck leaves the api
  running and anfra with no dataset loaded. The api's 5-second health check
  reads anfra's `instance_id` from `/core.status`; when a healthy answer
  carries a new one, or anfra answers healthy for the first time after the
  api saw it down, the api compiles the probe for every served dataset
  again, in the background and the most recently used first. A reader's
  request never starts it, and a restart seen during one probes once more
  after it.
- **Row-scoped requests** read and write this process's memory only.

## Keyed by what a dataset reads, 12 December 2026

The served semantic source digest changes with any .aml file, so every deploy
that changed one definition compiled every page's queries again at boot.
Compiled SQL is now keyed by the dataset's compile digest instead
(`dataset_digests` in the catalog, `compileDigest` in `compiled-sql.ts`).

- **What it covers.** The files holding the dataset's own block and every
  Model and Relationship block its code, SQL or AQL names, and every one
  those name, to the end: a query model's `{{ #base }}` reads base. Names in
  a description or label read nothing. Also the warehouse type and settings
  from `stack.yml`, the dialect anfra compiles for. The catalog reads only
  plain Model, Dataset and Relationship blocks and refuses `extend`, so no
  other Dataset feeds a dataset's compile. anfra's version
  and the week's first day are in the compiler stamp; the timezone is UTC.
- **What falls back.** A dataset naming a model declared twice, and every
  dataset when a file under `semantic/` is not read as AML, gets no digest
  and is keyed by the whole digest, as before.
- **Kept answers stay on the whole digest.** Their rows follow the SQL, so a
  definition change that reached a dataset already changes them.
- **A missed input costs a compile and one run.** If a digest missed an
  input, the kept SQL differs from what anfra runs. anfra starts that run as
  it announces its SQL, so it runs once on the warehouse before its proof;
  the mismatch then drops the kept SQL, logs a warning, and proves anfra's
  SQL before a row is read, so the reader gets an answer or the proof's
  refusal. `semantic_source_dataset_digest_security_test.py` guards against
  misses: a byte changed in any file whose Model or Relationship blocks a
  dataset's names reach, to the end, must change that dataset's digest, on
  the example project and on fixtures with standalone relationships and a
  query model.
- **Measured.** The example project: 9 datasets, 37 files; a one-file change
  leaves 81% of datasets' SQL in place. A larger real project: 6 datasets,
  61 files; 73%.

## When this stops being right

When anfra compiles AQL once per query itself, or its `compiled` event waits for
the caller before it runs. Then the API can prove the streamed SQL alone, before
execution.

The shared store stops being right when anfra keeps compiles itself across
restarts (anfra#199 plans a worker pool and a faster compiler), or when the
marts views stop hiding a generation behind fixed names.

Kept answers stop being right when a served generation's rows can change
without a publish, such as a warehouse that a source writes to between runs.
Then the key needs that warehouse's own version, or answers are not kept.
