# Upgrade anfra and its SDK to 0.28.0

The image and the SDK move from 0.26.0 to 0.28.0, in core 0.5.35. Martin
asked for it on 22 December 2026, the day 0.28.0 came out. It skips 0.27.0, so this
record covers both releases. Each has one breaking change:

| Release | Breaking change | What the core does |
| --- | --- | --- |
| 0.27.0 | A Data App may use only the datasets its definition lists in `<meta name="anfra-datasets">` | Nothing is refused: the api never names a Data App to anfra. The sample reports now list theirs |
| 0.28.0 | `core.status` answers each sidecar as an object with its `health`, and anfra-node's pool under `sidecars.node.pool` | The api's parser read strings, so every readiness probe and ops health check would have failed. It reads the objects now |

No number moves. All 354 template metric and golden answers are the same on
both pins, byte for byte. Every one of the 11,411 warning decisions agrees
with 0.28.0's compile. Both warehouses' e2e chains pass. A project runs
`mb upgrade` and changes nothing else.

The api and the image move together, both ways: an api of 0.5.34 or older
reports 0.28.0 as down, and this api reports 0.26.0 as down. The way back is the
whole core version, never the image alone. No stored data changes shape.
`mb upgrade` writes the image into `compose.yml` with the core version, and
`mb check` refuses a `compose.yml` whose anfra image is not its core's. A mix of
running containers shows in `mb ops health`, which then names this cause.

This record stops being right when the core names a Data App to anfra
(`call_origin`), when it sets `ANFRA_NODE_ENV_ANFRA_WORKERS`, or when a pin
changes anfra's DuckDB version.

## Upstream and image evidence

