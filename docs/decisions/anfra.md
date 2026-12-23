# anfra 0.28.0 on the Parquet hand-off

The core pins anfra 0.28.0. The image's multi-platform digest is
`sha256:88da7d340cbf904f5b84b11896b07b9abd5536ccd5926e31e29855e63d064160`.
Why 0.28.0, and what it and 0.27.0 change: [upgrade_0_28.md](anfra/upgrade_0_28.md).
The SDK is at 0.28.0 too.
The earlier measurements below describe 0.14.2 unless dated otherwise.

## Comparing the numbers across a pin change, 16 December 2026

The end-to-end groups `anfra_upgrade_duckdb` and `anfra_upgrade_grouped_duckdb`
ask two anfra versions the same 351 plain and 519 grouped questions on one
published warehouse. They run the current pin beside **the pin before it**, the
upgrade people make. Both run from the same image recipe, settings and limits.

Until today the other version was always 0.14.2. Its DuckDB 1.4.2 cannot open
the marts since [native tables](serve_storage.md), which are in DuckDB's 1.5
format, so every query on it answered `query_failed`.

A pin change does two things, and a contract test fails until the first is done:
- Add the new image last in `ENGINE_PINS` (`stack/e2e/anfra_upgrade_support.py`).
- Empty `expected_changes` in `stack/e2e/anfra_answers.json`. An answer the new
  version gives differently fails the test. It passes only once its key is listed
  there, and the upgrade's record says why it moved (`AGENTS.md`, rule 15).

The approvals from 0.14.2 to 0.18.0 further down are history. No test reads them.

The pinned digest of the plain numbers moved once without an upgrade, from
`2714fe00` to `caf4bd55`, and no number moved with it. #409 named the first column
of the January 2025 retention question `months_since`. Before, anfra named it
`months_since_first_order__fa27d77400`. Put that name back into today's 351
answers and their digest is the old pin exactly.

This stops being right when publish writes a format the previous pin cannot read.
Then that upgrade has no comparison on one warehouse, and its record must say how
the numbers were compared instead.

## One anfra process per core, 12 December 2026

