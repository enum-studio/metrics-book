# Host sizing, part 2: every engine follows the host, 10 December 2026

Status: draft for Mira's approval. Martin asked for it on 10 December 2026:
the stack must run well on any host, from an 8 GiB machine to an 800 GiB one,
with full control an agent can understand and drive ("Don't add stupid
restrictions"). Part 1 is PR #321 (`mb sizing`, merged as 8de1ce8). This
part is the list its decision left out (`docs/decisions/runner.md`, "The
stack's limits follow the host", "Not covered"). D1 to D14 are the spec
writer's recommendations.

## The goal

Every engine in the stack uses what the host gives it, and says so. On a
32 GB VM today, jobs gets 19 GiB while Postgres keeps 1 GiB and one core, its
settings are Postgres's defaults, dbt runs 4 threads, the disk guards are
fixed at 2 GiB and 8 GiB, and nothing tells an operator that the host was
resized since the stack was sized. After this part:

- Postgres is a sized service, and its memory and parallel settings follow
  its limit.
- The split knows the warehouse: on `postgres` the warehouse engine is
  Postgres, so Postgres gets the build share, not jobs.
- dbt threads, dlt's normalize workers and Postgres load jobs follow the
  host, where a measurement says they help.
- The disk guards follow the disk.
- A step that runs out of memory fails with a code, the numbers and the pin
  that would fit, and never takes the worker with it.
- `mb sizing check`, `mb check` and `mb verify` report sizing and drift.
- Alerts fire on a container near its limit, on an OOM kill and on drift.
- A p95 measurement shows serving keeps its latency while a build runs.
- The docs walk through three hosts: the 8 GiB demo, the 32 GB test VM and
  an 800 GiB machine.

Out of scope: anfra settings that anfra does not have (D6), Kubernetes or
platform-set limits, IO weights (`io.weight` needs BFQ, which cloud VMs do
not run), and anfra started by `mb secrets start` under Infisical, which
stays at its floor until the host launcher's allowlist gets its own review.

## What exists

From part 1, in `apps/cli/src/metrics_book/sizing.py` (967 lines):

- `size(host, settings, deployment=, neighbours=, fixed_mib=)` returns a
  `Sizing`: the budget (`MB_STACK_MEMORY`, `MB_STACK_CPUS`), the CPU mode
  (`MB_STACK_CPU_MODE`), and memory and CPUs for `JOBS` and `ANFRA`, each a
  `Value` with source, rule, bounds and setting.
- Every other service keeps its compose limit; `fixed_services_mib()` sums
  them over `compose.yml` and the gateway overlay: 3,488 MiB, of which
  Postgres is 1,024.
- `mb sizing apply --to FILE` writes `MB_HOST_*` to a file of its own;
  compose takes a pin (`MB_JOBS_MEMORY`) first, then `MB_HOST_JOBS_MEMORY`,
  then the floor. `mb dev up` writes `.metrics_book/state/dev/sizing.env` on
  every start (`dev/stack.py` `write_sizing`) from half the Docker host.
- Refusals: `sizing.host_too_small`, `sizing.stack_budget_exceeds_host`,
  `sizing.budget_below_minimum`, `sizing.pins_exceed_budget`,
  `sizing.value_invalid`, `sizing.setting_unknown`, `sizing.env_file_foreign`,
  `sizing.docker_unreachable`.
- Compose: serving has `cpu_shares: 2048`, jobs 256 and `oom_score_adj: 500`;
  api, Postgres and anfra carry memory reservations.

Elsewhere:

- Postgres runs `pgvector/pgvector:pg18` with `-c` flags for JIT, logging,
  `pg_stat_statements`, autovacuum and the hba file, `shm_size: 256m`, and
  limits `1g` and `1.0` CPU. Every memory setting is Postgres's default:
  `shared_buffers` 128 MB, `work_mem` 4 MB, `max_connections` 100.
- `warehouse.settings.threads` in `stack.yml`, default 4
  (`warehouses/__init__.py` `threads`), is dbt's thread count on `duckdb` and
  `postgres` and DuckDB's thread count during a load.
- `load.py` sets `NORMALIZE__WORKERS=1`. `postgres.py` loads with
  `LOAD_JOBS = 4` statements of 1 MiB at once, measured against the 1 GiB
  container (runner.md, "The postgres server's memory").
- `DUCKDB_HEADROOM_BYTES`, default 1 GiB, is what a duckdb build leaves of the
  jobs limit outside DuckDB (#318, Rune). The jobs image sets
  `DUCKDB_JE_MALLOC_CONF` so freed pages go back to the kernel.
- `BUILD_DISK_FLOOR_BYTES` (2 GiB) and `LOAD_SCRATCH_CEILING_BYTES` (8 GiB)
  are fixed defaults in compose.
- A step's child that dies by a signal fails its step as `pipeline_failed`
  with the exit code; nothing says it was memory. The kernel picks the OOM
  victim inside the jobs cgroup by size, so the worker can be the one it kills.
- `stack/monitoring/host_metrics.py` already exports each service's memory
  use and CPU from `docker stats`, but not its limit or an OOM kill.
- The API's doctor (`apps/api/src/services/ops-health.ts`) turns host
  inventory into the `containers` and `crash_dumps` checks that `mb verify`
  reads.
- anfra 0.25.1 (9 December 2026) documents no memory, thread, worker or pool
  setting. Its DuckDB data source takes DuckDB settings after `?` in the path
  (`?access_mode=read_only`, which the worker already writes).

## Decisions

### D1. Postgres is a sized service

`POSTGRES = Service("postgres", floor_memory_mib=1024, floor_cpus=1)` joins
`JOBS` and `ANFRA` in `SIZED`. Compose's limits become
`${MB_POSTGRES_MEMORY:-${MB_HOST_POSTGRES_MEMORY:-1024m}}` and the same for
CPUs, and its reservation stays 512 MiB. The fixed services drop to
2,464 MiB. The pins `MB_POSTGRES_MEMORY` and `MB_POSTGRES_CPUS` join the
settings, with the same checks as the other pins.

At the floor nothing changes: an 8 GiB host still gives Postgres 1,024 MiB
and the limits still add up to 8,096 MiB with the gateway overlay.

Why: on `postgres` it is the warehouse and does every build and every query;
on `duckdb` it holds the app's state, audit and runs, which grow with use.
The restore sandbox keeps its fixed limit: it restores one backup, never
serves.

### D2. The split follows the warehouse

The engine that builds gets the build share. `size()` takes the warehouse
type, read from the project's `stack.yml` through the project format
(`mb sizing` gets `--project-dir`, default `.`, the folder the operator
already runs compose from; `mb dev up` passes its root). The pool is the
budget less the fixed services.

| warehouse | Postgres | anfra | jobs |
|---|---|---|---|
| `duckdb`, `bigquery`, `snowflake` | a sixteenth of the pool, 1 to 16 GiB | a quarter of the rest | the rest |
| `postgres` | the rest | an eighth of the pool | an eighth of the pool |

Each keeps its floor (1,024, 2,048 and 2,560 MiB). On the cloud warehouses
jobs keeps the duckdb split because dlt still extracts and normalizes there.
The 16 GiB top on `duckdb` is a default, not a bound: `MB_POSTGRES_MEMORY`
pins any value that fits.

CPUs, share mode: Postgres, like anfra, gets every budget core, since its
weight already puts serving first. Cap mode: on `duckdb` Postgres gets an
eighth of the budget's cores (at least 1); on `postgres` it gets the budget
less 2 and jobs gets 2.

| host | warehouse | Postgres | anfra | jobs |
|---|---|---|---|---|
| 8 GiB, 2 CPUs | any | 1,024 MiB | 2,048 MiB | 2,560 MiB |
| 32 GB, 8 CPUs | `duckdb` | 1,726 MiB | 6,476 MiB | 19,428 MiB |
| 32 GB, 8 CPUs | `postgres` | 20,724 MiB | 3,453 MiB | 3,453 MiB |
| 800 GiB, 96 CPUs | `duckdb` | 16,384 MiB | 187,288 MiB | 561,864 MiB |
| 800 GiB, 96 CPUs | `postgres` | 574,152 MiB | 95,692 MiB | 95,692 MiB |

A project whose `stack.yml` cannot be read refuses with
`sizing.project_unreadable`, naming the file and suggesting `--project-dir`.

Rule 11 holds: the runner still learns nothing about the warehouse from
sizing. The CLI reads `stack.yml` as `mb build` does, through the project
format (rule 16).

### D3. Postgres's settings follow its limit, after pgtune

Postgres's memory and parallel settings come from its limit `L`, its CPUs `C`
and `max_connections` `N`, using pgtune's data warehouse profile
(github.com/le0pard/pgtune, MIT; credited in the decision). They are written
as `MB_HOST_POSTGRES_*` and reach the server as `-c` flags in compose, each
with today's value as its fallback, so an unsized deployment runs exactly as
now.

| setting | rule | at the floor (1 GiB, 1 CPU) | 20,724 MiB, 8 CPUs |
|---|---|---|---|
| `shared_buffers` | `L / 4` | 256 MB | 5,181 MB |
| `effective_cache_size` | `L * 3 / 4` | 768 MB | 15,543 MB |
| `maintenance_work_mem` | `L / 16`, 64 MB to 2 GB | 64 MB | 1,295 MB |
| `work_mem` | `(L - shared_buffers) / (3 * N / 4) / per_gather`, 4 MB to 2 GB | 4 MB | 51 MB |
| `max_worker_processes` | `max(8, C)` | 8 | 8 |
| `max_parallel_workers` | `C` | 1 | 8 |
| `max_parallel_workers_per_gather` | `min(4, ceil(C / 2))` from 4 CPUs, else 2 | 2 | 4 |
| `max_parallel_maintenance_workers` | `min(4, ceil(C / 2))` | 1 | 4 |
| `max_connections` | `MB_POSTGRES_MAX_CONNECTIONS`, default 100 | 100 | 100 |
| `shm_size` (compose) | `max(256m, L / 4)` | 256m | 5,181m |

One departure from pgtune: `work_mem` divides by a quarter of
`max_connections`, not all of them, because the stack's pools are mostly
idle; pgtune's own formula gives 12 MB on the 32 GB row. Lowering
`MB_POSTGRES_MAX_CONNECTIONS` raises `work_mem`, and `mb sizing show` says
so in the rule. Its bounds: at least the sum of the stack's pools plus 10
(computed at build time from the api, runner and exporter pool sizes), at
most 10,000.

`shared_buffers` at the floor rises from 128 MB to 256 MB, the one change on
the smallest host. `scale_1_postgres` and `sample_postgres` at the floor
prove it (Acceptance); if either is killed for memory, the floor keeps
128 MB and the rule starts at 2 GiB.

Every other Postgres setting stays: JIT off, logging, autovacuum, the hba
file. A setting sizing does not own is the compose override's, as today.

### D4. dbt threads: measure DuckDB, derive Postgres

`warehouse.settings.threads` in `stack.yml` still wins when a project sets it.
When it does not, the default comes from the jobs environment, `DBT_THREADS`,
which compose sets from `MB_HOST_DBT_THREADS` (fallback 4). `threads()` in
`warehouses/__init__.py` reads it; nothing outside `warehouses/` does.

- `postgres`: `max(4, min(Postgres's CPUs, N / 4))`. The SQL runs in
  Postgres, and dbt's own process is small; more threads than cores only
  queue.
- `duckdb` and the cloud warehouses: 4, until measured. DuckDB parallelises
  inside each query, and untracked memory grows with concurrent queries
  (Rune, #318), so more dbt threads may cost memory and gain nothing. The
  measurement (Plan, task D) builds the template at scale 1 with threads 1,
  2, 4 and 8, with jobs at 2,560 MiB and at its 32 GB size, and records build
  time and the jobs cgroup's `memory.peak`. The rule becomes the smallest
  thread count within 5% of the fastest, at each size, and the decision
  records it.

`DUCKDB_HEADROOM_BYTES` keeps its meaning and stays Rune's. Proposed, his
call: its default becomes `max(1 GiB, jobs limit / 8)`, sized as
`MB_HOST_DUCKDB_HEADROOM_BYTES` with the existing name as its pin, if the
same measurement shows untracked memory above 1 GiB at the large size.

### D5. dlt workers

- Normalize workers, `LOAD_NORMALIZE_WORKERS` in jobs, from
  `MB_HOST_LOAD_NORMALIZE_WORKERS`: `min(jobs CPUs, jobs memory // 4 GiB)`,
  at least 1. At the floor it is 1, as today. `load.py` sets
  `NORMALIZE__WORKERS` from it; projects still cannot
  (`pipelines.settings_invalid` stands). Kept at 1 unless the scale 1 load
  with 4 workers at the 32 GB size is at least 20% faster with a peak inside
  the jobs limit less the DuckDB budget.
- Postgres load jobs, `POSTGRES_LOAD_JOBS` in jobs, from
  `MB_HOST_POSTGRES_LOAD_JOBS`: `max(4, min(2 * Postgres's CPUs,
  (L * 3 / 4) / 256 MiB))`. Each 1 MiB statement costs the server about
  64 MiB (the measured 4 jobs peaked at 268 MiB), so the memory term keeps a
  quarter of Postgres free. 4 at the floor, 16 on the 32 GB row.
  `postgres.py` reads it in place of `LOAD_JOBS`.
- `extract_workers` stays the project's per package: it depends on the
  source, not the host.

### D6. anfra: nothing to set but its DuckDB

anfra 0.25.1 documents no memory, worker, thread, pool or cache-size setting,
and its query cache stays off (`docs/decisions/anfra.md`). Its container limit
remains what bounds it. On `duckdb`, the data source the worker writes gains
`threads=<anfra CPUs>` and `memory_limit=<three quarters of anfra's limit>`
after the `?`, from `ANFRA_DUCKDB_THREADS` and `ANFRA_DUCKDB_MEMORY` in jobs
(sized as `MB_HOST_ANFRA_DUCKDB_*`), so a 96-core host does not run 96 DuckDB
threads in a 24-core container. Only if a probe on the VM shows anfra applies
them (the anfra process's thread count under a query, and a query that needs
more than the limit spilling instead of being killed). If it does not, this
is left out and the decision names it.

The worker's parser that reads a run back from the path
(`duckdb.py`, `?access_mode=read_only`) learns the longer suffix.

### D7. Disk follows the disk

`mb sizing` measures the filesystem holding Docker's root directory (`docker
info`'s `DockerRootDir`, then `statvfs`) when it runs on the Docker host,
which is where the operator runs compose. Under `mb dev up` on a Mac the
Docker VM's disk cannot be read this way, and the defaults stay.
`--host-disk 500g` sizes by hand, like `--host-memory`.

| setting | rule | bounds | pin |
|---|---|---|---|
| build disk floor | `max(2 GiB, disk / 20)` | 1 GiB to half the disk | `BUILD_DISK_FLOOR_BYTES` |
| load scratch ceiling | `max(8 GiB, disk / 8)` | 1 GiB to the disk less the floor | `LOAD_SCRATCH_CEILING_BYTES` |

Compose reads `${BUILD_DISK_FLOOR_BYTES:-${MB_HOST_BUILD_DISK_FLOOR_BYTES:-2147483648}}`
and the same for the ceiling, so the existing names become the pins. A floor
of 5% sits under the monitoring alert at 10% free, so the alert fires before
a build refuses. Volumes on another disk (`LAKE_URI`, a bind mount) keep the
floor computed for Docker's disk; the floor check already reads each one.

### D8. Swap: no container swaps

Every service gets `memswap_limit` equal to its memory limit, from the same
expression, so a container never swaps. DuckDB and Postgres spill to disk on
their own terms; a swapping serving container misses its latency, and a
swapping build is slower than DuckDB's own spill. Swap on the host stays the
OS's. `mb sizing show` reports the host's swap (`SwapTotal` from
`/proc/meminfo` on the Docker host, `null` where it cannot be read) and
nothing uses it. Compose's handling of `memswap_limit` beside
`deploy.resources.limits` is checked with `docker compose config` in a test;
a kernel without swap accounting ignores it, as Docker warns.

### D9. Host classes are labels, not rules

`mb sizing show` reports a class from the budget: `small` below 16 GiB,
`medium` below 128 GiB, `large` from there. No rule reads it: every value
stays a formula of the host with bounds, so a 15 GiB host and a 17 GiB one
differ by their numbers, not by a cliff. The class names the docs' scenarios,
the alerts' descriptions and the e2e groups' intent (`scale_1_duckdb` pins
`MB_JOBS_MEMORY=2560m` to prove `small`).

### D10. A step out of memory fails clearly, and alone

- Each step's child raises its own `oom_score_adj` to 1000 before it runs
  (raising needs no capability). Inside the jobs cgroup the kernel then kills
  the step, never the worker, so the run is recorded and the queue moves on.
- When a step ends by `SIGKILL` and the cgroup's `memory.events` `oom_kill`
  count rose during it, the step's detail carries
  `code: step.out_of_memory`, `limit_mib`, `peak_mib` (`memory.peak`, where
  the kernel has it), `duckdb_memory_limit_mib` and `threads`, and a
  `suggestion`: `mb sizing set MB_JOBS_MEMORY <next>` with `next` the larger
  of 1.5 times the limit and 1.25 times the peak, rounded up to a GiB, or
  `MB_STACK_MEMORY` when that pin would not fit the budget, or fewer threads
  when the measured rule of D4 allows it. The run fails as before; no retry,
  because a rerun at the same size dies the same way.
- A serving container killed for memory restarts (`restart:
  unless-stopped`), as today, and the alert of D12 fires.

### D11. `mb sizing check`, `mb check` and `mb verify` report drift

- `mb sizing check --to FILE` (new) sizes the host again and compares: the
  sized file against what `apply` would write now (the host was resized, a
  neighbour came or went, a setting changed), and the running containers'
  limits (`docker inspect` of the compose project) against the file (it was
  applied but nothing was recreated). Exit 0 when all match, 1 with
  `sizing.drift`, listing each variable with `sized`, `now` and `running`,
  and the suggestion `mb sizing apply ...` then `dc up -d` with the services
  that differ. `--json` as every command.
- `mb check` gets a `sizing` check that needs no Docker: it sizes each
  scenario host (8 GiB with 2 CPUs, 32 GB with 8, 800 GiB with 96) for each
  warehouse against the core's compose files, or a project's generated
  `compose.yml`, and refuses `sizing.scenario_unfit` when the limits exceed a
  budget above the floors, a Postgres setting does not fit its limit
  (`shared_buffers + maintenance_work_mem` above `L / 2`), a service lacks a
  memory limit or `memswap_limit`, or a sized service's compose expression is
  not its `Service`'s. Its `--json` details are the scenario table, the same
  one the docs page shows (a test keeps them equal).
- `mb verify` gets a `sizing` doctor check. `mb sizing apply` writes
  `MB_HOST_SIZED_FOR=<memory MiB>m/<CPUs>`, compose puts it on jobs as the
  label `io.metricsbook.sizing`, host inventory exports it, and the doctor
  compares it with the host's `node_memory_MemTotal_bytes` and CPU count. It
  fails when the memory differs by more than 5% or the CPUs differ, or when
  the label is `unsized` on a host above 8 GiB, with code
  `verify.sizing_drift` and the `mb sizing apply` suggestion.

### D12. Alerts on limits

Host inventory (`host_metrics.py`) adds, per service, from `docker inspect`
fields it already reads in bounded form:
`metrics_book_container_memory_limit_bytes`,
`metrics_book_container_cpu_limit`, `metrics_book_container_oom_killed` (from
`State.OOMKilled`) and `metrics_book_container_sizing_info{sized_for}` (the
label, refused unless it matches `\d{1,7}m/\d{1,4}(\.\d{1,2})?|unsized`). New
alerts:

- `metrics_book_container_memory_near_limit`: a serving service (api,
  Postgres, anfra, Cerbos) above 90% of its limit for 15 minutes. jobs is
  left out: DuckDB fills its budget by design.
- `metrics_book_container_oom_killed`: any service's flag turns on.
- `metrics_book_sizing_drift`: the D11 comparison holds for 30 minutes.

Each alert's description names the command that fixes it.

### D13. A p95 proof under load

A measurement, not a test: a test with a timing threshold fails on a busy
machine, and a test must not depend on what else the machine runs. `stack/e2e/serving_p95.py`
starts a stack at scale 1, sends 300 requests for the sample's home page and
two report pages through `/api/v1` at 4 at a time, idle and then while a full
chain build runs, and prints p50, p95 and p99 for each as JSON. It runs on
the test VM at two sizes: the stack's own (`medium`) and the 8 GiB scenario
pinned with `MB_STACK_MEMORY=6876m MB_STACK_CPUS=2` (`small`). The target is
p95 under a build at most 1.5 times idle p95 at both sizes. A miss is a
finding for the CPU weights or the cap mode, fixed in this PR or recorded
with the numbers. The results go in the decision with the load and SHA.

### D14. Scenario docs

`apps/docs/src/content/docs/deploy/sizing.md`, a new page beside `vm.md`:
what sizing does, the three hosts (the 8 GiB public demo, the 32 GB test VM,
an 800 GiB machine) on both warehouses, each with its `mb sizing show
--host-memory ... --host-cpus ... --json` excerpt, what to pin when, and how
to read `sizing.drift` and `step.out_of_memory`. Its tables come from the
same scenario function as the `mb check` check, and a test keeps them equal.
`vm.md`, `dokploy-coolify.md`, the CLI reference, the refusal codes page and
the project's `AGENTS.md` managed block point to it.

## Names this part adds

Settings, in the stack env file through `mb sizing set`:
`MB_POSTGRES_MEMORY`, `MB_POSTGRES_CPUS`, `MB_POSTGRES_MAX_CONNECTIONS`, and
`BUILD_DISK_FLOOR_BYTES` and `LOAD_SCRATCH_CEILING_BYTES`, which become
sizing settings with their existing names.

Sized, in the sized file: `MB_HOST_POSTGRES_MEMORY`, `MB_HOST_POSTGRES_CPUS`,
`MB_HOST_POSTGRES_SHARED_BUFFERS`, `MB_HOST_POSTGRES_EFFECTIVE_CACHE_SIZE`,
`MB_HOST_POSTGRES_MAINTENANCE_WORK_MEM`, `MB_HOST_POSTGRES_WORK_MEM`,
`MB_HOST_POSTGRES_MAX_CONNECTIONS`, `MB_HOST_POSTGRES_MAX_WORKER_PROCESSES`,
`MB_HOST_POSTGRES_MAX_PARALLEL_WORKERS`,
`MB_HOST_POSTGRES_MAX_PARALLEL_WORKERS_PER_GATHER`,
`MB_HOST_POSTGRES_MAX_PARALLEL_MAINTENANCE_WORKERS`, `MB_HOST_POSTGRES_SHM`,
`MB_HOST_DBT_THREADS`, `MB_HOST_LOAD_NORMALIZE_WORKERS`,
`MB_HOST_POSTGRES_LOAD_JOBS`, `MB_HOST_ANFRA_DUCKDB_THREADS`,
`MB_HOST_ANFRA_DUCKDB_MEMORY`, `MB_HOST_BUILD_DISK_FLOOR_BYTES`,
`MB_HOST_LOAD_SCRATCH_CEILING_BYTES`, `MB_HOST_SIZED_FOR`. The secrets
manifest reserves them all, as it does part 1's.

Refusal codes: `sizing.project_unreadable`, `sizing.drift`,
`sizing.scenario_unfit`, `verify.sizing_drift`. Step detail code:
`step.out_of_memory`.

Every sized value keeps part 1's shape in `--json`: value, source, rule,
bounds and the setting that pins it, or for a derived value the setting that
moves it.

## Security review scope

- Compose: Postgres's `-c` values and `shm_size` come from env. Each is one
  argv element, so no value adds a flag, and only `mb sizing apply` writes
  them, under its grammar. The test reads `docker compose config` for an
  unsized and a sized file and refuses any other interpolation.
- `host_metrics.py` reads two more inspect fields and one label, bounded by
  pattern, on a sensitive surface (`stack/monitoring/AGENTS.md`); no env,
  no cgroup files, no host-root mounts.
- The doctor's new check reads only host inventory metrics.
- Step children raise their own `oom_score_adj`. Lane isolation, the sync
  lane's quiescence and the step environment allowlist are unchanged; the
  three new jobs variables join the public allowlist, the mistake #318 made
  and #323 fixed.
- The secrets manifest reserves every new name.

`docs/security/threat_model.md` changes only if the reviewer finds a moved
boundary; none is expected.

## Acceptance

On the test VM, one proof per SHA, light set first:

1. `mb check` passes, with the `sizing` check's scenario table in its
   `--json`.
2. Floors unchanged at the smallest size: `main_duckdb` and `scale_1_duckdb`
   pass, and `sample_postgres` and `scale_1_postgres` pass with the 8 GiB
   scenario pinned, the jobs and Postgres cgroups' `memory.peak` recorded.
3. The VM at its own size on `postgres`: `scale_1_postgres` passes with
   Postgres sized, and the dbt build's wall time is recorded beside Theo's
   baseline (variant days grid: 150 to 234 s at scale 0.1).
4. D4's thread sweep, D5's normalize comparison and D6's anfra probe, each
   recorded in `docs/decisions/runner.md` with load and SHA, and each rule
   set from its result.
5. D13's p95 at both sizes, recorded.
6. A forced OOM (`MB_JOBS_MEMORY=1g` at scale 1 on `duckdb`, the headroom at
   its 512 MiB minimum) fails the build step with `step.out_of_memory`, the
   worker alive and the next run accepted.
7. `mb sizing check` on the VM: 0 after apply, 1 with `sizing.drift` after
   `mb sizing set MB_STACK_MEMORY 50%` without apply, 1 after apply without
   recreate.
8. The touched security tests pass: sizing, compose, host metrics,
   monitoring compose, lane process and sync environment names.
9. Opus security review approved; CI green.

## Plan

One PR on `claude/host-sizing-2`, built in this order so each part can be
checked alone:

- A. CLI and compose: D1, D2, D3, D7, D8, D9, D11's `mb sizing check` and
  `mb check` check, the names, refusals, `--help`, the AGENTS block. Light
  set.
- B. Runner: D4's `DBT_THREADS` default, D5, D6's data source settings, D10.
  Light set plus the runner shards touched.
- C. Monitoring, doctor and verify: D11's doctor check, D12.
- D. VM: the measurements and proofs of Acceptance 2 to 7, one SHA after
  A to C land on the branch, then a second SHA only if a measured rule
  changes code.
- E. Docs: D14, `docs/decisions/runner.md` rewritten for what was built and
  measured, the changelog and upgrade note (the generated `compose.yml`
  changes: `mb upgrade` rewrites it, then `mb sizing apply` and
  `dc up -d`).

Coordination: Rune owns `duckdb_memory_limit` and the headroom (D4); Lena is
profiling the variant days grid on Postgres at 1 CPU and 1 GiB, which stays
the floor case of D3; Kai owns the merge order, and nothing here merges
before 0.5.0 is tagged.

## What would make this wrong

- anfra ships memory, worker or cache settings: set them from anfra's limit
  in D6 and drop the path settings if anfra's own replace them.
- A measurement shows builds and queries need another split or reserve, or
  `shared_buffers` at a quarter starves Postgres's backends at the floor.
- `jobs`, anfra or Postgres moves to a machine of its own, or the platform
  sets limits itself (Kubernetes, Railway).
- DuckDB counts the memory it now holds outside its limit: then dbt threads
  can follow the cores on `duckdb` too, and the headroom can shrink.