[0.27.0](https://github.com/holistics/anfra/releases/tag/v0.27.0) was published
on 21 December 2026, commit `17030eed7d0a88f10bdde8cbd158071c27e66c85`.
[0.28.0](https://github.com/holistics/anfra/releases/tag/v0.28.0) was published
on 22 December 2026 at 09:45 UTC, commit
`48041ac3d34baa53194cd5549b94f55cc2d71e3a`.
`docker buildx imagetools inspect ghcr.io/holistics/anfra:0.28.0` returned:

| Image | Digest |
| --- | --- |
| Multi-platform index | `sha256:88da7d340cbf904f5b84b11896b07b9abd5536ccd5926e31e29855e63d064160` |
| linux/amd64 | `sha256:b859067c71c72eac58a010574fdb5fed8ba8127be7ce7ee22d3e97b6e4d5262c` |
| linux/arm64 | `sha256:115d9682022a68707ed456c43e25e3e9d23e0ec2c492cf86f89ef3c815999591` |

The index is pinned in `stack/compose.yml`, the template's and the example's
`compose.yml` and `stack/agent_evals/Dockerfile`. Between the tags anfra changed
232 files. anfra-node, the compiler, moved to 0.24.0 in 0.27.0, and anfra-canal,
which runs the SQL, to v1.3.0 in 0.28.0. Its DuckDB is still v1.5.6, as the
probe's `duckdb_version` records. The Dockerfile did not change. Most of 0.28.0
is Windows support, which the core does not use.

What `api/openapi.yaml` changes. No operation is added or removed, so every
allowlist decision stands:

| Change | What the core does |
| --- | --- |
| `core.status`: `sidecars.node` and `sidecars.canal-query` are objects with `health`; `node.pool` gives the worker pool | Parsed as objects; the pool is dropped, as nothing reads it |
| `core.lineage` takes `call_origin` | Never sent: the allowlist names every key, and a security test refuses it |
| `core.show` takes `digests`, and a repo answer may carry them | Never asked for, refused if sent, dropped by the parser |
| A dataset's `permissions.read` may be `none` | anfra never sets it; a host does. The api decides access through Cerbos |
| The descriptions of `call_origin` say a server may hold a Data App's calls to its datasets | See the next section |

## Data Apps use only the datasets they list (0.27.0)

A definition lists its datasets in its `<head>`:

```html
<meta name="anfra-datasets" content="ecommerce_sales ecommerce_profit">
```

`anfra serve` holds every call that names a Data App in `call_origin.data_app`
to that list, and `anfra validate` warns about a Data App that lists none. In
the core:

- **No report is refused.** A report's frame calls the api, never anfra, and
  the api sends anfra no `call_origin` (`AGENTS.md`, rule 4). anfra runs with
  `--no-apps`. The report host provisions the datasets the api answers for the
  reader. When a report asks for one the reader may not open, the SDK's error
  now also says to list it, which a reader cannot act on (see below).
- **`mb check` says nothing new.** It reads `anfra validate`'s reports only when
  validate fails, and the new warning does not fail it. When something else
  fails it, the answer also carries the warning for every report without the
  list, so `mb check` leaves out reports of the `data_app` validator
  (`anfra_check/check.py`).
- **The eight sample reports list their datasets**
  (`stack/testkit/fixtures/reports/ecommerce`), so a report an agent copies from
  them is a Data App anfra's own hosts accept too.

A project need change nothing. A report that lists its datasets also opens in
anfra's own console, which holds it to the list. Neither `mb upgrade` nor
`mb check` adds anything for it: a migration would have to read which datasets a
report queries, and a warning would flag every existing report for something
the core does not enforce. If the api ever names the Data App to anfra, so that
anfra holds reports to their lists as a second check behind Cerbos, that change
needs the warning first.

## core.status has a shape of its own per sidecar (0.28.0)

The readers of anfra's status, and what each needed:

| Reader | Change |
| --- | --- |
| `parseStatusResult` (`apps/api/src/semantic/parse.ts`): the public readiness probe, each process's health, `mb ops health`, and the version the compiled SQL store stamps | Reads `{ health }` for each sidecar. 0.26.0's strings are refused, as the core pins 0.28.0 |
| The compose health check | Unchanged: it reads `anfra status --json`'s exit code and the server's `state`, which 0.28.0 writes as before |
| `mb check`'s anfra container (`anfra_check/container.py`) | Unchanged: it reads `server.url` only |
| Monitoring and the jobs lane | Read no anfra status |

`core.status.json` in `answers/` is the probe's real 0.28.0 answer.

## The worker pool: one worker, as anfra sets it

0.28.0 runs anfra-node's requests in a pool of worker processes, and starts
the anfra-node it spawns with one worker (`ANFRA_WORKERS=1`). Each worker keeps
its own copy of the repo's program, so more workers cost memory, and anfra
chose one. A compile still runs one at a time in each anfra process, so the
replicas and `mb sizing` stay as they are. Status now shows the pool:
`{"status": "ready", "max_workers": 1, "workers": 1, "busy": 0, "queued": 0}`.

What changes with one worker: anfra-node is a parent and one worker process, and
anfra now sends each request's deadline to anfra-node, which stops a compile
that runs past it. The Rust engine loads in the worker from the same read-only
folder (`ANFRA_NODE_ENV_TMPDIR`), which the probe and every compile below
exercise.

More workers are [their own change](../anfra.md#what-goes-when-the-worker-pool-ships),
measured first against today's replicas.

## Speed and memory

0.28.0 is as fast as 0.26.0, compiles the same SQL and needs a little more memory.

**Compiling and answering.** Compared on 22 December 2026 on shared Linux test
hosts, old and new in turn, three rounds each. Each round compiled the template's
2,857 candidate queries one at a time, then 400 with eight at once, then read 48
answers of 21,000 rows with six at once. One anfra ran, with a limit of 2 GiB:

| | 0.26.0, rounds 1, 2 and 3 | 0.28.0, rounds 1, 2 and 3 |
| --- | --- | --- |
| One compile, median | 32, 29 and 27 ms | 30, 31 and 24 ms |
| One compile, 95th percentile | 71, 67 and 82 ms | 81, 74 and 63 ms |
| Container's peak memory while compiling | 566, 572 and 597 MiB | 620, 638 and 641 MiB |
| Container's peak memory while answering | 678, 692 and 739 MiB | 729, 741 and 793 MiB |

- **The SQL is the same.** Both versions compiled 2,785 queries to identical SQL
  and refused the same 72.
- **The container peaks 44 to 66 MiB higher**, in every round. Round 3 measured
  the processes apart: the compiler, now two processes, held 381 MiB against 294,
  which counts what the two share twice. The query worker held 282 against 270.
- The compiler's share grows with the project, so a larger one may pay more than
  the template does.

**Several publishes in a row.** anfra keeps a data file open for an hour after its
last query, on both versions, so files pile up when a project publishes often.
Eight publishes, 75 seconds apart, with three readers all the time, one anfra
with a limit of 1,796 MiB and DuckDB with 428 MiB for each file, one run each:

| | 0.26.0 | 0.28.0 |
| --- | --- | --- |
| Query worker before the first publish, and after 1 and 2 | 653, 1,132 and 1,617 MiB | 657, 1,142 and 1,542 MiB |
| Killed for memory at publish | 3 and 6 | 3 and 6 |
| Seconds into the run | 244 and 463 | 238 and 469 |
| Failed reads | 174 of 4,435 | 177 of 4,539 |
| 95th percentile of a read | 267 ms | 243 ms |

So the upgrade does not cause these kills and does not cure them. Each publish
adds 400 to 500 MiB, so 50 MiB more is about a tenth of one publish. One run each
cannot show a gap that small: the same query left 623 to 854 MiB held on 0.26.0
alone. The model of this run is tiny, so it says nothing about the compiler.

**A reader who leaves.** Eight times on each version, a heavy query was cut off
after 1.5 seconds. anfra stopped within half a second, and the next query answered in
10 ms.

## Nothing else changes

- **Query cache.** Unchanged and off.
- **anfra-canal and container hardening.** The probe starts 0.28.0 with the
  same user, read-only root, dropped capabilities, limits and tmpfs mounts.
- **Query defaults and closed periods.** The compiler moved, so a number could
  move. None did: `anfra_upgrade_duckdb` captured all 354 template metric and
  golden answers on 0.26.0 and on 0.28.0 from the same code and sample data, and
  the two files are identical, byte for byte.
  `anfra_upgrade_grouped_duckdb`'s grouped answers on 0.28.0 equal the pinned
  digest, and the pinned answers file did not change.
- **Queries in UTC.** anfra still runs queries in UTC; 0.28.0's time zone fix
  is for Data Apps on Windows. The e2e chains answer by day and by month
  through 0.28.0 on DuckDB (`main_duckdb`) and on Postgres (`sample_postgres`),
  and `anfra_upgrade_duckdb` compares every date answer of the template.
- **Hourly update check.** Unchanged: `ANFRA_NO_UPDATE_NOTIFIER=1`.
- **`unique()` paths.** The rule `semantic.unique_source_other_fact` and its
  text hold: `test_unique_source_against_anfra.py` and
  `test_unique_source_shapes_against_anfra.py`, which check the rule's
  predictions against the pinned image, pass (holistics/anfra#210 is still
  open).
- **Pre-aggregates.** 0.28.0 still routes no query to a `PreAggregate`
  (holistics/anfra#185 is open), so the standards still add no aggregate mart.
- **Pull and publish of part of a repo** (0.27.0) is for anfra's cloud, which
  the core does not use.

## The SDK

`@holistics/anfra-sdk` 0.28.0 was published on 22 December at 09:48 UTC. The core
takes a stable release the day it comes out
([dependencies.md](../dependencies.md)). We checked that npm's registry
signatures and its provenance attestation verify, and that the attestation
names anfra's release workflow at tag `v0.28.0`, commit `48041ac3`. It brings
no other new package and no install script.

The api uses only its types: `CoreOperation` still has thirteen operations, and
the api and web type-check unchanged. In the report frame, 0.27.0 dropped the
declaration check (`MountOptions.declaration`), which the host never passed, and
an unknown dataset's error now names the `<meta>` list.

## Image scan

0.28.0 still builds with `golang.org/x/net` v0.59.0 (`go.mod` at the tag), as
0.26.0 did, so holistics/anfra#209 is still open and not solved
([anfra.md](../anfra.md#the-pin-waits-on-an-upstream-golangorgxnet-fix-9-december-2026)).
anfra-canal is a new build, v1.3.0, of the same module.

trivy 0.76.1 on 22 December, on the upstream images and the sidecars they
unpack, finds 0.28.0 no worse than 0.26.0 anywhere:

| Part | 0.26.0 | 0.28.0 |
| --- | --- | --- |
| Debian base | 9 fixable HIGH | none |
| `/usr/local/bin/anfra` | 8 fixable HIGH | the same 8 |
| anfra-canal | 7 fixable HIGH | the same 7 |

Besides `golang.org/x/net` and `klauspost/compress`, both binaries carry Go
standard library advisories that came into trivy's database after 0.26.0 was
scanned, fixed in Go 1.26.12 and 1.27.5.

## Checks

Run on 22 December 2026 on the Linux test hosts, shared with other runs (load
4 to 19 on 12 and 16 cores). Durations are not measurements.

| Check | Result | Duration |
| --- | --- | --- |
| API and web `tsc` against SDK 0.28.0 | passed | under a minute each |
| `MB_PROBE_NO_MEASUREMENTS=1 uv run python stack/probe/run_probe.py` | 19 of 19 observations. Only sample numbers, process names, timings and the new status shape change | minutes |
| `MB_RECORD_ANFRA=1` cassette re-record (metric values, template semantics, anfra check) | 32 passed. Answers differ in row order, times, the data app warning and one compile the template gained on main | minutes |
| `MB_RECORD_WARNING_DECISIONS=1` warning sweep | 11,411 candidates, every static decision agreed with 0.28.0's compile | 456 s |
| e2e `anfra_upgrade_duckdb`, full mode: 0.26.0 against 0.28.0 | 2 passed; 354 answers identical | 921 s |
| e2e `anfra_upgrade_grouped_duckdb` | 2 passed; equal to the pinned digest | 731 s |
| e2e `main_duckdb` | 34 passed | 1,153 s |
| e2e `sample_postgres` | 35 passed | 25 min |
| API: 71 files named by the change (allowlist, parser, engine, engine errors, masked plans, row plans, masking, run-compiled, compiled SQL store, query and page security tests) | 70 files, 2,709 tests passed. `connection-recovery.test.ts` timed out in its setup at load 19, and passed 6 of 6 alone at load 6 | 806 s |
| Web: report host security, reports, preview parameters | 42 passed | 458 s |
| CLI and stack: anfra check, semantic rules against anfra, metric values, template semantics, image pins, compose, eval image, anfra serving and render, served tables, report previews, render child, policy | 1,357 passed. Two timed out at load 12 on 12 cores, `render_child_security_test.py[lifecycle]` (a Chromium render) and `anfra_serving_security_test.py[volume]` (a `docker exec` during the build). Both passed alone at load 6, with the rest of their files: 36 passed | 2,647 s |
| On main as of 22 December, whose code outside four test files is v0.5.34's: the anfra health check and kill recovery (`engine-oversized.test.ts`), compiled queries, page reads, page and query exports, masking, filter reach, row lists and `test_page_reach.py` | 14 API files and `test_page_reach.py` passed, 0 skipped | 575 s |
| Again on v0.5.34's code with #1010 and #1012: `anfra_upgrade_duckdb` and `anfra_upgrade_grouped_duckdb` | 2 and 2 passed | 954 and 814 s |
| Again on that code: the 11,411 warning decisions, and 99 API test files with exports and page reads | all agree; all passed, 0 skipped | 23 min |
| Again on that code: the web's report tests | 59 of 60 passed. "cancels a query retry timer when the report closes" hung. That is the test's own fault: unchanged, it hung 2 of 12 times on 0.26.0 and never in 12 on 0.28.0 (#1057) | 540 s |
| trivy 0.76.1 on the 0.26.0 and 0.28.0 images and their unpacked sidecars | 0.28.0 no worse anywhere; its Debian base is clean (see Image scan) | minutes |