anfra compiles in one Node sidecar per process, one compile at a time: three
compiles at once each take about twice as long (holistics/anfra#199). That
still holds on 0.28.0, whose anfra-node runs one worker. When this was decided, every `/core.query` compiled in
anfra, even when the api held its SQL. Since 14 December the api sends the SQL
it compiled and proved
([the design](../specs/2026-12-13-run-compiled-sql.md)), so only first
compiles queue. On 12 December one anfra compiled a heavy page's queries one
after another. On a 16-core host with one anfra, a warm read of a 56-query page spent 5.6 s of its 7.1 s in
compile, with about 2.5 compiles in flight (the page read's 3 lanes waiting
on one compiler) and anfra idle between reads.

The stack now runs several anfra processes:
- **Replicas of the one anfra service.** `mb sizing` sets
  `MB_HOST_ANFRA_PROCESSES` to one per core of anfra's share, at most 8,
  each with at least 1,536 MiB of anfra's memory. An 8 or 16 GB host keeps
  one; a 64 GB, 16-core host runs 8. Compose limits each replica, so sizing
  writes each one's share: anfra's memory split evenly, and its cores, every
  one of them in share mode and split evenly in cap mode, so the cap holds.
  A pin on anfra's memory or cores is one container's limit, as before, and
  keeps one process.
- **The api spreads its calls.** It resolves ANFRA_URL's host, which
  Docker's DNS answers with one address per replica, again every 5 s, and
  sends each call to the process with the fewest of its calls in flight,
  taking turns among equals, so a lone request can use any free process
  (`apps/api/src/semantic/anfra-processes.ts`). A process that refuses a
  connection is passed over for 5 s, and the call goes once to another.
- **A page read sends one query per process at once**, at least 3
  (`PAGE_READ_ANFRA_LANES`, its anfra gate), and runs at least that many
  queries' own checks meanwhile (`PAGE_READ_LANES`, at least 8). Its head
  start and the lanes of a read that stores answers stay 3. The api's query
  slots are two readers' worth of gates within its heap.
- **Every process loads every dataset.** Each loads a dataset on its own
  first compile of it, so the boot warm-up probes every dataset on every
  process at once, and the health check asks each process for its instance
  id: a restarted or added process has its datasets loaded again in the
  background.
- **No process shares anfra's state.** Each replica keeps its repository
  state and program cache on its own tmpfs, so no two `anfra serve`
  processes write one cache folder; anfra has not said that they may.

What does not change: one service, one image, the same hardening, networks
and mounts, only the api on its `query` network, and the allowlist,
admission, Cerbos and audit before a process is chosen.

Each replica keeps anfra's CPU weight, so in share mode anfra's replicas
together weigh more against the api under contention and may use more cores
than anfra's share; the api keeps its own weight, and cap mode caps the
total. `/health` reports anfra up while any process answers; the api logs
a warning whenever the count of processes not answering changes.

Each DuckDB query in cap mode runs on fewer threads, since its process holds
fewer cores. A page's queries run side by side across processes instead.
Stops being right when anfra compiles several queries at once in one
process (its worker pool, holistics/anfra#199): then one process per host,
sized by anfra itself, is simpler.

### The exception for a full memory

23 December 2026. A read that anfra has taken is never sent to another process, because it may
still run in the first. (After a sidecar reset the api asks the same process once more:
"The api now retries one 500", below.) There is one exception. DuckDB answers a query that finds no memory left
with `run query: Out of Memory Error:`. That query has ended and nothing of it runs on.
So the api sends it to one other process, under all of these conditions:

- anfra gave exactly that answer, as 422 `query_failed`. A query that filled its scratch
  disk gets the same error with `max_temp_directory_size` in it. It would fill it
  again, so it is not repeated.
- No row or column has reached the reader.
- There is another process, also after the pause before the second try. The same one would
  be as full, so a host with one process repeats nothing, and neither does a call meant for
  one process.
- Once for each read, within its deadline, its place in the queue and the cap on all
  retries.

If there is no second try, or it fails too, the reader gets 503 `engine_out_of_memory`: "The query engine is too
busy right now. Try again in a moment." `metrics_book_anfra_out_of_memory_total` counts
by `outcome`: `retried` for each query given a second process, `refused` for each that
ended as out of memory. Many of either mean that each process has too
little memory for this project's queries, not that a table is missing.

This stops being right when anfra itself waits for memory, or answers with a code of its
own for a full one.

### One picked value goes to anfra as a condition

23 December 2026. A page sends its filters beside the AQL, in `input.filters`. For a filter there,
anfra 0.28.0 and 0.29.0 write `LEFT JOIN` all the way to the filtered field. The same filter as
`==`, in the AQL or in `input.conditions`, gets `INNER JOIN`. The answers are the same, but with the
first DuckDB joins and adds up the rows of every other value too, and drops them at the end.

Measured on a made-up model, five measures by market with one team picked, DuckDB with 4 threads and
no scratch disk:

| Sent as | LEFT and INNER joins | Memory limit it passes with | It fails with |
|---|---|---|---|
| `input.filters` | 54 and 23 | 280 MiB | 190 MiB |
| `input.conditions` | 14 and 63 | 130 MiB | 90 MiB |

So the api sends an `is` filter with one value as a condition
(`apps/api/src/semantic/one-value-filter.ts`), under all of these conditions:

- The field is declared `type: 'text'`, so the value can only be compared as text.
- The value has an AQL literal. `aqlLiteral` writes it, with its escapes.
  A stored name with a line end is found in neither form: anfra 0.28 indents the SQL it writes,
  inside the quoted text too.
- The gate before anfra takes the condition: at most 4,096 bytes, and nothing that reads like
  a call that can grow without a limit. "Open space (large)" stays a filter for that.
- No row rule applies to the reader. A rule is a filter too, and its proof reads the joins.

Several values keep the `LEFT JOIN` as a condition too, so they stay a filter. So does every other
operator. Every check, warning and mask reads the filter as it was asked. Only what anfra is
sent changes, and the keys of its kept SQL and answers with it.

This stops being right when anfra writes the same joins for both. A test in
`query-one-value-filter_security_test.ts` compiles both and fails then, and the file can go.

### What goes when the worker pool ships

On 15 December 2026 anfra's maintainers advised against running the compiler
processes ourselves and asked us to wait for the pool. It shipped in 0.28.0,
with one worker for the anfra-node that anfra starts
([upgrade_0_28.md](anfra/upgrade_0_28.md#the-worker-pool-one-worker-as-anfra-sets-it)),
so each process still compiles one query at a time and the replicas stay. More
workers take `ANFRA_NODE_ENV_ANFRA_WORKERS`, and each keeps its own copy of the
program. With more workers, these go:
- the replicas in `stack/compose.yml`, `MB_HOST_ANFRA_PROCESSES`, and the split
  of anfra's memory and cores between them in `mb sizing`;
- `apps/api/src/semantic/anfra-processes.ts` and `anfra-process-count.ts`:
  finding the processes, choosing the least busy one, passing over a dead one;
- the warm-up and the health check per process, which become one of each.

Measure first, on the Linux test host, one process with the pool against
today's replicas with the same memory and cores in total:
- a burst of 56 different compiles, the heavy page above, cold and warm;
- the first compile of every dataset after a start;
- memory after that burst, and whether each pool worker holds its own program;
- what readers see while anfra restarts: replicas cover for each other, one
  process does not;
- the three-lane limit of a page read, which may then be too low.

Remove the replicas only if one process is no slower on the burst and its
restart is short enough for a reader to wait through.

## Queries take turns for anfra, 11 December 2026

Every query the api sends to anfra passes one admission point in
`apps/api/src/semantic/query-admission.ts`. It owns two budgets per api
process:
- A count of queries in flight, `ANFRA_QUERIES_IN_FLIGHT`, which `mb sizing`
  derives from the api's memory.
- Heap: the V8 limit less the 139 MiB the api holds with no answer being
  built. A streamed query, which hands its rows on batch by batch, is
  charged the 60 MiB one slot is sized for. A JSON answer, built whole, is
  charged 7.5 times its answer cap, the expansion measured when an answer is
  parsed. An answer larger than the whole budget runs alone.

A caller alone may use both budgets whole. When several wait, the order is:
- A browser session first (a person reading pages, impersonation included),
  then an agent or script (MCP, REST, CLI, anonymous demo visitors), then
  work nobody waits on (page exports, alert checks).
- A waiter two seconds old moves up a lane, so no lane starves.
- Readers in a lane take turns one query at a time, and a reader's own
  queries go in page order.
- While another reader waits, a reader holds at most an equal share of the
  heap.
- A page read has at most three queries in flight until its first one
  settles, so its first figure does not wait behind its wide queries.

Admission changes only when a query reaches anfra. Cerbos still decides each
query before it runs, and audit and masking are unchanged.
Stops being right when anfra admits and orders queries itself, or when one
api process no longer sends all of a host's queries.

## The pin waits on an upstream golang.org/x/net fix, 9 December 2026

`trivy_image` fails the project anfra image on three fixable HIGH findings in
Go modules anfra builds: `golang.org/x/net` v0.59.0 in `/usr/local/bin/anfra`
(CVE-2026-78661, GO-2026-6860, fixed in 0.62.0; CVE-2026-78669, GO-2026-6611,
fixed in 0.60.0) and v0.60.0 in the `anfra-canal` sidecar (CVE-2026-78661).
anfra 0.25.1, the latest release, still builds with v0.59.0, so no anfra
release fixes them. The core cannot patch a Go binary inside the upstream
image, and the image scan policy allows no exception for a fixable HIGH. The
pin moves to the first anfra release built with `golang.org/x/net` 0.62.0 or
later. Until then `trivy_image` stays red on the anfra image, and no ignore
entry is added. The exposure is bounded: anfra is reachable only from the api
on an internal network (`AGENTS.md`, rule 4). The base's Debian findings are fixed in the project image itself, from
the signed snapshots in `stack/project/anfra.Dockerfile`.

On 11 December 2026 the pin moved to 0.25.1 anyway, for its safer DuckDB
default ([upgrade_0_25_1.md](anfra/upgrade_0_25_1.md)). It changes none of
these findings. trivy 0.76.1 on the upstream image and on the sidecars it
unpacks finds the same fixable HIGH Go findings on 0.25.0 and 0.25.1:
`golang.org/x/net` v0.59.0 in `/usr/local/bin/anfra`, and in `anfra-canal`
`golang.org/x/net` v0.60.0 (CVE-2026-78661) and
`github.com/klauspost/compress` v1.18.7 (CVE-2026-116591, fixed in 1.20.2).
`anfra-node` is byte for byte the same. The rule above stands: `trivy_image`
turns green with the first anfra release built with `golang.org/x/net` 0.62.0
and `klauspost/compress` 1.20.2 or later.

On 15 December 2026 the pin moved to 0.26.0. Its `go.mod` still names
`golang.org/x/net` v0.59.0, and anfra-canal is unchanged at v1.2.0, so the
findings and the rule above stand (holistics/anfra#209).

On 22 December 2026 the pin moved to 0.28.0. trivy 0.76.1 on 22 December found
the same fixable HIGH Go findings on 0.26.0 and 0.28.0: 8 in
`/usr/local/bin/anfra` (`golang.org/x/net` v0.59.0 and Go 1.27.3's standard
library) and 7 in anfra-canal, now v1.3.0 (`golang.org/x/net` v0.60.0,
`klauspost/compress` v1.18.7 and Go 1.26.10's standard library). The Go
standard library findings came into trivy's database after the 0.26.0 scan, and
are fixed in Go 1.26.12 and 1.27.5. The upstream image's Debian base had 9 fixable HIGH findings on 0.26.0
and has none on 0.28.0. The rule above stands, and it now also waits for a
build on Go 1.26.12 or 1.27.5 or later.

## Serve the sidecars from the image

Compose project images extract the pinned anfra sidecars at build time from an
empty project with the network disabled. The image holds the root-owned,
read-only executables under `/home/anfra/.anfra/sidecars`. Repository state and logs
go on the private, non-executable 256 MiB tmpfs at
`/home/anfra/.anfra/repos`. The credential tmpfs is separate.

On the ecommerce demo after a restart and three identical queries, anfra's
steady working set fell from about 507 MiB to 220 MiB. The result rows matched
across both runs. The difference is mostly the space previously occupied by the
unpacked executables on tmpfs.

An older generated Compose file still mounts the whole anfra home. It masks
the baked sidecars and anfra extracts them there at startup as before. Use
`mb upgrade` to refresh the generated Compose file and rebuild the project
image before starting with the smaller mount. The Railway image and standalone
upstream-image helpers keep their existing startup behavior.

## Postgres ends a query nobody can cancel, 16 December 2026

On the Postgres warehouse, anfra's data source sets `statement_timeout_ms` to
30 seconds (`READ_TIMEOUT_MS` in
`stack/runner/src/metrics_book_runner/warehouses/postgres.py`). Before, anfra's
queries had no limit in Postgres.

It is a backstop. anfra already cancels a query in Postgres when its caller
hangs up, which the api does after 30 seconds. It cannot when it has lost its
connection to Postgres, and Postgres does not notice a lost reader until it has
something to send. Such a query then ran to its end with nobody waiting. The
limit covers a query that is still computing. One that is blocked sending its
answer to a lost anfra does no work, and ends when TCP gives up.

The limit equals the api's deadline (`ANFRA_TIMEOUT_MS` in
`apps/api/src/services/ops-runtime.ts`). The api's clock starts first, so the
limit never ends a query a reader still waits for. A test holds the two numbers
together. A project cannot set it: a longer one would do nothing while the api
waits 30 seconds.

Checked on the Linux test host with anfra 0.25.1:
- Without the setting, the reader's `statement_timeout` is 0, no limit.
- With it, anfra answers 422 `query_failed`, "canceling statement due to
  statement timeout", and answers the next query.
- A caller that left after 2 seconds left no query running, with the setting
  and without it.
- With anfra cut off from Postgres in the middle of a query, Postgres ends it
  at the limit.

The other warehouses: Snowflake already sets it from
`statement_timeout_seconds`. BigQuery has a cap on the bytes a query may bill
and no time limit on reads. DuckDB runs inside anfra, so it has no connection to
lose. anfra does not document the setting for either, so neither has it.

This stops being right when the api's deadline becomes a setting: then both must
come from it.

## The Rust engine is on, 16 December 2026

anfra compiles AML with its Rust engine on every stack. The project image sets
it (`ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust` in `stack/project/anfra.Dockerfile`),
and `mb check` and the tests use the same engine.

anfra's team confirmed on 16 December 2026 that the engine is safe to use. That
was the open question when we first kept it off, earlier the same day. Their
[settings page](https://github.com/holistics/anfra/blob/v0.26.0/docs/usage/configs.md)
still calls it opt-in, faster and lighter on memory, and the default is `ts`.
Martin decided to turn it on: the gain is large, the answers are the same, and
going back is one setting.

The gain, measured for
[the 0.26.0 upgrade](https://github.com/enum-studio/metrics-book/pull/650) on a
shared host and not measured again for this change: the first compile after a
start falls from 1,565 to 202 ms, the first on the widest dataset from 382 to
72 ms, a warm compile by 7 to 34%, and memory from 642 to 468 MiB.

How it is built:
- **The library is in the image.** anfra-node unpacks a native library into its
  temp folder and loads it from there. The image build does that once, offline,
  from the anfra image pinned by digest. The result is copied to
  `/opt/anfra-rust`, and `ANFRA_NODE_ENV_TMPDIR` points there. `/tmp` still runs
  no files.
- **anfra's user owns it, and cannot change it.** anfra-node refuses a library
  that its own user does not own, root's included. So uid 1000 owns the folder,
  mode 0500, and the file, mode 0400, and Compose's read-only root keeps both as
  they are. On Railway, which has no read-only root, anfra's own user could
  change them, as it can the sidecars it unpacks there.
- **A library that does not load stops the build.** anfra has no fallback:
  every compile would answer 500. The build validates an empty project from the
  locked folder before it copies it, and stops if no library was unpacked.
- **The engine comes with the image.** An older image has no library and starts
  with `ts`, as before.
- **The api is told of a switch.** Both engines report the same anfra version,
  so the api is told the engine too (`ANFRA_AML_ENGINE`). It is part of the
  stamp on stored SQL and kept answers, so after a switch either way every
  query compiles again.

To go back, set `ANFRA_NODE_ENV_ANFRA_AML_ENGINE=ts` where the stack's other
settings are, and run `dc up -d` for the whole stack, so anfra and the api change
together. Railway sets each service by itself: set it on anfra, wait until anfra
is healthy, then set `ANFRA_AML_ENGINE=ts` on the api. The api cannot see a
mismatch. If it is told first, or never told, it keeps the old engine's SQL and
answers under the new name, and an answer can then last until the next publish or
24 hours. Going back needs no new image.

Compared on the Linux test host, anfra 0.26.0 with both engines, the library in
anfra's own folder and `/tmp` running no files:
- 1,167 compiles of the template's metrics, alone, by day, by month and by up to
  six text dimensions, plus wrong queries on purpose. The SQL, the columns and
  the refusals are the same.
- The 351 number answers of the upgrade test are the same on 0.25.1, which has
  no Rust engine, and on 0.26.0 with it.
- The template's recorded warning decisions did not change.

One risk stays. anfra's docs ask for a writable temp folder, and ours is not. A
later release may stop accepting it. The image build would then fail, and not a
running stack.

Look again at each anfra pin, with the same comparison of both engines. Stops
being right when anfra makes Rust its default, or ships the library unpacked or
with a path of its own: then drop the setting or the copied folder.

## AQL compiler v2, 8 December 2026

The core serves every repo with anfra's AQL compiler v2. Martin approved v2 on
24 November if it agreed with the rest of the setup, and chose it on
8 December once a review on 0.25.0 found nothing it breaks. The setting is
`aql.compiler.version: v2` in `.anfra/config.yml`, the only place anfra reads
it. `CORE_ANFRA_SETTINGS` in `metrics_book.anfra_check.check` holds the file:
`mb check`, the template checks and `dev_anfra.py` stage it, the project image bakes
it, and the API's anfra test fixture and the probe serve it. A test ties the
image and the fixture to the constant. A project cannot set `aql.compiler`:
`mb check` refuses it.

What v2 asks of AQL, by its maintainer's reply on
[issue 167](https://github.com/holistics/anfra/issues/167):

- **A field anfra cannot name needs a name.** A constant, such as
  `explore { measures { 1 } }`, or a metric piped through a function, such as
  `relative_period`, is refused with 422 `query_invalid`, "Cannot infer a name
  for this field". A metric, a field and a function of a field, such as
  `count(...)` or `| month()`, name themselves. Every query the core builds
  names its fields, and the per-dataset check is
  `explore { measures { probe: 1 } }`.
- **A refused query is a 422 `query_invalid`**, never the legacy compiler's
  500. The API already answers a 4xx as 400 `invalid_query`; it classifies
  "Relationship not found" from the 422 too, so unrelated dimensions keep their
  own refusal. No served repo runs v1; the legacy 500 shapes stay classified
  because their security tests stay whole.
- **`one_way` means what it meant.** A filter across a `one_way` relationship
  filters only what it can reach, in both compilers; issue 167's shape answers
  v1's numbers since 0.24.0.

That is a project-format change under rule 16: a project with an unnamed
constant or piped metric passed on 0.1.2 and fails after it. It ships in the
next major release, together with the design kit's project format 2. There is
no `mb upgrade` migration, because there is nothing it can safely rewrite: the
name is the author's call (`last_year` or `prior_period_sales` for the same
`relative_period`), a report's own code may read the column by it, and the core
has no AQL parser. The release notes give the fix. What a failing project sees:

- **A report query** fails `mb check` (check `anfra_validate`) with
  `<file>:<line>: query '<name>': Cannot infer a name for this field. Please
  provide an explicit name for this field.` It has no refusal code of its own.
- **A golden query** is compiled by `mb check` only for BigQuery and Snowflake.
  There it fails with `dialect_golden_compile`, "Fix the dataset and AQL in
  this golden query", without anfra's message.
- **A query sent to the API** is answered 400 `invalid_query`.

The core's templates and example name every field.

On 0.25.0, DuckDB, the Mac under load:

- 940 queries per compiler over every metric of the template datasets (totals,
  by month and day, grouped by four dimensions, 119 golden, one per dataset)
  gave no value difference in the 925 both answered; 120 differed only in row
  order, 14 hit the row cap. The other 15: 9 unnamed per-dataset probes v2
  refused, 4 grouped refusals (500 on v1, 422 on v2), and 2 times v1's sidecar
  stopped answering under load, which matched v2 when asked again.
- The masking and row-rule security tests, which parse anfra's compiled SQL,
  passed on v2: 1008 of 1008 in 15 files. The API tests that build AQL
  (values, goals, alerts, pages, filter reach, query) passed 346 of 347 before
  the 422 classification and all after it.
- The grouped upgrade matrix, 8,845 metric and dimension pairs, was run once
  with v1 and once with v2 on 0.25.0. v1's answers digest to 0.24.0's pin, so
  the version moves nothing and the pin moves only for v2: 580 refusals go from
  500 to 422, and 21 answers write the same instant differently. All 21 group
  order metrics by a complaint timestamp across the `one_way` join, where v1
  writes `2026-09-06 05:02:38.811350` and v2 `2026-09-06T05:02:38.81135Z`.
  Everything else matches, no value differs. The API passes timestamps through
  as text; masking reads both forms as one instant, and the web and charts do
  not parse them.

Not measured on v2: Postgres and BigQuery SQL, and the end-to-end groups other
than the two upgrade groups. This stops being right when anfra drops v2 or
changes what it refuses; recheck at each pin bump with the probe, the masking
tests and the grouped comparison.

## Upgrade on 8 December 2026

The [0.25.0 probe record](anfra/upgrade_0_25.md) answers the five upgrade questions.
0.25.0 adds no core API operation, listener, process or cache change.
The parsers drop the two new `core.show` fields, a dataset's `location` and
`@tags`. `core.lineage` may now trace a whole parent, and its answer's
`target.child` becomes optional; the API always asks for one field.

What 0.25.0 brings that the core can use, each its own change:

- anfra reads `${VAR}` in `data_sources.yml` from its environment. That can
  replace `anfra_render.sh` and the rule 12 exception it exists for, after a
  security review.
- `core.show` returns AML `@tags`. `mb check` can compare them with the
  catalog's own reading, so a tag the reader misses fails a check.
- The SDK waits for a run in flight instead of aborting and resending it.

The same change moves the core to AQL compiler v2 (above). anfra still calls
v2 experimental; its maintainer calls v1 the legacy compiler.

## Upgrade on 30 November 2026

The [0.24.0 probe record](anfra/upgrade_0_24.md) answers the five upgrade questions.
0.23.0 and 0.24.0 add no core API operation, listener, process or cache change.
The parsers drop the three new answer fields: a query column's `expression`
and `models`, and a dataset's `relationships`.
anfra now describes a bare dataset metric as a measure with its label and
`semantic_type: number`; the readers that find dataset metrics accept both shapes.
v1 stays: issue 167 is still open.

### What could move to anfra

Nothing can move yet. anfra 0.24.0 has no field grants or masking, and its
sidecar compile call forwards no user attributes, so the API keeps row rules
(`row-plan.ts`), masking (`masked-plan.ts`, `services/query-masking.ts`) and the
passthrough refusal (`passthrough.ts`).
One new field could help later, never decide: a measure column's `models`
names the models anfra says it aggregates. Masking could compare it with the
models the compiled plan reads and refuse a disagreement. The plan stays the
authority. Recommendation: no change now; reconsider when anfra ships field
grants or forwards user attributes, and check both at each pin bump.

One workaround anfra has made unnecessary: the query service rewrites ad hoc
dimension columns named like a dataset metric or model measure into measures
before it looks for repeated totals (anfra 0.14.2's shape). anfra 0.24.0
reports both as measures. Recommendation: remove the rewrite in a follow-up
once a full run shows no query shape still reaches it.

## Upgrade on 20 November 2026

The [0.22.0 probe record](anfra/upgrade_0_22.md) answers the five upgrade questions.
A maintainer approved reading date values by their semantic type on 20 November.
The API validates date cells without changing their physical encoding.
Readers compare and format calendar dates by semantic type and query grain.
The existing golden expectations and datetime values stay unchanged.
Result caching is disabled process-wide; the API supplies the baked project week start.
A maintainer owns the security review.

## Upgrade on 7 November 2026

Read the upstream release notes for
[0.15.0](https://github.com/holistics/anfra/releases/tag/v0.15.0),
[0.15.1](https://github.com/holistics/anfra/releases/tag/v0.15.1),
[0.16.0](https://github.com/holistics/anfra/releases/tag/v0.16.0),
[0.17.0](https://github.com/holistics/anfra/releases/tag/v0.17.0) and
[0.18.0](https://github.com/holistics/anfra/releases/tag/v0.18.0).

- Validation passes no explicit globs for either the template or the example.
  Each contains 32 AML files and 8 datasets. The new 100-glob limit does not
  limit either root; file counts are not glob counts.
- The existing UID 1000, read-only root and 64 MiB writable `/tmp` support the
  private sidecar sockets and canal-query's Unix socket. The executable home
  tmpfs stays private to UID 1000. Networks, mounts and operation allowlists
  stay as before; the api remains the only data-request path to anfra.
- `core.status` now has `repo` and `server`, with health in `server.state` and
  sidecars in `server.sidecars`. The engine reads that shape. Public health
  still exposes only a boolean; repository ids and log paths stay internal.
  A stopped server's `anfra status --json` reports `not_running` and exits 1.
- Monitoring reads API health and exported counters, not anfra log fields.
  Its alerts need no change for the upstream structured log-field changes.
- SDK errors now use `DataAppError` and the upstream `fromHttpStatus` helper.
  Delete the two assignments that forced `QueryError.name` after minification;
  the new SDK carries its error identity itself.
- Both relationship declaration orders now honor `with_relationships` on
  real data. Delete `relationship_order_unsupported` and its generated
  guidance. The formerly rejected cycle fixture also validates and answers
  across all three models; keep that real query as the upstream contract.
- [Upstream issue 122](https://github.com/holistics/anfra/issues/122) remains
  open and records the same two-model-filter 500 on 0.18.0. v2 answers it on
  0.22.0, but v1 stays (above). Keep the existing conservative handling of
  composite filters. No query is rewritten here.

The allowlist security test changes only its named version and exact version
expectation. It admits no additional operation or body key. The status parser
test names the new upstream fields and refuses an unknown health state.
The E2E status assertion also reads `answer.server.state`; its exact HTTP 200
and `healthy` requirements and its repository assertion stay unchanged.

The rerun of `stack/probe/run_probe.py` passed all 17 observations, including
every data-path criterion. DuckDB remains v1.4.2. At 84,875 orders, monthly
sales took p50 23.8 ms and p95 29.2 ms over 20 queries. The refreshed API
fixtures and `anfra/probe.json` record 0.18.0. The read-only DSN is still needed,
configuration is still read on every request, and unaliased dataset metrics
still report `adhoc: true` and `isMeasure: false`. Keep those compatibility
paths. `show` still omits dataset tags, so keep the governed dataset catalog.

The security review covers B3 and B5. It found no new route, outbound
destination, data disclosure, database grant or container privilege. The
semantic API suite passes all 85 tests, including the unchanged allowlist
protections. Historical measurements of log disclosure below remain dated
0.14.2; the upgrade makes no claim of improved log secrecy.

The browser run also exposed a preview fixture mismatch: it stored only an
`admin` preview although the report's first matching audience is `viewer`.
The isolated rerun reproduced the 404. Store the fixture for `viewer`; keep
every assertion and the production role selection unchanged.

The isolated preview security run reproduced both 503-count failures in
700.04 seconds. All 16 previews per warehouse passed. Each case's only 503
was `GET /health` before anfra listened: 3.099 seconds earlier on DuckDB and
3.247 seconds earlier on Postgres. Health recovered after 10.089 and 10.084
seconds respectively, before fixture enrollment and the chain. Host
one-minute load ranged from 4.356 to 11.414, with median 6.816.
Evidence: `.metrics_book/state/i-9rl3/preview-isolated/startup-report.md`,
timestamped API and anfra logs, and `host-load.jsonl` in that directory.

`mb dev up` starts the API before the final compose start of anfra. Its
container healthcheck tests database readiness only, while public readiness
correctly returns 503 until both database and anfra answer. The security test
counts logs from container creation and includes those startup health calls.
An upstream start-time regression is not established by this measurement.
Keep public readiness semantics unchanged. Martin approved separate recording
of pre-chain health 503s under Rule 13 on 7 November 2026: "Yes, scope it".
The exact patch at
`.metrics_book/state/i-9rl3/proposed-preview-startup-scope.patch` is applied.
Only `GET /health` 503s strictly before the preview chain starts are recorded
as `startup_health_503` instead of counted. Every other 503, including health
during the previews, still fails the unchanged zero-429/499/503 assertion.

After merging `build/phase-8` at `b35de189`, the approved test passes on both
warehouses. Each runs all 16 previews and records one startup health 503.
No 503 is counted during the preview chain, and no API error or unavailable
audit event is recorded. The direct run and the full stack run agree.
Evidence: `.metrics_book/state/i-9rl3/landing/{preview,full-e2e}/preview-evidence/`.

Phases 10 and 11 need these pins, the status parser and report-host error
changes at their next forward merge. Phases 9 and 12 still use 0.13.3 and need
the image, API SDK, status parser, shipped compose and project documentation
changes when they merge main. Their current manifests have no web SDK pin;
any report host they add must use the new error contract. Reinstall the
lockfile and regenerate shipped assets after resolving each merge.

### Approved grouped August answers

Martin approved the additional grouped answers on 7 November 2026. Under
anfra 0.18.0, a count over no rows is 0 rather than null. Metrics built on
that count follow: returning customers is 0, cart abandonment is 1 for a
session with carts and no completed checkout, and plan variance is -1 on
zero actuals. No previously returned number changes and no row is removed.

The 8 November decision below supersedes the cart-abandonment entry and
its explanation. The other eleven entries remain approved.

The comparison uses the same scale 0.1 sample marts, ending 24 October 2026,
and 519 grouped queries filtered to August 2026. It changes 150 metric and
breakdown contexts across these 12 metrics. The counts are metric answers
across distinct queries, not unique days.

| Metric | Contexts | Null to number | Added numeric | Added null | New number |
|---|---:|---:|---:|---:|---:|
| `ecommerce_customers.average_number_of_orders_per_customer` | 11 | 0 | 0 | 205 | none |
| `ecommerce_customers.median_days_to_second_order` | 11 | 0 | 0 | 205 | none |
| `ecommerce_customers.number_of_new_customers` | 11 | 0 | 0 | 205 | none |
| `ecommerce_customers.number_of_ordering_customers` | 11 | 0 | 0 | 205 | none |
| `ecommerce_customers.number_of_returning_customers` | 17 | 1820 | 205 | 0 | 0 |
| `ecommerce_customers.plan_variance_of_number_of_new_customers` | 22 | 3394 | 0 | 0 | -1 |
| `ecommerce_customers.repeat_purchase_rate_within_365_days` | 11 | 0 | 0 | 205 | none |
| `ecommerce_customers.repeat_purchase_rate_within_90_days` | 11 | 0 | 0 | 205 | none |
| `ecommerce_customers.returning_customer_rate` | 11 | 0 | 0 | 205 | none |
| `ecommerce_marketing.plan_variance_of_total_marketing_spend_excl_vat` | 7 | 9 | 0 | 0 | -1 |
| `ecommerce_sales.plan_variance_of_total_net_sales_excl_vat` | 23 | 40 | 0 | 0 | -1 |
| `ecommerce_site.cart_abandonment_rate` | 4 | 278 | 0 | 0 | 1 |

There are 5,541 null-to-number changes and 1,640 added rows: 205 numeric
answers and 1,435 null answers. The original 265 daily additions below
remain separate from this grouped scope. The query selection is recorded
in `stack/e2e/anfra_grouped_queries.json`. The expected changes below pin
its hash and each metric's exact dimension members, metric batches and
changed values. Numeric hashes compare exact decimals across warehouse
serializations; datetime members compare the same UTC instant.

Evidence: `.metrics_book/state/i-9rl3/grouped-probe/{old,new,changes}.json`
and `report.md`. The repeated comparison on both warehouses matches every
recorded count and change hash, with no changed existing number or removed
row. Its evidence is
`.metrics_book/state/anfra-grouped-upgrade/{duckdb,postgres}/`.

### Warning identity after the count change

Both completed full sweeps recorded 21,258 observations, 7,789 warned pairs,
2,374 silent cases and no unexplained silent filters. The new warning pin
is 7,789 with SHA-256
`d399f2946ac43d6ea5c3e6dd2061decbc3d0e6dc6f7b6ad9fd2ab8f6cb1ef8f2`.
Exactly 14 `breakdown_not_applied` pairs are added for
`ecommerce_customers.number_of_returning_customers` across these fields of
`fct_ecommerce_high_level__customer_lifetimes`:

- `acquisition_channel`
- `customer_first_order_date`
- `customer_id`
- `days_to_second_order`
- `first_order_main_product_category`
- `gross_profit_within_365_days_excl_vat_eur`
- `has_finished_365_days`
- `has_finished_90_days`
- `lifecycle_stage`
- `net_sales_within_365_days_excl_vat_eur`
- `net_sales_within_90_days_excl_vat_eur`
- `number_of_orders_within_365_days`
- `number_of_orders_within_90_days`
- `rfm_segment`

Removing exactly those pairs must reproduce the previous 7,775 count and
SHA-256 `178de4087e5905fe84f1d938ab9da24238d100d3b22dc3c32709a44e3fdcec56`.
No other pair may change. The pre-approval oracle rejected these 14 pairs
because the grouped zeros differ from the ungrouped total. It now recognizes
only those exact pairs whose grouped answers are nonempty and all exactly
zero, while their ungrouped total is null or nonzero. Every other unexplained
warning or silent filter is still refused. The production warning classifier
is unchanged. All 2,374 silent unchanged pairs and their explanations also
match the previous sweep on each warehouse.

#### Renewed on 16 December 2026

The full sweep gives 7,948 warned pairs with SHA-256
`1b4c661d6eef11628988640310d4b507b831b7e39042326d8b4219b23b026349`, and 7,934
without the 14 pairs above. The list is the same, pair for pair, at `7992eee3`
(6 December) and at the commit this pin was renewed on, so neither anfra
0.25.1 nor the moved inventory fields (#298) changed a warning. The old count
was already out of date on 6 December. The likely cause is the budgets split by
a dimension: #46 renewed the answer pins they had moved, and not this one. The
older list cannot be made again, so the 159 pairs are not named here. Every
warned pair in the new list passed the sweep's own check: either its numbers do
not move, or they move for an accepted reason.

The Postgres sweep passed in the combined run. DuckDB's sidecar stopped
answering its Unix socket during that run; its cause is not established.
The unchanged DuckDB sweep passed alone. Evidence, timings and host load:
`.metrics_book/state/i-9rl3/approved-warning-full-retry/` and
`.metrics_book/state/i-9rl3/approved-warning-duckdb-alone/`.

It happened again on 22 November 2026, once, in `query.test.ts` "settles a
query wider than the refused-decision cache", beside the two warning sweep
halves (eight anfra processes) on a loaded Mac. anfra 0.22.0 answered
`internal_server_error`: its node sidecar reset the Unix socket
(`anfra.sidecar_unavailable ... read: connection reset by peer`) 108 ms into
a compile, at the moment it answered another compile. The kept log tail shows
no crash trace and no restart. It did not recur in three runs of the same
files at eight workers, nor in 2,287 requests from eight concurrent callers
against one fixture beside both sweep halves (23 November). The api answers
it as `engine_unavailable` (502), which is correct. If it recurs, the
failing test's kept log tail goes to anfra upstream.

It recurred on 23 November 2026 in the full run on `b058d430`, in the even
warning sweep half (`req_bnawp3xmvisxph5syycydblytq`), at load 40 to 64 with
15 GB of swap. Phase 5's preview of `profit.html` failed in the same window.
No log was kept: the sweep closed its anfra fixtures before the failure hook
ran. The sweep now keeps every fixture's log tail before it closes them, and
compiles a pair once more after a 500 `internal_server_error`, keeping the
log tail first. Such an answer decides nothing, so all 10,629 pairs are still
decided on every run (D8); a second failure on the same pair fails the run.
Since 5 December 2026 the sweep and the api compile nothing to decide a
warning (`semantic.md`, Field warnings), so neither retry applies.

anfra 0.22.0 tells a broken query from a broken engine by code, not status.
A query its data source could not run (a mart not built yet, a dropped table,
SQLSTATE 53100) is 422 `query_failed`. One that DuckDB stopped for lack of memory
is told apart ("The exception for a full memory", above). The API answers the others as 400
`engine_query_failed` and passes none of anfra's message, which can carry the
source's cause. Other anfra 4xx answers stay 400 `invalid_query`. Its 500
`internal_server_error` covers both the sidecar resets above and the 580
breakdown pairs it always refuses (`semantic.md`), and its body does not tell
them apart, so 500s, 503 `sidecar_unavailable` and timeouts all stay 502
`engine_unavailable` (23 November 2026). A probe of the 54 pinned warning
shapes found every 400 among them is `query_invalid`.

The api now retries one 500 `internal_server_error` or 503
`sidecar_unavailable` for query and compile after 200 ms within the original
deadline, and re-probes unhealthy status once after 250 ms. A streamed query
also retries either code in a failed end event before any rows are collected
or rows or columns reach the caller, never after. HTTP and stream failures
share the one retry. An always-refused
shape costs one extra request and 200 ms on its first failure when a retry
token is available, and none after for the same bytes while the SHA256 of its
operation and body remains in the ten-minute, 1024-entry shape memory. The
memory is process-wide, not per principal: the only signal it gives is a
missing 200 ms retry on a body that already fails for the caller, which we
accept.
Oldest entries are evicted first. A process-wide budget caps retries at one
per second with a burst of three. A second failure,
other codes and timeouts still fail as before. Evidence: on the Linux test VM,
24 November 2026, scale 1 Postgres volume previews failed in 3 of 5 runs:
one brief unhealthy status, or a sidecar error answered in 38 ms. The next
round still failed 1 of 2 runs on 24 November: a streamed `/core.query`
answered HTTP 200 then 500 `internal_server_error` in its failed end event,
with a sidecar connection reset before compilation, columns or rows.
This stops being right when a pinned anfra release no longer resets its
sidecar socket: if `scale_1_postgres` passes 4 of 4 runs alone on the Linux
test VM with the retry and the confirming health probe turned off, remove
both, with their tests, in one reviewed change.

The end-to-end numeric snapshot asks anfra directly, so it retries the same
blips itself. On 4 December 2026 the release gate, at load 36 to 50 on the
12-CPU test VM, failed a template golden that answers correctly at rest, and
an earlier loaded run failed a plain metric total, both as a bare "Invalid
numeric snapshot" that hid the status. The snapshot now asks again after a
dropped connection, a 429, 500, 502, 503 or 504, three times in all, and names
the status and code when it gives up. No numeric query is a pinned refusal and
every retried answer is still compared with the pin; a 4xx, an unreadable or a
truncated answer fails at once. This stops being right with the API retry
above, or if a numeric snapshot query ever becomes a pinned refusal.

The inherited anonymous compose security failure from `build/phase-8` at
`405cf7bb` is fixed in code by `b35de189`, now merged here. Only API receives
the anonymous flag, while daily pruning continues after access is closed.
The anonymous compose security test remains unchanged. Its proposed
recipient-assertion patch is not applied. The preview startup patch is applied
with Martin's approval; preserve the measured pre-listen health evidence above.

### Additive null handling and empty governed rates, 8 November 2026

A maintainer accepted ad hoc addition and subtraction under anfra 0.18.0.
A null operand acts as zero when the other operand has a value.
Two null operands still give null. Plain governed sums stay null.
This is query arithmetic, so an ad hoc `total_return_costs_excl_vat + 0`
over no rows returns zero. The expression alias is still not a governed
metric, and its `warnings_not_checked` warning is unchanged.
The caller chose that arithmetic and its constant. Accepting it preserves
the populated side of an addition without changing the base sum's
missing-data answer.

A maintainer rejected cart abandonment of 1 when there are no carts.
A missing denominator means no rate, rather than 100% abandonment.
The governed definition puts the difference inside `safe_divide`, so the
denominator continues to guard the whole rate. The template tag stays.

Before:

```aql
1 - safe_divide(
  fct_web_analytics_base__daily_sessions.number_of_sessions_with_purchase,
  fct_web_analytics_base__daily_sessions.number_of_sessions_with_add_to_cart
)
```

After:

```aql
safe_divide(
  fct_web_analytics_base__daily_sessions.number_of_sessions_with_add_to_cart
    - fct_web_analytics_base__daily_sessions.number_of_sessions_with_purchase,
  fct_web_analytics_base__daily_sessions.number_of_sessions_with_add_to_cart
)
```

The audit covers all eight datasets, their metric dependencies and all model
measures. Sixteen governed definitions and four shared measures contain
addition or subtraction. The empty-data control contradicts two August
dates. The earlier probe captured every governed metric on both warehouses.
Only cart abandonment newly turned that empty control into a number.

| Governed metric | Empty on 0.14.2 | Empty on 0.18.0 before correction | Treatment |
|---|---|---|---|
| `ecommerce_customers.number_of_returning_customers` | 0 | 0 | Keep; zero count and the approved sparse returning-customer answers. |
| `ecommerce_customers.plan_variance_of_number_of_new_customers` | null | null | Keep; null without a plan, approved -1 on a planned day with zero actuals. |
| `ecommerce_inventory.sell_through_rate` | null | null | Keep; safe_divide retains the missing or zero denominator. |
| `ecommerce_inventory.full_price_sell_through_rate` | null | null | Keep; safe_divide retains the missing or zero denominator. |
| `ecommerce_inventory.gross_margin_return_on_inventory` | null | null | Keep; safe_divide retains the missing or zero denominator. |
| `ecommerce_marketing.plan_variance_of_total_marketing_spend_excl_vat` | null | null | Keep; null without a plan, approved -1 on a planned day with zero actuals. |
| `ecommerce_profit.total_gross_profit_excl_vat` | 0.0000 | 0.0000 | Keep; operands have explicit zero defaults, unchanged from 0.14.2. |
| `ecommerce_profit.total_expected_contribution_before_marketing_excl_vat` | 0.0000 | 0.0000 | Keep; operands have explicit zero defaults, unchanged from 0.14.2. |
| `ecommerce_profit.total_expected_contribution_profit_excl_vat` | 0.0000 | 0.0000 | Keep; operands have explicit zero defaults, unchanged from 0.14.2. |
| `ecommerce_profit.total_first_order_contribution_profit_excl_vat` | 0.0000 | 0.0000 | Keep; operands have explicit zero defaults, unchanged from 0.14.2. |
| `ecommerce_profit.first_order_contribution_to_acquisition_cost_ratio` | null | null | Keep; safe_divide retains the missing or zero denominator. |
| `ecommerce_profit.plan_variance_of_total_expected_contribution_profit_excl_vat` | null | null | Keep; null without a plan, approved -1 on a planned day with zero actuals. |
| `ecommerce_returns.cancellation_rate` | null | null | Keep; safe_divide retains the missing or zero denominator. |
| `ecommerce_sales.plan_variance_of_total_net_sales_excl_vat` | null | null | Keep; null without a plan, approved -1 on a planned day with zero actuals. |
| `ecommerce_sales.plan_variance_of_number_of_orders` | null | null | Keep; null without a plan, approved -1 on a planned day with zero actuals. |
| `ecommerce_site.cart_abandonment_rate` | null | 1 | Rewrite; no carts means null. |

The shared measures left unchanged are
`fct_ecommerce_high_level__order_line_profits.total_net_sales_with_cost_recorded_excl_vat`,
and `fct_orders_base__order_lines.total_net_sales_excl_vat`,
`total_new_customer_net_sales_excl_vat` and
`total_returning_customer_net_sales_excl_vat`. They subtract two sums.
All four answer null on the empty control. Both sums can be null, and the
additive guard preserves null in that case.
No second constant outside a divisor supplies a made-up rate.

Twelve more governed metrics depend on those additive definitions. All
twelve answer null on the empty control under 0.18.0 and stay unchanged:

| Governed metric | Why it stays |
|---|---|
| `ecommerce_customers.returning_customer_rate` | The ordering-customer denominator guards the count difference. |
| `ecommerce_marketing.marketing_efficiency_ratio` | The spend denominator guards the shared net-sales difference. |
| `ecommerce_marketing.acquisition_marketing_efficiency_ratio` | The acquisition-spend denominator guards the shared net-sales difference. |
| `ecommerce_profit.gross_margin_rate` | The net-sales denominator guards the explicitly defaulted profit. |
| `ecommerce_profit.expected_contribution_margin_rate` | The net-sales denominator guards the explicitly defaulted contribution. |
| `ecommerce_profit.average_expected_contribution_profit_per_order_excl_vat` | The order-count denominator guards the explicitly defaulted contribution. |
| `ecommerce_profit.share_of_net_sales_with_cost_recorded` | The net-sales denominator guards the shared differences. |
| `ecommerce_returns.expected_return_rate_value` | The net-sales denominator guards the shared difference. |
| `ecommerce_sales.total_net_sales_excl_vat` | Both empty sums in the shared difference remain null. |
| `ecommerce_sales.share_of_total_net_sales_excl_vat` | The all-member net-sales denominator guards the shared difference. |
| `ecommerce_sales.total_new_customer_net_sales_excl_vat` | Both empty sums in the shared difference remain null. |
| `ecommerce_sales.share_of_net_sales_from_returning_customers` | The net-sales denominator guards the shared differences. |

This correction supersedes the four cart-abandonment contexts in the
7 November grouped approval: their 278 null-to-1 answers return to null.
The active grouped expected_changes below therefore have 11 metrics across
146 contexts and 5,263 null-to-number changes. The 205 added numeric and
1,435 added null answers are unchanged. The 265 daily plan-variance
additions remain approved.
The remaining per-metric hashes and the 519-query selection stay pinned.

Both warehouses compare 1,878 scalar controls, four session-grain queries,
519 grouped selections and 343 standard queries per definition on the
same published sample data. All 114 other governed metrics are unchanged.
Cart abandonment has these measured corrections on each warehouse:

| Scope | Answers returning from 1 to null |
|---|---:|
| Plain forced-empty governed control | 1 |
| Session grain across the sample's 1,095 days | 9,363 |
| Grouped August, the exact members of the withdrawn approval | 278 |

The four August breakdowns are on
`fct_web_analytics_base__daily_sessions`. They restore 275 members under
`daily_sessions_sk` and one member each under `engaged_sessions`, `sessions`
and `sessions_with_add_to_cart`.

The 13,632 positive-cart session-grain answers agree within 1e-12 on
DuckDB and are exactly identical on Postgres. The requested algebraic
rewrite can change DuckDB floating-point serialization:

| Nonempty cart-abandonment scope | DuckDB exact numeric differences | Postgres exact numeric differences |
|---|---:|---:|
| Scalar August, including three arithmetic controls | 4 | 0 |
| Positive-cart session grain | 1,009 | 0 |
| Grouped August | 2,663 | 0 |
| Standard daily snapshot | 260 | 0 |

The maximum difference is 2e-16, below the probe's 1e-12 rate tolerance
and the existing 1e-6 semantic rate tolerance. Exact differences remain
in the evidence. These are rate serialization differences, with no money
answer changed. The empty governed rate multiplied by 1 also returns to
null. Its ad hoc +0 and -0 controls change from 1 to 0 under the accepted
additive rule. The two warehouses retain all 265 approved daily additions
exactly:

| Daily metric | Retained added answers |
|---|---:|
| `ecommerce_customers.plan_variance_of_number_of_new_customers` | 263 |
| `ecommerce_sales.plan_variance_of_total_net_sales_excl_vat` | 1 |
| `ecommerce_sales.plan_variance_of_number_of_orders` | 1 |

The corrected definitions preserve the full warning identity on both
warehouses: 21,258 observations, 7,789 warned pairs with the same pinned
SHA-256 above, 2,374 silent pairs and no unexplained cases. The fourteen
approved returning-customer count breakdowns remain the only warning delta.
The warned and silent pair identities also match across warehouses. One
inventory filter has the permitted `refused_grouping` explanation on
Postgres and `counterfactual_moved` on DuckDB; its flags are identical.

Evidence: `.metrics_book/state/i-8sdf/fix/`. The definition probe compares
both 0.18.0 definitions on the same published warehouse, captures every
session grain by year, the original scalar matrix, all 519 grouped selections
and the standard snapshots. It retains exact differences before any rate
comparison and checks empty denominators separately.

### Phase 8 expected_changes

History: no test compares with 0.14.2 since 16 December 2026 (above).

Measured on DuckDB with the same published sample marts before and after the
upgrade: 0.18.0 adds 265 daily metric answers that 0.14.2 omitted. Each added
answer is -1. No previously returned row changes. All 115 metric totals and
all 113 golden answers match. Martin accepted these changes on 7 November
2026 for the Phase 8 pull request.

Plan variance is `safe_divide(actual - plan, plan)`. A planned day with zero
actuals is -1, or 100% behind plan. Returning that day corrects the omission
in 0.14.2. The 265 changes are metric-day pairs, listed exactly below for
the pull request's `expected_changes`. The same list also records the approved
grouped August scope, counts and exact change hashes.

Evidence: `.metrics_book/state/anfra-upgrade/duckdb/before.json`,
`.metrics_book/state/anfra-upgrade/duckdb/after.json` and
`.metrics_book/state/anfra-upgrade/duckdb/changes.json`. The dated report is
`.metrics_book/state/i-9rl3/closed-period-changes.md`.

```yaml
expected_changes:
  - metric: ecommerce_customers.plan_variance_of_number_of_new_customers
    warehouses: [duckdb, postgres]
    grain: day
    added_days: 263
    before: no row
    after: -1
    reason: Planned day with zero actuals, 100% behind plan.
    dates:
      - "2025-01-01"
      - "2025-01-02"
      - "2025-01-05"
      - "2025-01-10"
      - "2025-01-15"
      - "2025-01-19"
      - "2025-01-24"
      - "2025-01-28"
      - "2025-01-30"
      - "2025-01-31"
      - "2025-02-01"
      - "2025-02-02"
      - "2025-02-07"
      - "2025-02-08"
      - "2025-02-12"
      - "2025-02-13"
      - "2025-02-14"
      - "2025-02-17"
      - "2025-02-19"
      - "2025-02-20"
      - "2025-02-24"
      - "2025-02-26"
      - "2025-03-04"
      - "2025-03-05"
      - "2025-03-06"
      - "2025-03-07"
      - "2025-03-13"
      - "2025-03-14"
      - "2025-03-16"
      - "2025-03-17"
      - "2025-03-18"
      - "2025-03-19"
      - "2025-03-20"
      - "2025-03-21"
      - "2025-03-22"
      - "2025-03-24"
      - "2025-03-26"
      - "2025-03-27"
      - "2025-03-30"
      - "2025-04-08"
      - "2025-04-11"
      - "2025-04-16"
      - "2025-04-18"
      - "2025-04-19"
      - "2025-04-20"
      - "2025-04-24"
      - "2025-04-29"
      - "2025-05-03"
      - "2025-05-05"
      - "2025-05-06"
      - "2025-05-12"
      - "2025-05-13"
      - "2025-05-21"
      - "2025-05-29"
      - "2025-05-30"
      - "2025-06-02"
      - "2025-06-03"
      - "2025-06-04"
      - "2025-06-05"
      - "2025-06-06"
      - "2025-06-07"
      - "2025-06-08"
      - "2025-06-11"
      - "2025-06-14"
      - "2025-06-15"
      - "2025-06-18"
      - "2025-06-24"
      - "2025-06-25"
      - "2025-06-27"
      - "2025-06-28"
      - "2025-06-29"
      - "2025-07-02"
      - "2025-07-03"
      - "2025-07-04"
      - "2025-07-05"
      - "2025-07-06"
      - "2025-07-07"
      - "2025-07-08"
      - "2025-07-09"
      - "2025-07-10"
      - "2025-07-15"
      - "2025-07-16"
      - "2025-07-17"
      - "2025-07-18"
      - "2025-07-19"
      - "2025-07-20"
      - "2025-07-21"
      - "2025-07-22"
      - "2025-07-23"
      - "2025-07-24"
      - "2025-07-25"
      - "2025-07-28"
      - "2025-08-06"
      - "2025-08-07"
      - "2025-08-08"
      - "2025-08-12"
      - "2025-08-15"
      - "2025-08-16"
      - "2025-08-22"
      - "2025-08-25"
      - "2025-08-26"
      - "2025-08-28"
      - "2025-09-01"
      - "2025-09-05"
      - "2025-09-06"
      - "2025-09-10"
      - "2025-09-11"
      - "2025-09-14"
      - "2025-09-17"
      - "2025-10-12"
      - "2025-10-13"
      - "2025-10-16"
      - "2025-10-17"
      - "2025-10-20"
      - "2025-10-31"
      - "2025-11-01"
      - "2025-11-07"
      - "2025-11-08"
      - "2025-11-09"
      - "2025-11-20"
      - "2025-11-23"
      - "2025-11-24"
      - "2025-11-25"
      - "2025-11-29"
      - "2025-12-01"
      - "2025-12-05"
      - "2025-12-06"
      - "2025-12-12"
      - "2025-12-14"
      - "2025-12-16"
      - "2025-12-17"
      - "2025-12-21"
      - "2025-12-27"
      - "2025-12-30"
      - "2025-12-31"
      - "2026-01-01"
      - "2026-01-11"
      - "2026-01-21"
      - "2026-01-27"
      - "2026-01-29"
      - "2026-01-30"
      - "2026-01-31"
      - "2026-02-01"
      - "2026-02-02"
      - "2026-02-03"
      - "2026-02-05"
      - "2026-02-07"
      - "2026-02-09"
      - "2026-02-11"
      - "2026-02-12"
      - "2026-02-15"
      - "2026-02-19"
      - "2026-02-22"
      - "2026-02-23"
      - "2026-02-24"
      - "2026-02-25"
      - "2026-02-26"
      - "2026-02-27"
      - "2026-02-28"
      - "2026-03-02"
      - "2026-03-06"
      - "2026-03-12"
      - "2026-03-14"
      - "2026-03-15"
      - "2026-03-27"
      - "2026-03-29"
      - "2026-03-30"
      - "2026-03-31"
      - "2026-04-01"
      - "2026-04-02"
      - "2026-04-06"
      - "2026-04-07"
      - "2026-04-08"
      - "2026-04-09"
      - "2026-04-10"
      - "2026-04-11"
      - "2026-04-22"
      - "2026-04-24"
      - "2026-04-27"
      - "2026-04-28"
      - "2026-05-02"
      - "2026-05-03"
      - "2026-05-07"
      - "2026-05-10"
      - "2026-05-11"
      - "2026-05-12"
      - "2026-05-13"
      - "2026-05-14"
      - "2026-05-15"
      - "2026-05-16"
      - "2026-05-18"
      - "2026-05-20"
      - "2026-05-26"
      - "2026-05-27"
      - "2026-05-28"
      - "2026-05-29"
      - "2026-05-30"
      - "2026-05-31"
      - "2026-06-05"
      - "2026-06-08"
      - "2026-06-14"
      - "2026-06-15"
      - "2026-06-16"
      - "2026-06-17"
      - "2026-06-18"
      - "2026-06-19"
      - "2026-06-20"
      - "2026-06-21"
      - "2026-06-22"
      - "2026-06-23"
      - "2026-06-24"
      - "2026-06-26"
      - "2026-06-27"
      - "2026-06-29"
      - "2026-07-05"
      - "2026-07-06"
      - "2026-07-07"
      - "2026-07-08"
      - "2026-07-09"
      - "2026-07-10"
      - "2026-07-14"
      - "2026-07-16"
      - "2026-07-22"
      - "2026-07-24"
      - "2026-07-25"
      - "2026-07-28"
      - "2026-08-04"
      - "2026-08-10"
      - "2026-08-12"
      - "2026-08-18"
      - "2026-08-22"
      - "2026-08-23"
      - "2026-08-24"
      - "2026-08-31"
      - "2026-09-08"
      - "2026-09-09"
      - "2026-09-10"
      - "2026-09-11"
      - "2026-09-12"
      - "2026-09-13"
      - "2026-09-14"
      - "2026-09-15"
      - "2026-09-17"
      - "2026-09-18"
      - "2026-09-19"
      - "2026-09-20"
      - "2026-09-22"
      - "2026-09-23"
      - "2026-09-24"
      - "2026-09-27"
      - "2026-09-30"
      - "2026-10-01"
      - "2026-10-02"
      - "2026-10-03"
      - "2026-10-04"
      - "2026-10-08"
      - "2026-10-10"
      - "2026-10-12"
      - "2026-10-13"
      - "2026-10-14"
      - "2026-10-15"
      - "2026-10-23"
      - "2026-10-24"
  - metric: ecommerce_sales.plan_variance_of_number_of_orders
    warehouses: [duckdb, postgres]
    grain: day
    added_days: 1
    before: no row
    after: -1
    reason: Planned day with zero actuals, 100% behind plan.
    dates:
      - "2025-06-27"
  - metric: ecommerce_sales.plan_variance_of_total_net_sales_excl_vat
    warehouses: [duckdb, postgres]
    grain: day
    added_days: 1
    before: no row
    after: -1
    reason: Planned day with zero actuals, 100% behind plan.
    dates:
      - "2025-06-27"
  - metric: ecommerce_customers.average_number_of_orders_per_customer
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 11
    null_to_number: 0
    added_numeric_rows: 0
    added_null_rows: 205
    after: null
    changes_sha256: ea9850e1454c4c88f18e72f1caf4b064f95be4519d4e642e86dc050f7e09c65a
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_customers.median_days_to_second_order
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 11
    null_to_number: 0
    added_numeric_rows: 0
    added_null_rows: 205
    after: null
    changes_sha256: ea9850e1454c4c88f18e72f1caf4b064f95be4519d4e642e86dc050f7e09c65a
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_customers.number_of_new_customers
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 11
    null_to_number: 0
    added_numeric_rows: 0
    added_null_rows: 205
    after: null
    changes_sha256: ea9850e1454c4c88f18e72f1caf4b064f95be4519d4e642e86dc050f7e09c65a
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_customers.number_of_ordering_customers
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 11
    null_to_number: 0
    added_numeric_rows: 0
    added_null_rows: 205
    after: null
    changes_sha256: ea9850e1454c4c88f18e72f1caf4b064f95be4519d4e642e86dc050f7e09c65a
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_customers.number_of_returning_customers
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 17
    null_to_number: 1820
    added_numeric_rows: 205
    added_null_rows: 0
    after: 0
    changes_sha256: 845616b2151631a7d70b172b2cfab56bb77242c92ec27c1071a78d4afcd5a819
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_customers.plan_variance_of_number_of_new_customers
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 22
    null_to_number: 3394
    added_numeric_rows: 0
    added_null_rows: 0
    after: -1
    changes_sha256: 52714b22d00d03ebd68827df10229bdbeada448cc67b1806463fb80ba12b9fb4
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_customers.repeat_purchase_rate_within_365_days
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 11
    null_to_number: 0
    added_numeric_rows: 0
    added_null_rows: 205
    after: null
    changes_sha256: ea9850e1454c4c88f18e72f1caf4b064f95be4519d4e642e86dc050f7e09c65a
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_customers.repeat_purchase_rate_within_90_days
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 11
    null_to_number: 0
    added_numeric_rows: 0
    added_null_rows: 205
    after: null
    changes_sha256: ea9850e1454c4c88f18e72f1caf4b064f95be4519d4e642e86dc050f7e09c65a
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_customers.returning_customer_rate
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 11
    null_to_number: 0
    added_numeric_rows: 0
    added_null_rows: 205
    after: null
    changes_sha256: ea9850e1454c4c88f18e72f1caf4b064f95be4519d4e642e86dc050f7e09c65a
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_marketing.plan_variance_of_total_marketing_spend_excl_vat
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 7
    null_to_number: 9
    added_numeric_rows: 0
    added_null_rows: 0
    after: -1
    changes_sha256: e124731622131d02979319e153921cb36eae7bc62f702e00a88cce6961a3ba7b
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
  - metric: ecommerce_sales.plan_variance_of_total_net_sales_excl_vat
    warehouses: [duckdb, postgres]
    grain: grouped
    period: "2026-08"
    changed_contexts: 23
    null_to_number: 40
    added_numeric_rows: 0
    added_null_rows: 0
    after: -1
    changes_sha256: 46683f0d9a108300654718fc184b629e2810d976bd7c3aade44eefb416e634a1
    reason: A count over no rows is zero; dependent metrics and retained members follow.
    evidence: .metrics_book/state/i-9rl3/grouped-probe/changes.json
grouped_scope:
  period: "2026-08"
  queries: 519
  queries_sha256: 09759e7a5a9c61757503c36a4fad420bca6416fdcfe2f099e29283343f9674a7
  fixture: stack/e2e/anfra_grouped_queries.json
```

The Postgres comparison on the same sample contract adds the same 265
metric-day pairs, serialized as `-1.000000000`, exactly decimal -1. No
previously returned row or field changes. All 115 totals and 113 golden
answers match. Evidence is in
`.metrics_book/state/anfra-upgrade/postgres/{before,after,changes}.json`;
`.metrics_book/state/i-9rl3/closed-period-postgres-changes.md` lists every
answer. The first matcher refused the decimal serialization; compare only
the approved additions as exact decimals, while requiring every existing
row to match exactly. Any other change still requires a separate decision.

## Earlier probe

**Keep the Parquet hand-off.** Every criterion of the spec's "What the probe
must prove first" passed on anfra 0.14.2. Two findings change how the duckdb
warehouse serves: anfra reads a DuckDB catalog from a read-only mount only when
its path asks for read-only access, and it reads `.anfra/data_sources.yml`
again on every request.

Probed 2026-11-01 by `stack/probe/run_probe.py` at scale 0.2, on Docker
Desktop for macOS with anfra held to 2 CPUs and 2 GB; evidence in
`anfra/probe.json`, raw core answers in `anfra/answers/`. Holds until the next
anfra bump, which reruns the probe.

**0.14.2 answers as 0.13.3 did.** Both images ran the probe on the same data on
2026-11-01, and every recorded answer matches but `core.search`, which gains
`relations`, `limit` and `offset` and now returns at most 50 entities unless
asked. No api code calls `engine.search`. The numbers differ from the earlier
commit because the sample data grew, not because anfra changed.

**anfra's errors reach the caller, redacted (2026-12-06, replaces hiding
them).** The maintainer's reason: "We should never hide errors otherwise the
agent will not know how to solve it." `stack/compose.yml` sets
`ANFRA_HIDE_ERROR_CAUSES=0`, and the api passes anfra's `message`, `code`,
`diagnostics` (line and column of an AQL error) and `violations` (the input
refused) to REST, MCP, the CLI and the SPA as `detail` on the refusal. One
function, `apps/api/src/semantic/engine-errors.ts`, redacts it first: absolute
paths, IPv4 and IPv6 addresses, host:port, ports, database users, roles and
database names, connection strings, the names and values of secrets
(`secrets.yml` and any `*_SECRET`, `*_PASSWORD`, `*_TOKEN`, `*_KEY`, `*_URL`
variable), row-rule values the api added, and on `query_failed` every quoted
value the caller did not send, so a stored value from a masked column or
another person's rows is never quoted back. `engine-errors_security_test.ts`
proves each rule on anfra 0.24.0's own error texts. anfra's log is unchanged
and still holds whole causes (threat model B3). Before this, the api dropped
`message` and `ANFRA_HIDE_ERROR_CAUSES=1` was set: measured on 0.14.2 on
2026-11-01, `query_failed` kept a data file's full path and a line of SQL with
it set. This stops being right when a new anfra error quotes a kind of
infrastructure or data the redaction does not name: add the rule and its
captured text to the test first.

## The criteria

| Criterion | Result |
|---|---|
| `select version()` names the DuckDB in anfra's query runner, and it opens a views-only file DuckDB 1.5.6 wrote | Pass. DuckDB v1.5.6, since anfra 0.25.1. The file of views has storage version 64, the default of 1.5.6; anfra counts the same 16,975 orders the build loaded. The file of tables is written for 1.5.0 (`serve_storage.md`), so an anfra on an older DuckDB cannot open it. |
| A view over a Parquet file not yet written can be created, or an empty file with the model's columns stands in | Pass, through the empty file. DuckDB 1.5.6 refuses the view: "No files found that match the pattern". Over an empty file it answers 0 rows, and 1,095 once a run with the rows is current. A run without the file fails the query with the same message. |
| Queries see new data after the `current` switch, with no restart | Pass. A run with every amount doubled showed on the first query after the switch, with anfra's start time unchanged. |
| `core.lineage`, `core.search` and `core.show` answers recorded | Pass, in `anfra/answers/`, with `core.query`, `core.validate` and `core.status`. Search answered with no `core.ingest` first. `core.validate.broken.json` is the answer for a repo with one metric missing its label and one over a column the model lacks: a compile error in `diagnostics`, an `aql-typecheck` error in `reports`. |
| Total net sales by month under 500 ms at scale 1 | Pass. At 84,875 orders (scale 0.2 repeated five times, scale 1's count): p50 87.2 ms, p95 113.5 ms over 20 queries. At scale 0.2: p50 98.1 ms, p95 140.0 ms. These were the 2026-11-01 probe's measurements, taken with the Mac's load average near 47; 0.13.3 at 84,875 orders in the same hour: p50 32.7 ms, p95 58.5 ms. The load moved between the runs, so this is no clean comparison. |

## What the design must change

**anfra opens the file read-write and holds it.** With `path` alone,
canal-query keeps `serve.duckdb` open read-write under a write lock after the
query has answered, so no other process can open it, not even to read. On a
read-only mount, as compose mounts both serving state and marts, every
query fails with "get connection: initialize driver: internal error".

**Current path: `path: /data/marts/<run>/.serve/serve.duckdb?access_mode=read_only`,
or `/data/anfra_config/serve-<run>.duckdb?access_mode=read_only` while a run's
tables cannot be served or are not written yet.** canal-query
hands `path` to DuckDB as a DSN, so DuckDB opens the file read-only, under a
read lock: it works on a read-only mount, and other processes can still read
the file but not write it. Tried by hand, and not recorded by the probe:
`access_mode` or `read_only` as a `connection` key or a `settings` key failed. The duckdb warehouse's
switch writes this path. The 2026-11-03 design in `runner.md`
replaces the former shared catalog with a worker-owned catalog per run; its
manifest rename changes the connection pool key. The old `current`-switch
probe below records historical behavior, not the concurrent-publish guarantee.

**Where anfra reads its data sources.** Always `<working directory>/.anfra/data_sources.yml`:
`anfra serve` takes the repo from its working directory (`cmd/anfra/host.go`)
and the folder name is fixed (`internal/repo/repo.go`). No flag of `anfra` or
`anfra serve` and no environment variable in `docs/usage/configs.md` moves it.
The file may be a symlink: the probe's links into a volume of its own. anfra
reads it again on every request: with the file moved away, the next query
failed with "no data source manifest". So the file must stay in place while
anfra runs, and a tmpfs volume that empties when `serve_init` exits breaks
every query after start, not only the start.

**Settings from the environment.** Up to 0.24.0 anfra did not expand
variables in the file: with `password: ${PROBE_PG_PASSWORD}` the login failed,
though the variable was set, and postgres refused the literal text as a
password. From 0.25.0 it does: the same reference logs in
(`expands_variables`), and anfra reads any `${VAR}` in any value from its own
environment, or from `.env` at the repo's root
([upstream design](https://github.com/holistics/anfra/blob/v0.25.0/docs/designs/data-sources-env.md)). But a `postgresql` source with no `password` logged in with
`PGPASSWORD` from anfra's environment. Other libpq variables were not tried.
The worker and serve_init write the data-source manifest in the protected
config volume; the project's anfra image contains only a link to it. On DuckDB
it contains a per-run catalog path and no secret. On Postgres it can leave
out the password, which the anfra container then gets as `PGPASSWORD`.

For `apps/api/src/semantic/types.ts`: `core.query` answers numbers as strings
with every digit and dates as `"2024-10-01"`, and its `arrow_type` carries
`type`, `label`, `bit_width`, `precision`, `scale` and `unit`
(`anfra/answers/core.query.json`), of which the OpenAPI omits `precision` and
`unit`.

## Render the reader credential on anfra's private tmpfs

Martin approved this one exception to rule 12 on 4 November 2026.
Up to 0.24.0 anfra read connection values from `data_sources.yml` without
expanding variables, so the reader JSON or private key had to be in that file.
0.25.0 expands `${VAR}`, so the renderer can give way to references; until
that change lands, it still renders the value.
The shared config volume holds a template, key and environment name, and a
symlink to `/run/anfra_credentials/data_sources.yml`, never the credential value.
anfra's entrypoint renders that file atomically with mode 0600 on its private
tmpfs, then unsets the variable before starting anfra and its sidecars.
Image builds package the same template, marker and link under `/repo/.anfra`.
The renderer uses that marker when the shared marker is absent.
Without either marker, it scrubs credential controls and executes the command.
This exception ends when anfra expands environment variables for these keys.
anfra 0.25.0 does (8 December 2026), so the exception now ends with the change
that writes `${WAREHOUSE_<NAME>_READER_...}` references instead of rendering
the value. Until then the renderer refuses a credential holding `${`, which
0.25.0 would otherwise read as a reference.
Recheck the sidecar override grammar and default-credential names on every anfra pin bump.
An offline validate and query compile do not prove a real warehouse login.

The marker may select only a `WAREHOUSE_<NAME>_READER_CREDENTIALS_JSON` or
`WAREHOUSE_<NAME>_READER_PRIVATE_KEY` variable paired with its credential key.
Both reader patterns are removed before every child, even without a marker.
The escaped YAML scalar preserves CRLF and trailing newlines without treating
CR, NEL, LS or PS as YAML structure. Refusals never quote unvalidated metadata.
A connection change is not re-rendered until anfra restarts.

Sops decrypts anfra's own file inside its container using its built-in names
manifest. Under env and Infisical, the launcher must inject the container's
environment, just as it does for `PGPASSWORD`. Anfra cannot fetch Infisical on
its internal networks. A host-only provider wrapper around Compose does not
forward undeclared variables. No production launcher for that path is implemented
here. A cloud warehouse start under Infisical or env is refused because no
launcher injects the value. Both reader names are in anfra's core manifest;
base Compose forwards none.

The pinned image includes Perl and its core Fcntl module. The renderer opens
metadata in taint mode, ignoring Perl startup controls, with O_NOFOLLOW and
O_NONBLOCK, then checks that same descriptor with
fstat before copying at most 64 KiB. Symlinks and non-regular descriptors refuse,
including a FIFO with buffered data. The private snapshot is checked against the
fixed grammar before use. Plain scalars accept the schema's connection setting
characters, including colons, dollar signs, plus signs and leading hyphens.
Block and flow indicators and a plain scalar ending in a colon still refuse.
Concurrent edits can change source bytes during copying;
the reader whitelist and template grammar apply to the completed snapshot.

An older managed Compose fails `mb check` with "differs in services.anfra".
There is no `mb upgrade` command at this commit.

## A sidecar that died, 11 December 2026

One signed-in reader could take serving down. A burst of queries whose answer
was wide inside DuckDB (an ad-hoc AQL dimension that is a 73,000-byte literal,
on a fact table of about 21,000 rows) left anfra answering `503
sidecar_unavailable` to every later query, a 10-row one too, until the
container was restarted. It also happened at the api's default of two query
slots. The api's own handling is sound: a capped read aborts its anfra request
in `withAnfraResponse`'s `finally`, and every burst call ended as a refusal.

Measured on the Linux test host with anfra 0.25.1 in a 2 GiB, 2 CPU
container, the same as the stack's:

- `anfra-canal`'s `canal-query` worker builds the whole result before it pages
  it. One such query took it to about 1.4 GB of resident memory, whether the
  request asked for 5 rows or all; the next took it past the container's
  limit. The cgroup counted `oom_kill 1`; only the worker died, so the
  container, anfra's host and `anfra-node` kept running and Docker saw nothing
  to restart.
- anfra's host never starts a sidecar again. `anfra status` then fails and
  every query answers `503 sidecar_unavailable` ("canal-query is not
  responding", connection refused on its socket). anfra has no command to
  restart one.
- A `page_size` on a streamed request is honoured (5 rows came back), and 50,000
  is refused with 400, but neither bounds what the worker builds.
- DuckDB's `memory_limit` set through the served data source's `path` made a
  single such query fail cleanly (a 422 `query_failed`), and four at once
  still had the worker killed, because the worker's own copy of a result is
  outside DuckDB's limit. So it does not bound an answer. The core sets it
  since 14 December 2026 for another reason: anfra keeps old runs open, and
  each would take 80% of the container (`serve_storage.md`, "Memory and scratch
  disk").
- 28 concurrent queries with answers of about 7 MiB are fine.

What the core does:

1. `admit` in `semantic/engine.ts` refuses a `/core.query` whose AQL carries a
   quoted run over 4096 bytes (`semantic/aql-literals.ts`), before any request
   leaves for anfra. The caller gets 400 `invalid_limit` with the field `aql`,
   the measured bytes, the rule and a suggestion. The api cannot know a row
   count, so this is a tripwire on the one amplifier a caller writes into the
   text, not a bound on every answer: 4 KiB over a 21,000-row table is about
   86 MB in the worker, over the answer cap and well under the container.
   The same check refuses all quoted runs of one query together over 16 KiB
   (`concat` joins them) and any call to `lpad`, `rpad`, `repeat` or `space`,
   whose width the text does not bound (`7.3e4`, `0x11D28`, `2 * 40000` and
   nested calls all spell one). No template or example calls them.

   The text is read every way a reader could read it, and the widest reading
   counts: `//` comments are skipped (AQL has them) and end at a line feed or
   at any line break, `/* */` ones are skipped flat, nested or not at all,
   `--` and `#` comments likewise, a quote is escaped by a backslash or
   written twice or not. A text that fits in 4096 bytes is not read at all,
   since it cannot hold a wider constant; a typical query is read once. So a quote
   mark in a comment cannot turn a long literal's body into text outside any
   run. The price is that a long AQL text with an apostrophe in a comment can
   be refused by mistake; no template writes one. The pad functions are looked
   for in the raw text, quoted or not, with a quote mark or a comment between
   the name and its parenthesis, so a value that holds `repeat (` is refused
   too. The walk past a name is bounded (1,000 characters, 8 names), and a
   used-up window counts as a hit, and more than 8 names are refused
   outright. The scan runs on the event loop every reader shares, so it has a
   step budget: readings times characters, at most 100,000 (25 to 65 ns a
   step, so about 6 ms). A text with no comment or escape feature has one
   reading and may use the REST route's 100,000 characters; every feature at
   once makes up to 96 readings and about 1,000 characters. A text over the
   budget is refused unread, with the steps it would have cost. The step count is the test, not a clock.

   The query text is not the only raw AQL in a request. The structured
   `input` carries conditions whose `expr` is AQL, and filter, sort and
   drill names anfra may read as expressions. `admit()` scans each of them
   with the same rules, after the input's shape is checked and before anfra
   is called, all fields of one request under one step budget, and the
   refusal names the field (`input.conditions[0].expr`). A filter's `values`
   are data anfra compares with, so they are not read as AQL: a value may
   hold quotes or the word "space". The one value the api itself moves into a
   condition ("One picked value goes to anfra as a condition") is scanned, and
   stays a filter where the scan would refuse it. `/core.query.compile` is not scanned: it
   builds SQL and never runs it. A field added to the input schema is read
   too, because the test lists every string field.

   Not covered, bounded only by the answer caps, the query slots and the
   restart: `concat` of a caller's own dimension with itself, level on level
   (a 4 KiB constant widens fourfold a level); other functions whose width
   comes from an argument, such as `printf` and `format`, left alone because
   `format` is a legitimate date function; dollar-quoted strings and calls written without a parenthesis; and a table with so many rows that
   a short constant still adds up. A list of the functions a caller may use
   would close the first two, and is the better design if AQL grows one.
2. The anfra health check restarts a sidecar nobody can repair. It runs every
   5 seconds. After anfra has answered once, failed checks in a row add up,
   and at 12 the check sends SIGTERM to PID 1. `restart: unless-stopped` then
   starts anfra again with its sidecars. A good check clears the count. An
   anfra still running 5 seconds after TERM is killed with SIGKILL: anfra ends
   its answers in flight on TERM, and under traffic that stop took 25 seconds
   and more, during which no new query could compile. A failure before the
   first answer never stops it, so a slow start is not cut short. A check that
   hangs past its 10 second timeout is not counted, and the Railway target has
   no health check, so neither of those recovers by itself.

   A failed check counts by what `anfra status --json` says:

   | `server.state` | What anfra 0.28.0 says it for | Counts | Checks until the stop |
   | --- | --- | --- | --- |
   | `degraded` | the server answers and a sidecar does not, such as a killed one | 3 | 4, about 20 seconds |
   | anything else, such as `not_running` | the server missed the 500 ms its `/health` gets, or is gone | 1 | 12, about a minute |

   The weighting is there because a missed `/health` does not say anfra is
   broken. A healthy anfra starved of CPU, as during a build on a 2 CPU host,
   can miss it several times in a row. Stopping it after 20 seconds would end
   every answer in flight for nothing. A dead sidecar never comes back, so
   waiting longer for it only lengthens the outage. A stopped sidecar is not
   `degraded`: `anfra status` then hangs, and the check is not counted.

   Until 22 December 2026 the check ran every 15 seconds and sent only TERM. In
   a measurement that day at the 8 GiB host's size, an ordinary CSV export of
   50,000 rows, during a full chain, ran anfra out of memory four times in 14
   minutes. No wide literal and no abusive query was needed. Exports failed for
   65 to 86 seconds until anfra was back (the fourth outage was still on when
   the chain ended), and passed again in between (#962). With the current check,
   anfra compiled again 23 to 28 seconds after a sidecar was killed under
   traffic, in three runs each for `anfra-canal` and `anfra-node`. A server
   that stopped answering altogether was killed and started again after 72 to
   76 seconds (`semantic/engine-oversized.test.ts`). That is a test on a small fixture, not
   a repeat of the 8 GiB run.

   This shortens each outage and prevents none. The next large export can kill
   anfra again, and while anfra restarts, reads that need it fail too.
   Preventing the kill is open in #962.

   Measured on the Linux test host on 12 December 2026, with the host at load
   5 to 14: a busy or starved anfra still passes the check. At 0.25 CPU,
   throttled in over 90% of its periods, with six readers each asking for a
   21 MB answer, `anfra status` answered in 2 to 4.5 seconds, and with 24
   such readers on 2 CPUs for 80 seconds in under a second. It failed only
   when the worker was dead (`canal-query ... connection refused`), the case
   it exists for. The memory is what a busy anfra can run out of: 24 readers
   asking for 21 MB answers took the container to 2.13 GB of its 2 GiB limit
   and 36 got the worker killed, so a test load of that size is a worker
   nobody sized, not a busy one. Each api process sends at most six queries at
   once to anfra with one process (two readers' worth of the three lanes of a
   page read), and about two to each of three or more processes (three each
   with two). Six 21 MB answers on a 2 GiB worker peaked at about 1 GB. The
   widest answer the api admits, a 4 KiB constant, is the test of
   `engine-oversized.test.ts` that reaches anfra and is refused at the answer
   cap without killing the worker. So a restart by this check follows a dead
   sidecar, such as an out-of-memory kill, or about a minute without an answer.

This record stops being right when a pinned anfra restarts a dead sidecar
itself, or builds a result in a bounded way: then the health check's kill and
the literal cap can go. The upstream report is in the pull request.
