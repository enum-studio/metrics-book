# Upgrade anfra and its SDK to 0.30.0

The image and the SDK move from 0.28.0 to 0.30.0, decided on 25 December 2026. It
skips 0.29.0, so this record covers both. Neither release names a breaking change.
One changes how anfra runs here, and the core puts it back:

| Release | Change | What the core does |
| --- | --- | --- |
| 0.29.0 | anfra no longer starts anfra-node with one worker. anfra-node's own default counts: half of the cores the container may use | Sets `ANFRA_NODE_ENV_ANFRA_WORKERS=1` wherever it starts anfra |
| 0.29.0 | anfra can record traces, and `core.status` says where they go | Nothing: it is off, and the parser drops the new key |
| 0.29.0 | `core.search` is refused under `--restrict-to` | Nothing: the core never passes that flag |
| 0.30.0 | How long an idle data source stays open is a setting | Nothing yet (see below) |

No number moves. The two programs inside anfra that make every answer are the same
files in both releases: anfra-node, which compiles AQL to SQL, and anfra-canal, which
runs it. The way back is the whole earlier core version. No stored data changes shape.

This record stops being right when a pin changes anfra-node or anfra-canal, or when
the core lets anfra run more than one worker.

## Upstream and image evidence

[0.29.0](https://github.com/holistics/anfra/releases/tag/v0.29.0) was published on
23 December 2026, commit `cc7b0bf8a989afd03a4ffcf512e0f170e5402fb2`, and
[0.30.0](https://github.com/holistics/anfra/releases/tag/v0.30.0) on 24 December,
commit `dedc535f2969b1e6c6ef4b3fb00b38ab52a00ff6`.
`docker buildx imagetools inspect ghcr.io/holistics/anfra:0.30.0` returned:

| Image | Digest |
| --- | --- |
| Multi-platform index | `sha256:f9bfebe942040bd64d486aae4a28e17705b7035257e3e4c23400115915503c5e` |
| linux/amd64 | `sha256:0d7114ec6ffbf12a38d95967bbc1b8f096fd07e8203d4b3e911d7653d82e7d9c` |
| linux/arm64 | `sha256:25713e3ae3dd71a5262859cda515862c4cd248601d57486e9b239539ec7898c6` |

- **The compiler and the query engine did not change.** `manifest.yml` names
  anfra-node 0.24.0 and anfra-canal v1.3.0 at both tags. The release's linux/amd64
  binaries of 0.28.0 and 0.30.0 hold both programs, and those bytes are identical.
  So DuckDB is still 1.5.6.
- **The Dockerfile did not change.** 189 files did, most of them for tracing, the
  data app console and the skills.

What `api/openapi.yaml` changes:

| Change | What the core does |
| --- | --- |
| Two new operations, `core.experimental.observability.task.start` and `.note` | Not on the allowlist, so refused. The allowlist test names both |
| `core.status` gains `observability` | Dropped by the parser |
| `core.version` gains `instructions`, only for an agent's skills | Never asked for |

## One worker, now set by the core

anfra compiles in anfra-node, which runs its requests in worker processes. 0.28.0
started it with one. Since 0.29.0 anfra leaves the number out, and anfra-node allows
half of the cores its container may use. The pool starts with one worker and adds more
while requests wait. Each keeps its own copy of the project's compiled program.

`mb sizing` already runs one anfra per core of its share, at most 8, and splits the
memory between them on the measure of one compiler. In share mode every process may use
all of anfra's cores, so each would start several workers inside that memory. Measured on
one anfra 0.30.0 with 8 cores and a limit of 2 GiB, two rounds each, the template's
1,911 queries sent eight at once:

| | One worker | anfra's default, 4 workers |
| --- | --- | --- |
| Container's peak memory | 983 and 656 MiB | 1,340 and 1,348 MiB |
| Compiling all of them | 39 and 38 s | 15 and 15 s |

The smallest process `mb sizing` makes has 1,536 MiB, DuckDB's share included, and a
process that passes its limit is killed. So the project image sets one worker, as before,
and `mb check`, the template's script and the tests start anfra the same way. A test reads
the running image's pool and refuses any other number.

More workers in fewer processes stays
[its own change](../anfra.md#what-goes-when-the-worker-pool-ships), measured first.

## Tracing is off

0.29.0 can send a trace of each command to an OpenTelemetry address. Nothing is sent
in the core's stack:

- **It is off by default.** It needs `ANFRA_EXPERIMENTAL_OBSERVABILITY=1` and an address,
  and the core sets neither. On 0.28.0 an address alone, `OTEL_EXPORTER_OTLP_ENDPOINT`,
  turned it on, so 0.30.0 is the stricter of the two.
- **A project cannot turn it on with a file.** anfra also reads both from
  `.anfra/config.yml` and `config.local.yml`. The project image writes its own
  `.anfra/config.yml` and leaves no room for another file
  (`stack/project/anfra.Dockerfile`).
- **anfra has no way out.** It is only on the internal `query` network.
- **The compiler gets the same answer.** anfra now tells anfra-node to give its log
  lines trace ids and to export nothing (`H_OTEL_TRACES_EXPORTER=none`).

A test reads `anfra status` in the running project image: `observability.state` is
`off`, with no address.

## Idle data sources can close sooner

anfra keeps each published run's file open for an hour after its last query, and each
publish in that time adds memory ([serve_storage.md](../serve_storage.md)). 0.30.0
makes that hour a setting, `pool_idle_timeout_s`, and the 15 minutes between checks
another, `pool_eviction_interval_s`, both in a data source's `settings`. For all data
sources at once they are `ANFRA_CONNECTION_POOL_IDLE_TIMEOUT` and
`ANFRA_CONNECTION_POOL_EVICTION_INTERVAL` in anfra's environment. They apply to DuckDB
files too. A shorter hour should lower that growth, but a file that is
opened again costs its first readers time. It is not set here. It is a change of its own,
measured on several publishes in a row.

0.30.0 sends both numbers with every query. 0.28.0 sent the hour and left the interval to
anfra-canal's default.

## Nothing else changes

- **The shared list of rows** (holistics/anfra#267) is still there: the issue is open
  and the compiler is the same file. The core's own guards stay
  (`apps/api/src/services/shared-lists.ts`).
- **`unique()` paths** (holistics/anfra#210) and **pre-aggregates**
  (holistics/anfra#185) are still open, so their rules hold.
- **Query cache and update check.** Unchanged: both off.

## The SDK

npm's registry signatures and provenance of `@holistics/anfra-sdk` 0.30.0 verify. The
attestation names anfra's release workflow at tag `v0.30.0`, commit `dedc535f`. It brings
no other new package and no install script. The api and the web type-check unchanged,
once the allowlist test names the two new operations.

## Image scan

`go.mod` still names `golang.org/x/net` v0.59.0 and Go 1.27.3, and anfra-canal is the
same file, so holistics/anfra#209 is still open and not solved
([anfra.md](../anfra.md#the-pin-waits-on-an-upstream-golangorgxnet-fix-9-december-2026)).

## Speed and memory

0.30.0 compiles the same SQL at the same speed. Compared on a shared Linux test host, the
two versions in turn, three rounds each, one anfra with one worker and a limit of 2 GiB.
Each round compiled 1,911 queries of the template one at a time, then 400 of them with
eight at once:

| | 0.28.0, rounds 1, 2 and 3 | 0.30.0, rounds 1, 2 and 3 |
| --- | --- | --- |
| One compile, median | 27, 26 and 24 ms | 26, 26 and 24 ms |
| One compile, 95th percentile | 56, 57 and 51 ms | 58, 52 and 50 ms |
| Container's peak memory | 619, 613 and 915 MiB | 943, 840 and 643 MiB |

- **The SQL is the same.** Both compiled 1,770 queries to identical SQL and refused the
  same 141.
- **Memory swings by some 300 MiB between rounds of the same version**, so three rounds
  show no difference between the two, and could hide one smaller than that.

## Checks

Run on 25 December 2026 on the Linux test hosts, shared with other runs. Durations are not
measurements.

| Check | Result | Duration |
| --- | --- | --- |
| API and web `tsc` against SDK 0.30.0 | passed | under a minute |
| `MB_PROBE_NO_MEASUREMENTS=1 uv run python stack/probe/run_probe.py` | 19 of 19 observations. Only times, process names, the version and the new `observability` key change | 62 s |
| `MB_RECORD_ANFRA=1` cassette re-record (metric values, template semantics, anfra check) | 362 passed. The 436 answers a test reads are 0.28.0's but for times, row order and temporary names. 660 that none reads are left out of the file | 1,168 s |
| e2e `anfra_upgrade_duckdb`, full mode: 0.28.0 against 0.30.0 | 2 passed: the same answers, equal to the pinned digest | 826 s |
| e2e `anfra_upgrade_grouped_duckdb`, full mode | 2 passed: the same answers, equal to the pinned digest | 823 s |
| e2e `main_duckdb` | 36 passed | 1,293 s |
| `project_images_security_test.py`: the running image has one worker and sends no trace | 28 passed | 492 s |
| Compose, anfra render and image pin security tests | 284 passed | 49 s |
| anfra serving and served tables security tests | 126 passed | 963 s |
| Eval image and grader security tests | 97 of 108 passed, none failed. 11 cases of `test_models_cannot_hide_from_sqlfluff` and `test_grading_restores_seed_attributes`, which start no anfra, were cut off by the time limit | about 45 min |
| Semantic rules against the image, among them the shared lists of holistics/anfra#267, and lineage | 17 passed | 245 s |
| API: `src/semantic` and 6 engine, masking and health files | 2,070 passed. `plan-parser-memory_security_test.ts` failed once on a loaded host: it passed three times alone on this branch and once on `main`, reads the api's own memory and starts no anfra | 423 s |
| API: 49 more files that ask anfra: queries, pages, exports, alerts, rows, masking, MCP | 48 files, 2,031 tests passed. `connection-recovery.test.ts` failed on `main` the same way. The test was out of date, and #1232 corrects it | 887 s |
| Web: `src/reports` | 124 passed. "retries a real query limit once" failed on `main` the same way, and #1232 corrects the test | 626 s |
| CLI: anfra check, secrets, shipped files, sizing, help, agent files | 1,575 passed. Two of the 4 failures were this change's and are fixed. The other two failed on `main` too, corrected in #1229 and #1223 | 506 s |
| `MB_RECORD_WARNING_DECISIONS=1`: 11,411 warning decisions compiled again on 0.30.0 | 2 passed: every decision agrees with the compile, and both digests are 0.28.0's | 831 s |
