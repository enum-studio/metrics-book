# Upgrade anfra to 0.26.0

The image moves from 0.25.1 to 0.26.0, for core 0.5.16. No number moves: the
compiler writes the same SQL, byte for byte, for every sample query we compared.
None of 0.26.0's new switches is turned on: two would stop the one-compile
path, and the Rust engine gets its own change. The same day anfra's maintainers
answered two of our issues, and this record says what we do with each answer.

The SDK followed a day later (see "The SDK and its cross-filters").

This record stops being right when a pin changes the compiler, when the core
sets `ANFRA_RESTRICT_TO` or the Rust engine, or when anfra ships its worker
pool.

## Upstream and image evidence

[0.26.0](https://github.com/holistics/anfra/releases/tag/v0.26.0) was published
on 15 December 2026, commit `1bade5efe5f3185de0ee7e53dc0176bc66aa3364`.
`docker buildx imagetools inspect ghcr.io/holistics/anfra:0.26.0` returned the
multi-platform index
`sha256:cff3e481e5af45c44f47a4e55dd6fd0fdf020667e0968b9ba5f4d049cb5557e5`.
Between the tags anfra changed 132 files in 28 commits. anfra-node, the
compiler, moved from v0.20.0 to v0.21.0. anfra-canal, which runs the SQL, stays
at v1.2.0. The Dockerfile did not change.

What `api/openapi.yaml` changes. No operation is added or removed:

| Change | What the core does |
| --- | --- |
| `sql` is optional in compile and query answers | A host may strip it; anfra itself always sends it. The parsers still require it, so an answer without SQL is refused, not served unproved |
| A column may carry `transform`, the grain of a date | The api answers it, except under row rules or a mask (see "A picked month without a date drill") |
| A request may carry `call_origin` | The api never sends it: its allowlist names every key |
| A dataset may carry `permissions` | anfra never sets it; a host does. The api decides access through Cerbos |
| A filter may be `{ or: [...] }` | The api accepts it too, since the SDK's cross-filters send it (see "The SDK and its cross-filters") |

## The maintainers' advice, checked

### Relative dates: `seeds.referenceTime` is already in use

The api sends it to compile tomorrow's queries before 00:00 UTC
(`apps/api/src/services/compile-ahead.ts`). It chooses the day a period such as
`last 30 days` counts from. It does not keep the period out of the SQL: anfra
still writes two literal dates, so a relative query still needs one compile per
UTC day. A query with fixed dates is already kept on every day. There is
nothing more to gain, so nothing changes.

### Compile, inspect, then run: already built

The api sends anfra the SQL it compiled and proved
([the design](../../specs/2026-12-13-run-compiled-sql.md)). Pages, reports,
MCP, CSV, metric values and alerts share that one path. A sync reads the marts
and never calls anfra.

On 15 December we compiled 1,721 sample queries on 0.26.0: every template
metric in every dataset, in total, by day, by month over the last 30 days and
by up to six text fields, plus the 119 golden queries. We then applied the
checks on the SQL that decide whether it may run as it is:

| Result | Queries |
| --- | --- |
| Refused by anfra, the same six on 0.25.1 | 6 |
| Compiled once | 1,712 |
| Compiled twice | 3 |

The three keep the second compile on purpose:
- Two break down by a field with no name of its own. anfra gives the column
  another name in the SQL than in its description, and masking needs the two
  to agree. Naming the field in the query (`country: dim.country_code`)
  avoids it.
- One holds a time of day, from `relative_period` with an interval. Such a
  bound can move within the day.

This counts the SQL checks only. Three other cases also compile again: a query
with a `limit:` directive, a request that spans midnight UTC, and a reader with
row rules whose SQL was compiled by another api process. None of these is worth
loosening a proof for.

### Several processes: no further

The maintainers advise against running the compiler processes ourselves and ask
us to wait for their worker pool, due in December. We do not run anfra-node
ourselves: we run whole `anfra serve` replicas. Still, we add nothing to it.
[What goes when the pool ships](../anfra.md#what-goes-when-the-worker-pool-ships)
is written down.

### `unique()` with two equally short paths: the check says the same

The maintainers call it ambiguous. Naming the metric's own joins does not
choose; `relationship(..., false)` on the other fact's join does.
`mb check` already warns (`semantic.unique_source_other_fact`) and suggests
exactly that, and `mb help aql` now names their answer. The template and the
example have no ambiguous metric: the check reports 0 findings on both.

## The new switches

| Switch | Decision |
| --- | --- |
| `--restrict-to=using-datasets` (`--only-governed-queries` in the notes) | Off. It refuses every `lang: "sql"` query. The api runs the SQL it proved that way, so its reads would fail. It also refuses a query under a rule that reads a user attribute |
| `--restrict-to=using-data-app-datasets` | Off, for the same reason. It also reads data apps, and the core runs anfra with `--no-apps` |
| Dataset `permissions` in the app descriptor | Not used. They are hints for an app, not a check |
| `AppDeclarationReader.Read` takes datasets | Does not reach us: it is for hosts that embed anfra in Go |
| The Rust engine, `ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust` | Off in this change. See below |

Most of what the restrictions give, the api already holds. Only the api reaches
anfra, it refuses SQL from a caller, and the one SQL path runs only what anfra
compiled for that request (`AGENTS.md`, rule 4). One difference remains: anfra
would refuse every passthrough function from a caller. The api refuses them all
under row rules and masked tags, and otherwise allows a short list of native
functions that read nothing but their arguments. If anfra one day accepts SQL by the digest of its own
compile, the restriction and the one-compile path fit together, and it should
be turned on.

## Compile time

Measured on the Linux test host on 15 December 2026: one anfra per setup, 2
CPUs and 4 GiB each, the template's semantic files, compiler v2, the query cache
off. Median of 12 calls, or of 5 cold starts, in milliseconds. The host was
shared, at load 2 to 4, so read the differences as rough.

| Compile | 0.25.1 | 0.26.0 | 0.26.0 with Rust |
| --- | ---: | ---: | ---: |
| First after a start, sales dataset | 1,433 | 1,565 | 202 |
| Then the first on the widest dataset | 391 | 382 | 72 |
| 1 measure by 2 fields | 38 | 35 | 24 |
| 8 measures by 2 fields | 61 | 56 | 52 |
| 8 measures by 2 fields, widest dataset | 79 | 87 | 57 |
| Three at once, 8 measures, widest dataset | 207 | 169 | 111 |
| Memory after the run | 634 MiB | 642 MiB | 468 MiB |

0.26.0 without Rust is as fast as 0.25.1: the differences go both ways. With
Rust, the first compile after a start is more than seven times faster, and the
warm ones in this table take 7 to 34 percent less time than on 0.26.0 without
it.

## The Rust engine: its own change

It is opt-in upstream, and on 15 December the maintainers still wrote that the
Rust compiler has to wait a little. It also needs a change to our image.
anfra-node unpacks a native library into its temp folder at start and loads it
from there. Our `/tmp` is mounted `noexec`, so every compile then fails with
500 "Rust AML compiler unavailable", with no fallback.

Allowing execution in `/tmp` would weaken the container. We proved another way:
bake the library into the image in a read-only folder and point
`ANFRA_NODE_ENV_TMPDIR` at it. `/tmp` stays `noexec`. anfra-node accepts the
folder only when its own user owns it with mode 0500; a root-owned one fails.
All 1,721 queries gave the same SQL with Rust.

It was turned on in its own change on 16 December
([anfra.md](../anfra.md#the-rust-engine-is-on-16-december-2026)).

## The SDK and its cross-filters

`@holistics/anfra-sdk` 0.26.0 was published on 15 December at 12:36 UTC. The
release-age rule ([dependencies.md](../dependencies.md)) holds a package back for
a day. The maintainer approved taking this one version four hours early, on
16 December. Before that we checked that npm's signatures and the build
attestation verify, that anfra's release workflow built it from its `v0.26.0` tag
as it built 0.25.1, and that it brings no other new package and no install
script. The security reviewer rebuilt the SDK from that tag, and all the
published JavaScript matched but the version number. `pnpm-workspace.yaml` named
this exact version as an exception, because CI checks the lock too. The line went
once the version was a day old.

Until then SDK 0.25.1 ran against server 0.26.0. That skew was harmless: the api
uses only the SDK's types, and the report frame talks to our api, never to anfra.

**The SDK changes what a report sends.** When a reader picks rows that filters
by field cannot say, such as Denmark in January and Sweden in March, 0.25.1
sent one AQL condition. 0.26.0 sends an `or` filter, a group of filters per
picked row, because anfra now takes one. Every other pick is still a plain
filter.

**So the api takes it too.** `POST /api/v1/query` accepts `or` filters in
anfra's own shape and passes them on whole, so any client can use them, not
only a report. The condition was a way around what anfra could not say, and
it goes. anfra gives each value its column's type and quotes it, which the
condition left to the SDK. A person with row rules gains by it: a picked value
with a `$` was refused in a condition and is data in a filter. Every other pick
gave them the same answer in both forms (9 kinds, 16 December).

anfra 0.26.0 fails with an internal error on a value holding a U+2028 or U+2029
line separator, in any filter (holistics/anfra#230).

- **Every check reads inside the groups.** `fieldFilters` in
  `apps/api/src/semantic/query-input.ts` lists each filter with its place. The
  native function scan, the row rule scan, the long constant scan and the
  masking proof read them there.
- **The groups have a size.** At most 10,000 groups, filters and values together,
  counted before anything else reads them. On the 12-CPU test server anfra
  compiled 2,000 groups of two filters, the limit, in 5 seconds and 100 groups
  in 0.4. The slowest shape we found, 9,800 `is_null` filters, took 7 on a busier
  server. Five conditions of 100,000 characters, half of what the api takes,
  needed 14.
- **A row rule stays outside.** The api adds a person's rules as filters of
  their own beside the `or`, so a group can only narrow what the rules leave.
- **`matches` is refused under row rules**, in a group as in a condition. A
  person with row rules cannot pick months with a gap, on 0.26.0 as before.
- **Where a check knows a fixed shape, an `or` is not one.** Its SQL is not
  kept past the day, and a figure beside it keeps every policy tag, as beside a
  condition. An `or` over several fields answers with `warnings_not_checked`.

**A picked month without a date drill** (16 December 2026). When a report's
query groups by month in its own AQL, `field | month()`, the SDK reads the grain
from the column's `transform` and filters on the whole month a reader picks. The
api used to drop `transform`, so a pick filtered the other charts on the month's
first day: 944.6522 of 30,037.4791 in the sample data as it was before it was
anchored to the calendar, with no error. The api now
answers it, for a week, quarter and year too.

- **Strictly typed.** `date_trunc` with one of seven grains, year to minute.
  Any other kind or grain is left out of the column, never refused, and a pick
  on it filters on the bucket's first value, as before.
- **Not on a date by day.** It shows the date itself, so a picked day stays an
  `is` filter, which was always exact. With the grain it would turn into a
  `matches` filter, beside which masking no longer reads a metric limited to one
  value as that metric, so a reader with a masked tag could lose the figure. A
  column with a time of day keeps the grain: there a picked day used to filter on
  midnight alone.
- **Never on a masked column.** Another grain than the mask's does not fit the
  value, and a mask should not be read through one.
- **Never in an answer row rules limited.** Once the SDK knows the grain it
  sends `matches`, which row rules refuse. That would refuse some picks that are
  right today, such as a month of a field that already holds each month's first
  day. The request's own row rules decide it, after the kept answer is read, so a
  kept answer gives neither reader the other's columns.
- **SQL and answers kept by an older api are not read.** They hold no
  `transform`, and SQL with fixed dates would have kept the gap for as long as
  it held. The compiler stamp now names the version of the columns.

For a reader with a masked tag, a picked week or longer keeps the wider masking
rule beside such a limited metric, as a date drill does. It masks more, never
less.

**The gap that stays.** On a dataset with row rules, a picked week, month,
quarter or year still filters on its first day only, with no error. That holds
for every reader of the dataset, whatever values their rule allows. Measured for
a reader limited to Denmark: a day of 628.5200 answers 628.5200, and a month of
14,795.1200 answers 294.9200. A mapped date drill is no way around it: its picks
send `matches`, which is refused.

What would close it: send a bucket as `between` its first and last day, which row
rules already allow. `between` takes both ends: from 1 April to 1 May it answered
all of April and the 581.2000 of 1 May, so the end must be the last day. That
exact form is not tested, and it is wrong for a column with a time of day, which
would lose the last day after midnight. It also needs a translation of the SDK's
filter, the kind this upgrade removed, and a security review of its own.

**Deprecated for report authors:** `options` and `loadOptions()` on a filter.
They still work and log a warning. Use `suggestedOptions`, a list of
`{ value }`, and `loadSuggestedOptions()`. No report of the template, the
example or the test fixtures uses the old names.

## The five upgrade questions

1. **Query cache.** Unchanged and off.
2. **anfra-canal and container hardening.** anfra-canal and the Dockerfile are
   unchanged. The probe starts 0.26.0 with the same user, read-only root,
   dropped capabilities, limits and tmpfs mounts.
3. **Query defaults and closed periods.** The compiler moved, so a number could
   move. None did: see Checks.
4. **Hourly update check.** Unchanged: `ANFRA_NO_UPDATE_NOTIFIER=1`.
5. **API allowlist and parser.** The same operations, so every allowlist
   decision stands.

## Image scan

0.26.0 still builds with `golang.org/x/net` v0.59.0, and anfra-canal is the same
binary, so holistics/anfra#209 is not solved
([anfra.md](../anfra.md#the-pin-waits-on-an-upstream-golangorgxnet-fix-9-december-2026)).

## Checks

Run on 15 December 2026 on the Linux test host, shared with other runs (load 2
to 13). Durations are not measurements.

| Check | Result |
| --- | --- |
| `stack/probe/run_probe.py` without its timings | 19 of 19 observations. The recorded query answer gains `transform`; nothing else changes but versions, ids and timings |
| SQL of 1,721 sample queries on 0.25.1, 0.26.0 and 0.26.0 with Rust | identical, byte for byte, columns too, apart from `transform` |
| Every template metric and golden query of `anfra_upgrade_duckdb`, captured on 0.25.1 and on 0.26.0 from the same code and sample data | all 351 answers the same |
| Grouped answers of `anfra_upgrade_grouped_duckdb` | 519 answers, equal to the pinned digest |
| `MB_RECORD_WARNING_DECISIONS=1` sweep | all 10,954 pairs agree; counts and digests unchanged |
| `MB_RECORD_ANFRA=1` cassette (metric values, template semantics, anfra check) | the same 427 calls and exit codes; answers differ only in `transform` and row order. One test failed while recording, `test_a_server_that_ignores_sigterm_is_killed`, which runs a fake anfra. The replay passed, all 167 |
| `unique()` predictions against the pinned image | passed |
| API: allowlist, one-compile path, passthrough, masked plans, row plans, masking, caller SQL, engine errors, the compiled SQL store | passed |
| Image pins, credential render, serving through the real anfra, the eval image | passed |

### The old engine in the upgrade tests

The full mode of `anfra_upgrade_duckdb` and `anfra_upgrade_grouped_duckdb` also
asks anfra 0.14.2, and that half does not pass, whatever the pin:
- **Plain numbers.** The first query on 0.14.2 was refused with `query_failed`,
  and the capture stops there. DuckDB 1.4.2 in that image reads storage
  versions up to 67, and publish has written 68 since 15 December (the native
  tables of [serve_storage.md](../serve_storage.md)).
- **Grouped answers.** The run was stopped before the old engine had finished.
  All 519 answers of 0.26.0 were in by then, and they match the pinned digest.

The repair is a baseline that can read today's marts, such as the previous pin.
It is a change of its own. The comparison that counts for this upgrade, 0.25.1
against 0.26.0, was made directly, by capturing the same 351 answers on both.

Both captures digest to `caf4bd55...`. On 15 December main still pinned
`2714fe00...`; #660 renewed it to the same `caf4bd55...` and names the cause, a
golden query that gave its first column a name (#409).
