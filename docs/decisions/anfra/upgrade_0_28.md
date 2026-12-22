# Upgrade anfra and its SDK to 0.28.0

The image and the SDK move from 0.26.0 to 0.28.0, in the first core release
after 0.5.31. Martin asked
for it on 22 December 2026, the day 0.28.0 came out. It skips 0.27.0, so this
record covers both releases. Each has one breaking change:

| Release | Breaking change | What the core does |
| --- | --- | --- |
| 0.27.0 | A Data App may use only the datasets its definition lists in `<meta name="anfra-datasets">` | Nothing is refused: the api never names a Data App to anfra. The sample reports now list theirs |
| 0.28.0 | `core.status` answers each sidecar as an object with its `health`, and anfra-node's pool under `sidecars.node.pool` | The api's parser read strings, so every readiness probe and ops health check would have failed. It reads the objects now |

RESULTS_SUMMARY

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
| The compose health check | Unchanged: it reads `anfra status`'s exit code |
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
  is for Data Apps on Windows. DAYS_RESULT
- **Hourly update check.** Unchanged: `ANFRA_NO_UPDATE_NOTIFIER=1`.
- **`unique()` paths.** The rule `semantic.unique_source_other_fact` and its
  text hold: PREDICTIONS_RESULT (holistics/anfra#210 is still open).
- **Pre-aggregates.** 0.28.0 still routes no query to a `PreAggregate`
  (holistics/anfra#185 is open), so the standards still add no aggregate mart.
- **Pull and publish of part of a repo** (0.27.0) is for anfra's cloud, which
  the core does not use.

## The SDK

`@holistics/anfra-sdk` 0.28.0 was published on 22 December at 09:48 UTC, and
the core takes it the same day: the one-day release-age wait is gone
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

## Checks

CHECKS_TABLE
