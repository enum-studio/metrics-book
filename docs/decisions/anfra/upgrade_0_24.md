# Upgrade anfra and its SDK to 0.24.0

The image and SDK move together from 0.22.0 to 0.24.0.
No core API operation is added, so the allowlist is unchanged.
The one change the API sees is how anfra describes a column: a dataset
metric's, a model measure's and an unaliased model field's.
Martin approved the upgrade on 30 November 2026.

## Upstream and image evidence

Release notes were read with `gh release view <tag> --repo holistics/anfra`:

- [0.23.0](https://github.com/holistics/anfra/releases/tag/v0.23.0), published 19 November 2026.
  View underlying data for every measure; a measure column lists `models`
  and `expression`; `Anfra.datasets` lists relationships.
- [0.23.1](https://github.com/holistics/anfra/releases/tag/v0.23.1), published 19 November 2026.
  A Looker conversion skill only.
- [0.24.0](https://github.com/holistics/anfra/releases/tag/v0.24.0), published 24 November 2026.
  The SDK's Inspect reveal, `apps.plugins.<name>.enabled` in `.anfra/config.yml`,
  the `anfra serve` sidebar, and the release candidate process.

`docker buildx imagetools inspect ghcr.io/holistics/anfra:0.24.0` returned:

| Image | Digest |
| --- | --- |
| Multi-platform index | `sha256:3069516e661de41df1a0f8a60bfbd71304e93e6ad5b3edbe4f9baf93dc3e8f41` |
| linux/amd64 | `sha256:91e4f5d1fc49ac6263144393bd1d1dadfe1578eda41d410b0d99710f54507dac` |
| linux/arm64 | `sha256:ba8ae8a516923011cd0ed0a6da79785fed57af9bb7ef5af67d43da4d0afea0b3` |

The candidate was pulled by index digest. The 0.22.0 image stays pulled.
Tag v0.24.0 is commit `ed85c1cd8f9beed3d2383659eb97f80190a5519d`, the release
candidate's commit, as the new release process tags it.
`@holistics/anfra-sdk@0.24.0` was published on 24 November with the same
dependencies as 0.22.0 (`openapi-fetch ^0.17.0`, peer `esbuild >=0.20`).
The lock records its integrity
`sha512-ZrX9OGyY1q2TTZiIHqe4S+g12rGqUlBiVLbJ/517E+ApIzBx5ucI6FfJS0yDxzTmeErrnFwCGSwHm0Z7RPBosA==`.

Between the two tags anfra changed 197 files in 37 commits. The Go changes are
small: column and dataset descriptions (`internal/command/query/result.go`,
`internal/sidecar/anfranode/{client,show}.go`), the `apps.plugins` setting
(`shared/repoconfig`, `internal/appserve`) and the changelog address
(`internal/update/notes.go`). The image embeds anfra-node `v0.16.0` instead of
`v0.15.0`, the compiler. anfra-canal stays at `v1.1.1`, so DuckDB stays at 1.5.6.
`api/openapi.yaml` adds three fields and no path.

## 1. Query cache

Unchanged. No cache setting, cache code or canal release changed between the tags.
Every serving configuration still sets `ANFRA_QUERY_CACHE_ENABLED=0`.
The probe's `query_cache_disabled` passed: even an opt-in request cannot cache rows.
Its `sees_switch_without_restart` passed: the first query after `current`
moved answered the second run's numbers, without a restart.

## 2. anfra-canal and container hardening

Unchanged. anfra-canal is still `v1.1.1`.
The probe started 0.24.0 with UID 1000, a read-only root, all capabilities
dropped, no-new-privileges, a 2 GiB memory limit, two CPUs, a 64 MiB `/tmp`
and the 512 MiB executable home tmpfs, on an internal network.
All 17 observations passed. No new process, listener, mount or route.

## 3. Query defaults and closed periods

`internal/command/query/settings.go` and `querydefaults.go` did not change.
The API still sends the baked `brand.week_starts`.
The compiler moved to anfra-node v0.16.0, so a number could still move.
The `anfra_upgrade_duckdb` group answers every template metric at total and
daily grain and every golden query, and compares the digest of the numbers with
the pinned `stack/e2e/anfra_answers.json`. It passed on 0.24.0 without a
change to that file: no number changed, closed periods included (rule 15).
The sample project's goldens and Monday weeks need no `expected_changes` line.

## 4. Hourly update check

Unchanged. The image still sets `ANFRA_NO_UPDATE_NOTIFIER=1`
(`docker image inspect` of the pinned digest), and `serve` registers no check
with it set. The only update change is where `anfra update` reads release notes.

## 5. API allowlist and parser

The SDK's `paths` and the OpenAPI name the same 13 core operations as 0.22.0.
`anfra-allowlist_security_test.ts` lists them all; every decision stands:
`core.cache.clean`, `core.cache.status`, `core.ingest`, `core.query.export`
and `core.query.validate` stay refused.

anfra 0.23.0 adds three answer fields. The parsers keep only what `types.ts`
names, so all three are dropped, and a new security test proves it on the
recorded 0.24.0 answers:

- A query column's `expression`, the measure's AQL as the query wrote it.
  It echoes caller AQL, and for a dataset metric only its name.
- A query column's `models`, the models a measure aggregates.
  Masking decides tags from the compiled plan, not from anfra's description.
- A dataset's `relationships` in `core.show`. No reader uses them.

anfra-node v0.16.0 describes a bare dataset metric differently.
On 0.22.0 the probe's `total_net_sales_excl_vat` column was
`adhoc: true, isMeasure: false`, labelled with its name, with no `semantic_type`.
On 0.24.0 it is `adhoc: false, isMeasure: true`, labelled
"Total net sales excl VAT", with `semantic_type: number` and still no `modelId`.
Every reader that finds a dataset metric tests
`modelId === undefined && (!adhoc || !isMeasure)` and a governed name,
which both shapes pass. Callers now see the metric's label and `number` type
in `query_column`. By the code, a masked metric's `masked_fields` entry now carries its
`semantic_field`, and a rounded metric column declares `number`, not `string`.

A model measure changed the same way. On 0.22.0
`fct_orders_base__orders.number_of_orders` came back as one ad hoc name,
`fct_orders_base__orders->number_of_orders`, marked a dimension. On 0.24.0 it
is a measure with `modelId: fct_orders_base__orders` and
`fieldName: number_of_orders`. The `repeated_total` warning named the column by
`fieldName` alone, so it would have said `number_of_orders`. It now names a
model's field `model.field`, as AQL and the masking service do. This is an
`expected_changes` line for the phase PR: that warning's `field` changes from
`fct_orders_base__orders->number_of_orders` to `fct_orders_base__orders.number_of_orders`.

The first full API integration run on 0.24.0 failed five tests, all on these
two shapes: four pinned `isMeasure: false` for a dataset metric
(`engine.test.ts` twice, `cli-query_security_test.ts` once, `query.test.ts`
once) and one expected the old warning field. Each assertion now pins the
0.24.0 value exactly. The security test's Cerbos, audit, withheld SQL and SQL
hash assertions are unchanged.

An unaliased model dimension changed the same way. On 0.22.0
`dimensions { fct_orders.order_placed_date }` came back `adhoc: true`,
`fieldName: "fct_orders->order_placed_date"` and no `modelId`. On 0.24.0 it is
`adhoc: false`, `modelId: "fct_orders"` and `fieldName: "order_placed_date"`.
`fieldTags` (`query-masking.ts`) therefore takes the catalog path for the most
common query form, a model field with no alias, where 0.22.0 took the plan path.
A `masked_fields` entry for it carries `semantic_field`, and a date drill key
built from `fieldName` matches the bare name. This is not exploitable: the
query's output masks union the tags of the plan's mart columns, so a column the
catalog path missed is still masked. The masking security tests alias almost
every field, so `query-masking_security_test.ts` now has a case for an
unaliased tagged dimension and an unaliased tagged model measure, to catch a
later change of this shape.

The query service still rewrites ad hoc dimension columns whose name is a
dataset metric or model measure into measures before it looks for repeated
totals ("anfra 0.14.2 marks shorthand metrics and model measures as adhoc
dimensions"). In the two tests that exercise it, neither 0.24.0 shape reaches it. It stays until a run shows no
query shape still needs it; removing it is a follow-up, not part of this pin.

Masking and row rules check the SQL anfra compiles. anfra-node v0.16.0 is a new
compiler. The row-plan, row-plan masking, query masking and query-result masking
security tests compile through the real 0.24.0 image; they and the passthrough
security test passed in the full integration run, none skipped.
No compiled shape is newly refused or mis-scoped.

`apps.plugins.<name>.enabled` is read only by `anfra serve`'s own app page,
which the API never proxies. The reports host installs only core, export and
its own plugins. The SDK host adds an `anfra.reveal` frame request, which opens
an Inspect panel the reports host does not install; it requests no data.
No project format or `.anfra/config.yml` change is needed, so no `mb upgrade` migration.

The AQL compiler stays v1: [issue 167](https://github.com/holistics/anfra/issues/167)
is still open on 30 November.

## What anfra now does that the API works around

No security control can move. anfra 0.24.0 still has no field grants or
masking, and the sidecar compile call still forwards no user attributes
(`internal/sidecar/anfranode/client.go` changed only the column description),
so row rules, masking and the passthrough refusal stay in the API.
The repeated-total rewrite of ad hoc metric columns is the one workaround
anfra has made unnecessary. `docs/decisions/anfra.md` records both, with a
recommendation.

## Checks

Run on 30 November 2026 on the core's Mac, Docker Desktop.

| Check | Result | Duration |
| --- | --- | --- |
| `MB_PROBE_NO_MEASUREMENTS=1 uv run python stack/probe/run_probe.py` | 17 of 17 observations | 26.6 s |
| API integration, serial and parallel projects, 4 workers, first run | 5283 passed, 5 failed (the shapes above), 0 skipped | 1017 s |
| API integration, same command, after the fixes | 5287 passed, 1 failed, 0 skipped: a curation impersonation read got 503 from authorization (Cerbos), which never calls anfra; that file passed in the first run and alone afterwards (7 of 7) | 1190 s |
| `MB_RECORD_ANFRA=1` over the cassette cases and `apps/cli/tests/anfra_check` | 101 passed, 0 skipped; cassette re-recorded | 427 s |
| The 21 cassette cases outside `anfra_check`, replayed | 21 passed | 4.5 s |
| `mb check --e2e --only "e2e anfra_upgrade_duckdb"` | 4 passed, 0 skipped | 923.5 s |
| `mb check --e2e --only "e2e main_duckdb"` | 55 passed, 0 skipped | 1436.4 s |
| API unit project, `tsc`, ESLint, `openapi --check`, web `gen:api --check` | passed | under 10 s each |
| Fast suite | 544 passed | 45 s |

The parser-drop security test failed when the parser was made to keep
`expression`. The model measure warning test failed with `number_of_orders`
before the fix. The Mac slept for about 50 minutes during the two end-to-end
groups; their durations are the scheduler's, which leave the sleep out.
`monthly_sales_under_500_ms` stays unproven, as on 0.22.0: measurements were
off because other sessions share the machine.
