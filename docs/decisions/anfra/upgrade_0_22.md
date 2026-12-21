# Upgrade anfra and its SDK to 0.22.0

Keep anfra's values unchanged and read each column by its semantic type.
The image and SDK move together to 0.22.0.
This record covers the upgrade on 20 November 2026.

## Upstream and image evidence

Release notes were read with `gh release view <tag> --repo holistics/anfra`:

- [0.19.0](https://github.com/holistics/anfra/releases/tag/v0.19.0), published 9 November 2026.
- [0.20.0](https://github.com/holistics/anfra/releases/tag/v0.20.0), published 11 November 2026.
- [0.21.0](https://github.com/holistics/anfra/releases/tag/v0.21.0), published 17 November 2026.
- [0.22.0](https://github.com/holistics/anfra/releases/tag/v0.22.0), published 18 November 2026 at 05:17:23 UTC.

`docker buildx imagetools inspect ghcr.io/holistics/anfra:0.22.0` returned:

| Image | Digest |
| --- | --- |
| Multi-platform index | `sha256:78c921ed456d9261b0297811c38ce85460e4cb9a0a015f220e47394cd1941980` |
| linux/amd64 | `sha256:881fa5082e802b36c7e3d5a75ca42c034e1f1bffb1be0bd6f7207b64d43ebaef` |
| linux/arm64 | `sha256:b74cec203601d217c7df78a8c7b5c5e1f7515a11b05820f5a3814aaf440a24c9` |

The candidate was pulled by index digest. The 0.18.0 image was retained.
The source inspected is tag v0.22.0, commit `c3545b070542d5bf05ecb70e319968eca99c967a`.
Raw release, registry and runtime evidence was kept outside the repository.

## 1. Query cache

The cache manager is enabled by default. A query uses it only when it sets
`cache.duration`, or the repository sets `query.default.cache.duration`.
Without either, the duration is zero and no result is read or written.
The API sends neither setting. Its request allowlist refuses `cache`.
The shipped semantic configuration is `{}`.

Evidence: [the cache contract](https://github.com/holistics/anfra/blob/v0.22.0/docs/designs/query-cache.md),
[`repoconfig.go`](https://github.com/holistics/anfra/blob/v0.22.0/shared/repoconfig/repoconfig.go)
and [`input.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/command/query/input.go).

The store is under `~/.anfra/repos/<repo-id>/cache/query`.
Its SQLite metadata and canal-lake's Parquet results use the existing private
512 MiB executable home tmpfs. canal-lake appends `duckdb.tmp/` to its storage
root for temporary files. Its Unix socket uses a private directory under `/tmp`.
No host disk or extra shared mount is needed.

`ANFRA_QUERY_CACHE_ENABLED=0` overrides a repository's settings.
It disables the store, canal-lake and sweep, even if a query requests caching.
Every serving image and Compose configuration sets this override.
This avoids a future repository default retaining rows across requests or mart switches.
The setting is reserved against project secret declarations and documented as
a nonsecret core setting.

Evidence: [`host.go`](https://github.com/holistics/anfra/blob/v0.22.0/cmd/anfra/host.go),
[`repo.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/repo/repo.go)
and [`canallake.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/sidecar/canallake/canallake.go).
Both versions returned `2332958.1217` before an atomic `current` switch and
`4665916.2434` on the first query after it, without a restart.
The 0.22.0 response had no `cache` field on these ordinary queries.
Its status reported a ready SQLite metadata store; no lake process was running.
This proves the uncached API request shape sees the switch immediately.

The separate opt-in cache proof requested `cache.duration: 1h`.
Its first request returned HTTP 200 and wrote one entry (16 bytes reported by
`core.cache.status`). Its second request returned HTTP 500:
`access cache engine: internal error`.
A successful cache reuse, and stale-cache behavior after a generation switch,
are not proven. No API request uses this opt-in path.
With `ANFRA_QUERY_CACHE_ENABLED=0`, both otherwise identical requests returned
HTTP 200 and `cache.warning.code: cache_disabled`.
Status reported the cache disabled and no lake process was present.

## 2. anfra-canal and container hardening

The embedded anfra-canal binary runs separate `query` and `lake` processes.
canal-query starts for warehouse queries. canal-lake starts only for a query
that uses the result cache. Disabling the cache starts no lake process.
Both services use Unix sockets in private directories under `/tmp`.
canal-lake needs writable storage under the private home tmpfs.
It needs no network connection to canal-query.

Evidence: [`anfracanal.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/sidecar/anfracanal/anfracanal.go),
[`canalquery.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/sidecar/canalquery/canalquery.go),
[`canallake.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/sidecar/canallake/canallake.go)
and [`socket.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/sidecar/socket.go).

Runtime evidence uses UID 1000, a read-only root, all capabilities dropped,
no-new-privileges, 512 PIDs, Docker init, a 2 GiB memory limit, two CPUs,
64 MiB `/tmp` and the existing 512 MiB executable home tmpfs.
The probe network is internal. Requests originate from its own helper container.
No new outbound route or mount was added.

The opt-in proof started both `anfra-canal ... query` and `anfra-canal ... lake`
inside that configuration. `/proc/net/unix` showed `canal-query.sock` and
`canal-lake.sock` in separate `/tmp/anfra-<random>` directories.
The container remained running with `OOMKilled: false`.
The cache-read HTTP 500 above is a separate functional failure, not a startup
failure or proof of a resource envelope. No pressure measurement was run.

## 3. Query defaults and closed sample periods

The new engine accepts `input.weekStartDay`, with Monday as its default.
It applies to week grouping, relative dates and weekday numbers.
Before the API supplied an explicit week start, a repository's
`query.default.input.weekStartDay` won over anfra's Monday default.
With an explicit API input, that input wins unless a locked repository default
refuses it. Upstream `internal/command/query/settings.go::lockedOrDefault`
implements this precedence.
`mb check` now refuses repository week, cache, compiler and locked-default
settings, including when only `.anfra/config.yml` changes.
`brand.week_starts` is the sole project source for weeks.
The API sends the project's baked `brand.week_starts` for execution
and compilation, including streaming execution.
Callers cannot supply week, cache or compiler settings.

Evidence: [`settings.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/command/query/settings.go)
and [`querydefaults.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/command/querydefaults.go).
The API reads `week_starts` from the baked brand JSON.
Startup refuses anything outside the seven lowercase weekdays.
Values uses that same weekday for its bucket starts and completion day.
For the phase PR's `expected_changes`: weekly Values in non-Monday projects
now follow `brand.week_starts`. Their points retain anfra's weekly aggregates
instead of losing them against Monday buckets or inventing zeroes.
The sample project's Monday configuration and closed monthly goldens do not change.

The sample build uses seed 42, scale 0.1 and last date 24 October 2026.
It passed all 468 dbt models and checks with no skips.
The before/after comparison queries every template metric at total and daily
grain, plus every golden query, against the same published sample marts, from
the sample as it was before it was anchored to the calendar.
Each version answered all 343 queries with HTTP 200 and no additional page:
230 metric queries (115 totals and 115 daily series), plus 113 golden queries.
No numeric value changed when comparing the same calendar period.
No numeric rounding or tolerance was used for that before/after comparison.
Two daily series differed only in row ordering.

However, 34 golden queries changed a month dimension's representation.
The engine still labels the dimension `semantic_type: date`, but changes its
Arrow type from `date32` to `timestamp[us, tz=UTC]` and its database type from
`DATE` to `TIMESTAMP`.

| Sample query | 0.18.0 | 0.22.0 |
| --- | --- | --- |
| September 2026 closing stock, month | `2026-09-01` | `2026-09-01T00:00:00Z` |
| September 2026 closing stock, value | `76726.5500` | `76726.5500` |

The original exact-string comparator rejected 34 candidate golden answers.
The periods and numbers did not change.
The comparator now uses each date column's calendar value, without changing
any golden expectation or anfra value.

### Martin's date decision, 20 November 2026

> "if it is not a mistake then follow their timestamp example. again timestamps in the db are more flexible as long as the semantic layer is built to show timestamps as dates, years, etc to a frontend."

This is anfra's documented contract, not an upstream mistake.
[Result values](https://github.com/holistics/anfra/blob/v0.22.0/docs/designs/result-values.md)
assigns meaning to `semantic_type` and physical encoding to `arrow_type`.
DuckDB returns a timestamp for month truncation of a date.
The 0.18.0 physical date representation was incidental.
The API therefore checks values without converting them.
A semantic date must match the SDK annotations example's date or day's-start
shape, and its calendar date must exist.
A non-midnight timestamp fails closed.
This accepted encoding assumes the query's timezone is `Etc/UTC`, which is
anfra's default; since 12 December 2026 the API sends it with every query and
compile, so a project default cannot change it.
The regex accepts only UTC or zone-less midnight timestamps.
A non-UTC repository timezone is unsupported for timestamp-backed date answers:
an offset or a timestamp away from UTC midnight fails closed, without rounding
or conversion.
Datetime columns and both type annotations pass through unchanged.
The [annotations example](https://github.com/holistics/anfra/blob/2e5bd15/web/sdk/examples/annotations/frame.ts)
provides the accepted date pattern and preserves the last row's suffix when
writing periods back.

Readers are accounted for as follows:

- API JSON pages and NDJSON batches use the validating parser in
  `apps/api/src/semantic/parse.ts`. Stored pages call its same row validator.
  Duplicate column names, fields without metadata and wrong row widths refuse.
  CSV receives the already validated streamed rows and retains their raw values.
- `engine.ts` assigns stored column types by semantic meaning. Postgres sorts
  semantic dates as dates while the stored JSON and CSV retain their strings.
- MCP text uses the result-cell formatter in `packages/charts/src/index.ts`.
  It resolves each column by the result field's name, independently of metadata order.
  Date grain comes from reader context.
  Structured MCP results retain the original values.
  The API persists a server-owned `date_grain` with existing stored column
  metadata, so later pages retain the query's display grain.
  It derives the hint from admitted dimension transforms and date drills.
  Existing stored pages without that hint fall back to calendar days.
- The production web Values chart renders day, week and month labels through
  `valuesOption` in `packages/charts/src/index.ts`.
  It reads known metric-period dates as calendar dates before localization,
  including timestamps without a zone suffix. A controlled non-UTC test covers this.
  Production `DataTable` callers pass no semantic column metadata.
  The unwired DataTable formatting and its demonstration test were removed.
- The reports host passes both type annotations and raw values to the SDK.
  Sandboxed report definitions own their rendering and receive those types.
- The local golden comparator in `template_semantics/check.py` receives the
  real answer's columns and compares semantic dates by calendar value.
- Closed-period matching is `verify/checks.py::_numbers`. Capture in
  `verify/baseline.py` retains original period strings while comparing its
  calendar cutoff. Baseline storage accepts either date shape.
  Malformed periods and duplicate calendar days refuse with `verify.baseline_unreadable`,
  including baseline windows and fresh API answers; no dictionary merges them.
- `services/metric-values.ts` compares generated date periods by calendar value
  and preserves their suffix in emitted period and comparison points.
- CLI query previews render JSON literals, so raw values remain explicit.
  E2E upgrade digests normalize typed dates only for comparison.


## 4. Hourly update check

The upstream image sets `ANFRA_NO_UPDATE_NOTIFIER=1`.
`serve` registers its hourly check only when that flag is false.
The hardened runtime therefore performs no startup or hourly update check.
No internet access is needed. No setting change is required.

Evidence: [the image Dockerfile](https://github.com/holistics/anfra/blob/v0.22.0/Dockerfile),
[`serve.go`](https://github.com/holistics/anfra/blob/v0.22.0/cmd/anfra/serve.go)
and [`update.go`](https://github.com/holistics/anfra/blob/v0.22.0/cmd/anfra/update.go).
The disabled branch is stronger evidence than waiting an hour on a shared machine.

## 5. API allowlist and parser

The SDK adds `core.cache.clean` and `core.cache.status`.
Both are explicitly refused in the exhaustive operation assertion.
No cache operation belongs in the API allowlist.
The upstream query result adds `input`, optional `pivot` and optional `cache`.
The parser projects only fields Metrics Book uses and drops unknown metadata.
The observed ordinary query adds only `input` at the top level; `core.status`
also adds a `cache` summary. The current parser drops both.
Stream metadata remains on the existing compiled/header/summary events.
No new stream event needs admission for the uncached path.

Evidence: [the SDK schema](https://github.com/holistics/anfra/blob/v0.22.0/web/sdk/src/api/schema.d.ts),
[`result.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/command/query/result.go)
and [`run.go`](https://github.com/holistics/anfra/blob/v0.22.0/internal/command/query/run.go).

`aql.compiler.version` defaults to `v1`; `v2` is opt-in repository configuration.
The API admits no compiler setting. AML remains a git-owned definition.
`ai_context` and additional relationship forms add no API request operation
or parser field. They must not broaden the governed catalog's accepted grammar.

## Deferred features and limits

Pivot pagination, `kernel.annotate`, `anfra logs` and cloud publishing are out of scope.
Latency and memory-pressure measurements are deferred because the machine is shared.
The original probe's latency criterion is not claimed by this run.
The checked-in probe now uses DuckDB's parameterized relation API to export
the same literal queries in place of the removed `ddl.copy_to_parquet`.

## Proof

The before and after probe ran 343 real queries on each image. Against the
113 golden answers, 0.18.0 passed all 113 and 0.22.0 passed 79, failing 34.
Those failures are why the typed readers exist; they are not current golden
failures. The checked-in probe answers record the 0.22.0 response shapes.
Latency was not measured.
