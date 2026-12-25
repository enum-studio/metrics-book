# Upgrade anfra and its SDK to 0.30.0

The image and the SDK move from 0.28.0 to 0.30.0, decided on 25 December 2026. It
skips 0.29.0, so this record covers both. Neither release names a breaking change.
One changes how anfra runs here, and the core puts it back:

| Release | Change | What the core does |
| --- | --- | --- |
| 0.29.0 | anfra no longer starts anfra-node with one worker. anfra-node's own default counts: half the machine's cores | Sets `ANFRA_NODE_ENV_ANFRA_WORKERS=1` wherever it starts anfra |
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
half of the machine's cores. The pool starts with one worker and adds more while
requests wait. Each keeps its own copy of the project's compiled program.

`mb sizing` already runs one anfra per core of its share, at most 8, and gives each an
even part of the memory on the measure of one compiler. On a 16-core machine the new
default would allow 8 workers in each of 8 processes, all inside the same memory
limits. A process that passes its limit is killed. So the project image sets one
worker, as before, and `mb check`, the template's script and the tests start anfra the
same way. A test reads the running image's pool and refuses any other number.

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
another, `pool_eviction_interval_s`, both in a data source's `settings`. They
apply to DuckDB files too. A shorter hour should lower that growth, but a file that is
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
