# Upgrade anfra and its SDK to 0.25.0

The image and SDK move together from 0.24.0 to 0.25.0.
No core API operation is added, so the allowlist is unchanged.
The API sees two new `core.show` fields, which the parsers drop, and one
breaking change in `core.lineage` that never reaches it.
Martin asked for the upgrade on 8 December 2026, and for every new thing it
brings to be put to use.

## Upstream and image evidence

Release notes were read with `gh release view v0.25.0 --repo holistics/anfra`:
[0.25.0](https://github.com/holistics/anfra/releases/tag/v0.25.0), published
8 December 2026 after three release candidates. Tag v0.25.0 is commit
`dafb4f808d5ae7226089638a9c010d8bab874bc3`.

`docker buildx imagetools inspect ghcr.io/holistics/anfra:0.25.0` returned:

| Image | Digest |
| --- | --- |
| Multi-platform index | `sha256:bec80c79a4f163551b0028ae7e1a7073cccd36248cb0810a858f3ad37c77f4df` |
| linux/amd64 | `sha256:7475514de08553b0523140d389a191958bb963a854489207ea083cbd13c530cc` |
| linux/arm64 | `sha256:6e1eb9989c14391439b98ff8849532e8c85f6c2b1e8efe4f9eb8410438086622` |

`@holistics/anfra-sdk@0.25.0` was published on 8 December with the same
dependencies as 0.24.0 (`openapi-fetch ^0.17.0`, peer `esbuild >=0.20`).
The lock records its integrity
`sha512-K8zvIJ8gPWSX9HJQVXU87+LZhQutnf0m5oPdYhzA9WDe7Xswih4nzRHQmbBimww/0uHgjsk/euLIXPSHl4FhCg==`.
It is newer than pnpm's release-age window, so `pnpm-workspace.yaml` excludes
that exact version, with a comment to drop the line once it ages past it.

Between the tags anfra changed 83 files in 45 commits. No query setting, cache,
update or Dockerfile file changed. The image embeds anfra-node `v0.18.4`
instead of `v0.16.0`, the compiler. anfra-canal is unchanged: the probe still
reads DuckDB `v1.5.6`. `api/openapi.yaml` adds no path.

## 1. Query cache

Unchanged. Every serving configuration still sets `ANFRA_QUERY_CACHE_ENABLED=0`.
The probe's `query_cache_disabled` and `sees_switch_without_restart` passed.

## 2. anfra-canal and container hardening

Unchanged. The probe started 0.25.0 with UID 1000, a read-only root, all
capabilities dropped, no-new-privileges, the memory and CPU limits and the
tmpfs mounts of 0.24.0, on an internal network. Its 17 observations ran and
every criterion passed.

## 3. Query defaults and closed periods

`internal/command/query/settings.go` and `querydefaults.go` did not change.
The compiler moved from anfra-node v0.16.0 to v0.18.4, so a number could still
move. The `anfra_upgrade_duckdb` group compares every template metric at total
and daily grain and every golden query with `stack/e2e/anfra_answers.json`
(rule 15). See Checks for whether it ran.

## 4. Hourly update check

Unchanged. The pinned image sets `ANFRA_NO_UPDATE_NOTIFIER=1`
(`docker image inspect`).

## 5. API allowlist and parser

The SDK's `paths` name the same 13 core operations as 0.24.0: the allowlist
security test's `satisfies Record<CoreOperation, boolean>` still compiles.
Every decision stands.

`core.show` adds two fields. The parsers keep only what `types.ts` names, and
a new security test proves both are dropped on the recorded 0.25.0 answer:

- `location.file` on a dataset and on an index entry: the file that defines it,
  relative to the repo's root.
- `tags` on a dataset and a model: its AML `@tags`, each with the color and
  description its `Tag` declares.

`core.show` also takes `detail: index`. `core.show` admits only `fqn`, so no
caller can ask for it.

`core.lineage` takes a parent without a child, tracing every field in it, and
its answer's `target.child` becomes optional. This is 0.25.0's one breaking
change. The API's only lineage call always sends a dataset and a field, and
anfra echoes the target as asked, so the parser's required `child` still holds.

## What 0.25.0 brings, and what the core does with it

- **`${VAR}` in `data_sources.yml`.** anfra now reads any value from its own
  environment, or from `.env` at the repo's root. The probe's
  `expands_variables` replaces `expands_no_variables`: a referenced password
  now logs in. This is what `anfra_render.sh` works around: it renders the
  reader credential onto anfra's private tmpfs because 0.24.0 could not read
  it from the environment. Recommendation: replace the renderer with
  references in the generated `data_sources.yml`, which drops anfra's exception
  from rule 12. It moves a credential boundary, so it is its own change with a
  security review, and it must prove a project's `.env` never reaches `/repo`.
- **AML `@tags` in `core.show`.** The runner's catalog reads `@tags` itself.
  Recommendation: `mb check` compares its reading with anfra's for every
  dataset and model, so a tag the reader misses, an access tag included, fails
  the check instead of going unmasked. The API keeps dropping the field.
- **The SDK waits for a run in flight.** `app.execute()` no longer aborts and
  resends a query whose run already has its inputs. The reports host gets this
  with the bump; it has no workaround to remove.
- **AQL compiler v2.** Not new in 0.25.0, but this is the pin it was reviewed
  on, and the core now serves it: [AQL compiler v2](../anfra.md#aql-compiler-v2-8-december-2026)
  records what it asks of AQL and what was measured.
- **Not for the core:** the op answer hook and the Data App declaration reader
  are Go APIs for a platform that embeds anfra. `anfra show`'s index detail and
  file locations answer what the catalog already records.

The compile speed work promised on
[issue 199](https://github.com/holistics/anfra/issues/199) is not in 0.25.0:
the issue is still open, so the post-publish warm-up still waits.

## Checks

Run on 8 December 2026 on the core's Mac, Docker Desktop, shared with other
sessions (load 30 to 50). Durations are that machine's, not measurements.
Everything after the first row ran with AQL compiler v2.

| Check | Result | Duration |
| --- | --- | --- |
| API and web `tsc` against SDK 0.25.0 | passed | under 30 s each |
| `MB_PROBE_NO_MEASUREMENTS=1 uv run python stack/probe/run_probe.py` | 17 of 17 observations | about 2 min |
| `MB_RECORD_ANFRA=1` over the cassette's metric values, template semantics and `apps/cli/tests/anfra_check` | 157 passed; cassette re-recorded | 1,283 s |
| The same files, replayed with 4 workers | 149 passed; `test_local_validator_selection` errored at start in parallel and passed alone (3 of 3) | 209 s |
| `MB_RECORD_WARNING_DECISIONS=1` over `query-warning-decisions-{1,2}.test.ts` | 2 passed: every one of the 10,968 compiled decisions equals the pinned counts and digests | 363 s |
| The masking, row-rule and row-scoped security tests of `apps/api` (15 files) | 1008 passed | minutes |
| The API's AQL-building service tests (12 files) | 347 passed with the 422 classification | minutes |
| `engine-errors_security_test.ts`, the fixture's compiler test | passed | seconds |
| `stack/e2e` upgrade contract tests | 56 passed | 12 s |
| The AML rules, AML contract, dataset catalog and anfra contract tests of `apps/cli` | 67 passed | 48 s |
| `apps/cli/tests/dev/test_shipped_files.py` | 233 passed | 21 s |
| `e2e anfra_upgrade_duckdb` (numbers) | 2 passed: the `numbers` pin did not move | 386 s |
| `e2e anfra_upgrade_grouped_duckdb` | 2 passed on the new `grouped` pin | 603 s |
| The grouped group again with v1 configured, for the comparison | failed on the v2 pin, as expected; its answers digest to 0.24.0's pin | 770 s |

Not run: `e2e main_duckdb` and the other end-to-end groups, and every
Postgres group. No proof here ran v2's SQL on Postgres or BigQuery.
