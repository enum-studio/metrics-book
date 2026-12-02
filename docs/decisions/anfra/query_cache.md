# anfra's query cache: stays off on 0.24.0

Decided 2 December 2026. Every serving path keeps `ANFRA_QUERY_CACHE_ENABLED=0`.

On the pinned 0.24.0 image, a cache hit cannot be served inside the stack.
canal-query's cache engine is DuckDB 1.5.6, and it installs DuckDB's `json` and
`icu` extensions when it connects: about 50 MB of native code, downloaded from
`http://extensions.duckdb.org/` into `~/.duckdb/extensions/`. anfra's networks
are internal, so the download fails and the hit fails with HTTP 500. With a
route out, the hit works, but anfra writes the downloaded code outside its
cache folder. Either way, the gate in the page speed plan fails: the cache
writes somewhere other than its own tmpfs, and here it also needs an outbound
fetch of unpinned code.

This is also why 0.22.0's opt-in cache answered its second request with
`access cache engine: internal error` ([upgrade_0_22.md](upgrade_0_22.md)).

## What was measured

`stack/probe/query_cache_probe.py` runs the pinned image as `stack/compose.yml`
does: UID 1000, a read-only root, all capabilities dropped, no new privileges,
2 GiB, two CPUs, a 64 MiB `/tmp`, and repository state on a 256 MiB `noexec`
tmpfs at `/home/anfra/.anfra/repos`. The marts and data sources file are
read-only volumes. It turns the cache on with `ANFRA_QUERY_CACHE_ENABLED=1` and
asks for it per request with `cache.duration`. The sample is the anfra probe's,
five copies of scale 0.2.

Two runs, on a Mac with Docker Desktop, arm64. Its timings compare a hit with
a miss in the same run; they are not a capacity measurement:

- [`query_cache_probe.json`](query_cache_probe.json): anfra on an internal
  network, as in the stack.
- [`query_cache_probe.open_network.json`](query_cache_probe.open_network.json):
  anfra with a route out, to see the rest of the cache's behaviour.

| Question | Internal network | With a route out |
|---|---|---|
| A repeated query is a hit | No. The miss returns 200 and writes an entry; the hit returns HTTP 500 | Yes, with the same rows |
| Why the hit fails | `Failed to download extension "json" at URL "http://extensions.duckdb.org/v1.5.6/linux_arm64/json.duckdb_extension.gz"` | It does not |
| Without a writable `~/.duckdb` | Also 500: `Failed to create directory "/home/anfra/.duckdb": Read-only file system` | Same |
| What a hit saves (median of 15, anfra's own timings) | Not reached | A whole-table SQL query: 61 ms to 17 ms. A daily AQL query: 20 ms to 15 ms. The compile still runs on a hit (14 and 12 ms); the run is what it saves |
| Writes only in its folder | Not reached | No: `~/.duckdb/extensions/v1.5.6/linux_arm64/{json,icu}.duckdb_extension` and their `.info` files, 49 MB |
| An entry from before a switch, with `min_cached_at` set to the switch | Not reached | Refused: the next query ran on the new marts and answered twice the total |
| The same entry without the bound | Not reached | Served: the old total, after the switch |
| A full tmpfs | Not reached | Not proven. Twelve distinct entries filled 1.8 of 4 MB; every answer was 200, the server stayed healthy, and a repeat was a hit |
| A tmpfs of the cache's own | anfra does not start: Docker makes the parent folders of a nested mount as root, and anfra cannot create its `logs` folder | Same |

### The cache's settings in 0.24.0

From the source at `v0.24.0` (`internal/command/query/input.go`,
`cmd/anfra/host.go`, `internal/querycache/`, `shared/repoconfig/`):

- `ANFRA_QUERY_CACHE_ENABLED`: `1` or `0`, over the repository's
  `query.cache.enabled`.
- Per request, `cache.duration` (at most `168h`), `cache.refresh`,
  `cache.read_only`, `cache.cached_only` and `cache.min_cached_at` (RFC 3339).
  Without a duration and without a repository default
  (`query.default.cache.duration`), a query is not cached.
- `query.cache.max_duration` in `.anfra/config.yml` caps a request's duration.
- No size limit. The design names `ANFRA_QUERY_CACHE_MAX_BYTES`, but 0.24.0
  does not have it: the tmpfs is the only cap.
- `ANFRA_CACHE_QUERY_NAMESPACE` prefixes canal-lake's file names.

Where it lives: `<ANFRA_HOME>/repos/<repo id>/cache/query/`, with
`store.sqlite` (and its WAL) and `lake/<n>.parquet`. anfra creates the store at
startup; canal-lake starts on the first cached query, from the same
`anfra-canal` binary as canal-query, with its socket in a private folder under
`/tmp`. `serve` sweeps expired entries every five minutes. anfra fixes
canal-lake's `STORAGE_ROOT`, so `ANFRA_CANAL_LAKE_ENV_STORAGE_ROOT` cannot move it.

The bound: `cached_at` is when the write began, and a request's
`min_cached_at` refuses any entry with an earlier `cached_at`. The probe
confirms it: an entry is a hit with the bound at its own `cached_at` and a miss
with the bound a millisecond later. A query that began before a switch is
therefore refused by a bound at or after the switch.

A hit announces itself in the answer: `cache: {key, hit, cached_at,
expires_at}`. The API's parsers keep only the fields `types.ts` names, so it
would be dropped.

## What would change this

Any one of these reopens the decision; the probe answers whether it holds:

- An anfra or anfra-canal release whose cache engine needs no extension
  download, or loads `json` and `icu` statically. Run the probe on the new pin:
  the internal-network run must pass `repeat_is_a_hit` and
  `writes_only_in_its_folder`.
- Shipping DuckDB's `json` and `icu` extensions for 1.5.6, pinned by digest for
  amd64 and arm64, in the project's anfra image, with canal-query pointed at
  them (canal reads `DUCKDB_EXTENSION_DIRECTORY`, set through
  `ANFRA_CANAL_QUERY_ENV_`). That adds a dependency and native code the image
  loads, so it needs its own decision and a security review.
- anfra failing open on a cache read error. Today a hit that cannot read the
  cache fails the request, though anfra's design says a cache failure should
  answer uncached.

If the cache is turned on later, the probe's switch result decides the API's
side: send `cache.min_cached_at` on every `core.query`, at or after the time the
served run's switch finished. The publish step's `started_at` is the intent's
time, before the switch, so it is too early; `started_at` plus `wall_ms` is
after it.
