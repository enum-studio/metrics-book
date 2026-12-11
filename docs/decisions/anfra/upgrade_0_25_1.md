# Upgrade anfra and its SDK to 0.25.1

The image and SDK move together from 0.25.0 to 0.25.1, a 0.5.0 release item.
0.25.1 opens every DuckDB data source with community extensions off. The
serving path needs none, so the core does not opt back in.
No core API operation, answer or OpenAPI path changes, so the allowlist and
parsers are unchanged.
Martin asked for the upgrade on 11 December 2026, because 0.5.0 moves the
`duckdb` warehouse's marts to DuckLake and 0.25.1 changes DuckDB data sources.

This record stops being right when a pin changes anfra's DuckDB version, its
linked extensions or the data source settings it reads; the probe's
`serving_extensions_built_in` and `community_extensions_off` say which.

## Upstream and image evidence

Release notes were read with `gh release view v0.25.1 --repo holistics/anfra`:
[0.25.1](https://github.com/holistics/anfra/releases/tag/v0.25.1), published
9 December 2026. Its one breaking change, from
[pull request 205](https://github.com/holistics/anfra/pull/205): SQL run through
a DuckDB data source can no longer install a community extension. Core
extensions still load. A data source opts back in with
`allow_community_extensions=true` in its `path`.

`docker buildx imagetools inspect ghcr.io/holistics/anfra:0.25.1` returned:

| Image | Digest |
| --- | --- |
| Multi-platform index | `sha256:772daf2519cc09c56f8538d75271dc823f66a2b0e62a4970ed609fac937d5581` |
| linux/amd64 | `sha256:3a7ad10090ed41f86f875a18cf2a448f883ef00234e7286a3397a2d955f1aa46` |
| linux/arm64 | `sha256:ba5fc17490aac113a3ff4f92ba630205224630b631b24525d2b59ac9031b12bb` |

Between the tags anfra changed 17 files in 4 commits. The sidecar pins in its
`manifest.yml` moved anfra-canal from v1.1.1 to v1.2.0 (canal-query 2.26.1 to
2.28.1, canal-lake 2.10.0 to 2.10.1). anfra-node, the AQL compiler, is
unchanged: the unpacked binary is byte for byte the same. `api/openapi.yaml`
did not change.

The commit also adds `docs/designs/data-source-safety.md`, a proposal to refuse
data sources whose login can run commands (a Postgres superuser, for example),
and the Go code for it. Every part of that code is marked unused: no query is
checked or refused in 0.25.1. It defines one new error code,
`dangerous_privileges`, which no query returns yet. When a release turns the
check on, `warehouse_reader` should pass it: no file in the core grants it
superuser, `CREATEROLE` or any of `pg_execute_server_program`,
`pg_read_server_files` and `pg_write_server_files`. No test proves its role
attributes yet; one belongs with the pin that turns the check on.

`@holistics/anfra-sdk@0.25.1` was published on 9 December with the same
dependencies as 0.25.0. Its type declarations are identical to 0.25.0's; the
bundles differ only in the version string and chunk names. The lock records
its integrity
`sha512-E6xTj7jSjfwUofgjCwsS/YKN0BSHgkJJzcuVI120VUNjvPQeSBegPYZ/VpxPeaGFm177ZjmU5HMPLhBTLApkBw==`.

## The extensions the serving path needs

anfra reads one `duckdb` data source, written by the runner's publish
(`_activate` in `warehouses/duckdb.py`):
`path: /data/anfra_config/serve-<run>.duckdb?access_mode=read_only`. The file
holds only views. Since DuckLake, each view is
`select ... from read_parquet([<the snapshot's files>], schema = map {...})`
(`lake.view_sql`). anfra never attaches DuckLake: the views name its Parquet
files directly, so the `ducklake` extension is not in anfra's image and is not
needed ([ducklake.md](../ducklake.md)). On the `postgres` warehouse anfra reads
through `warehouse_reader` and DuckDB does not take part.

What that path uses, and where it comes from in anfra 0.25.1's DuckDB, read
through anfra from `duckdb_extensions()` by the probe:

| Extension | Used for | In anfra's DuckDB v1.5.6 |
| --- | --- | --- |
| `parquet` | `read_parquet` in every served view | core, statically linked |
| `core_functions` | the scalar and aggregate functions in compiled AQL | core, statically linked |
| `icu` | time zones and `timestamptz` arithmetic | core, statically linked |
| `json` | nothing in the served views; loaded anyway | core, statically linked |
| `ducklake` | not used by anfra; only the jobs image loads it, from a pinned file | absent |
| `httpfs` | not used; marts are local files | absent |

Every extension the path needs is core and linked into the binary, so it loads
with no install and no network. None is a community extension.

## Opting in: no

The opt-in exists because a community extension can do anything its author
wrote. shellfs runs shell commands as anfra's user through `read_csv('cmd |')`.
anfra's user holds the reader credential on its tmpfs and reads the served
generations. Nothing the core serves needs a community extension, and none is
in the image, so opting in would add that risk for no reader. The core does not
opt in, and three things keep it so:

- The runner writes the only `path` anfra reads, from a fixed form; no project
  setting reaches it.
- The runner refuses a `data_sources.yml` whose path is anything but
  `serve-<run>.duckdb?access_mode=read_only`. `serving_trust_security_test.py`
  now proves that for both orders of `allow_community_extensions=true` beside
  `access_mode`.
- The probe's `community_extensions_off` is a criterion: anfra must answer
  `false` for the setting, and DuckDB must refuse SQL that sets it to `true`.
  On 0.25.0 the same observation answered `true`, so the probe fails on any pin
  that reopens it. No automated test reads the setting on a running stack, so
  this guard holds because the probe runs at every pin bump
  (`docs/decisions/anfra.md`, "recheck at each pin bump with the probe").

A project that one day needs a community extension in a model gets it through
a reviewed change to this record and the threat model, not a setting.

## Does the core install or load extensions at query time?

No. The served views and compiled AQL call only built-in functions, and no
template, example or AML file runs `install` or `load`. anfra's networks are
internal and its home is a read-only image plus a non-executable tmpfs, so an
install could not succeed before 0.25.1 either. The jobs image's own DuckDB
connections, for builds and publish, already set
`allow_community_extensions=false`, `autoinstall_known_extensions=false` and
`autoload_known_extensions=false`, and load `ducklake` from the pinned file
(`stack/runner/tests/jobs/ducklake_extension_security_test.py`). That side does
not change here.

## The five upgrade questions

1. **Query cache.** Unchanged and off: every serving configuration sets
   `ANFRA_QUERY_CACHE_ENABLED=0`, and the probe's `query_cache_disabled` and
   `sees_switch_without_restart` passed. canal-lake, the cache's DuckDB,
   moved to 2.10.1 and always runs with community extensions off.
2. **anfra-canal and container hardening.** The probe started 0.25.1 with UID
   1000, a read-only root, all capabilities dropped, no-new-privileges, the
   memory and CPU limits and the tmpfs mounts of 0.25.0. All 19 observations
   passed.
3. **Query defaults and closed periods.** The compiler is unchanged, and
   canal-query, which runs the SQL, moved two minor versions. The
   `anfra_upgrade_duckdb` group compares every template metric at total and
   daily grain with `stack/e2e/anfra_answers.json` (rule 15). See Checks.
4. **Hourly update check.** Unchanged: the image sets
   `ANFRA_NO_UPDATE_NOTIFIER=1`.
5. **API allowlist and parser.** The SDK's `paths` are identical, so the
   allowlist's `satisfies Record<CoreOperation, boolean>` still compiles and
   every decision stands. The recorded `core.show`, `core.lineage` and
   `core.search` answers did not change; `core.status` and `core.query`
   changed only in version, instance id and timing.

## Image scan

0.25.1 changes no `trivy_image` finding. trivy 0.76.1 on the upstream images
and their unpacked sidecars finds the same fixable HIGH Go findings on both
pins ([anfra.md](../anfra.md#the-pin-waits-on-an-upstream-golangorgxnet-fix-9-december-2026)).

## Checks

Run on 11 December 2026. The Mac was shared with ten other sessions (load 30
to 40); the test VM ran the release gate's sweep beside these. Durations are
not measurements.

| Check | Result | Duration |
| --- | --- | --- |
| API and web `tsc` against SDK 0.25.1 | passed | under a minute each |
| `MB_PROBE_NO_MEASUREMENTS=1 uv run python stack/probe/run_probe.py` | 19 of 19 observations | 35 s |
| The same probe pointed at 0.25.0 | `community_extensions_off` failed: the setting read `true` | 35 s |
| trivy 0.76.1 on both upstream images and their unpacked sidecars | the same findings on both | minutes |
| `serving_trust_security_test.py -k hostile_protected_manifest` | 8 passed, the two new paths refused by the suffix check alone | 57 s |
| `MB_RECORD_ANFRA=1` cassette re-record on the VM (metric values, template semantics, anfra check) | 94 passed; same 427 calls and exit codes, answers differ only in order, ids, timings and the inventory SQL from #298 | 384 s |
| `MB_RECORD_WARNING_DECISIONS=1` warning sweep on the VM | 10,954 candidates, every `filterReaches` agreed with 0.25.1's compile | 1,173 s |
| e2e `main_duckdb` (DuckLake marts, served through 0.25.1) | 34 passed | 1,313 s |
| e2e `sample_postgres` | 35 passed | 1,500 s |
| e2e `test_upgrade_from_wheel` | 3 passed | 1,476 s |
| light `mb check` | passed | minutes |
| e2e `anfra_upgrade_duckdb`: rule 15 numbers at total and daily grain, grouped answers | 2 passed; every pinned number unchanged | 1,287 s |
| `vitest apps/api: warnings`, replaying the recorded decisions | 2 passed | 74 s |
| `pnpm --dir apps/api exec vitest run src/semantic`, the allowlist and engine error security tests included | passed | minutes |
| `anfra_serving_security_test.py` on the VM at load 25 | 4 passed; `[volume]` failed in runner publish code (`export_changed` on a republish after a short-grace prune), not in anfra. The release gate reruns it alone | 946 s |
| e2e `ops_duckdb` at load 25 | 5 passed, then stopped at the 1,800 s check deadline; the release gate reruns it alone | 1,842 s |
