# Making the full run fit 30 minutes

Goal: `mb check --all --e2e` finishes in 30 minutes, aiming for 20, on a 12-CPU
machine. This page holds the data behind each step, what each step is predicted
to save and where it stands. The predictions come from recorded runs and the
simulator, never from re-running the suite (`apps/cli/scripts/simulate_full_run.py`,
see the README here).

## What the recorded runs say

Two recorded runs on the 12-CPU, 32 GB Linux test VM: the full run at `da41099`
(7 December 2026, 126 checks, 7 hours) and the 0.1.2 release gate (8 December,
stopped at 3 h 40 min with 98 of 126 checks done).

- **The run was serial.** The 98 finished checks added up to 26,886 s and 42,354
  CPU-seconds (host processes 14,479, containers 27,875), so on average 3.2 of
  12 CPUs were busy. From minute 30 on, one or two checks ran at a time.
- **Why.** Admission counted container CPU *limits* against a budget of 24. An
  e2e stack declares 9.5 and measured 0.65 to 1.97 (31 groups); a runner or CLI
  shard declares 17.8 and measured 0.5 to 2.4. Two stacks, or one shard, filled
  the budget.
- **The work does not fit 30 minutes even when the machine is full.** The two
  runs together hold 76,500 CPU-seconds: 106 minutes of 12 busy CPUs. Order
  cannot go below that; the work has to shrink.

Where the work is (CPU-seconds, host plus containers, best figure per check):

| Part | Checks | CPU-seconds | Share |
|---|---|---|---|
| e2e groups | 32 | 39,200 | 51% |
| `pytest apps/cli` shards | 5 | 14,500 | 19% |
| `pytest stack/runner` shards | 9 | 13,200 | 17% |
| vitest shards | 15 | 4,700 | 6% |
| scanners | 6 | 2,200 | 3% |
| everything else | 59 | 2,700 | 4% |

Docker daemon CPU (image builds) is in none of these: the daemon is not one of
the check's processes or containers. Each e2e group builds its own project
images (about 150 s of the controller's time at 7 December, cache warm).

## Steps, in order of expected gain

| # | Step | Predicted | Status |
|---|---|---|---|
| 1 | Admit e2e groups and shards at measured CPUs, not limits (D13) | 403 to 112 min by the simulator at 8 slots | PRs 174 and 175 |
| 2 | A full run keeps every security test, the e2e groups that hold one and the core path on each warehouse; the rest runs on release runs (`checks/full_run.py`, `FULL_RUN_GROUPS`; every cut in `test-cuts.md`) | 112 to 59 min; CPU work 30,300 s | this PR |
| 3 | `jobs_packages_security_test::test_documented_lock_installs_on_both_jobs_architectures` holds `stack_tests: other` at its 1,800 s deadline on the VM: it builds the whole runner image for both architectures, the foreign one emulated. It waits on that emulated core: its critical path is `deps` (`uv sync` with bytecode compilation), then the chromium stage. `--memory=512m` is a no-op for BuildKit and the two legs already ran side by side. The host's architecture now uses the shared `testkit.core_image`; the emulated core leaves out the report browser and the venv's bytecode | 59 to 56 min | PR 186; not yet run on the VM, the next release run confirms it |
| 4 | Make the heaviest security proofs cheaper without loosening them: share setup through `stack/testkit`, smaller data where the property does not depend on size, fewer per-worker containers | each 1,000 CPU-seconds saved is about 1.4 min at 12 CPUs | PRs 185, 187, 188 and 192 take out about 3,000 to 3,300 CPU-seconds, about 4 to 4.5 min, nothing measured less but the sample chain's pages; the other 6,000 are real work the proofs check (see the table). Not yet run on the VM, the next release run records it |
| 5 | Prune the release-only tests by reading them (the `lean-tests` method: past, nothing, implementation, copy) | release time, not the full run's | open |

Step 4's candidates, CPU-seconds in the full run (host plus containers, recorded):

| Check | CPU-seconds | What holds it | Step 4 |
|---|---|---|---|
| e2e `scale_1_postgres` | 2,275 | one case, `volume_previews_security_test`, on a scale 1 chain | kept: the High volume proof keeps scale 1 data, the monitored stack and the chain (`test-cuts.md`, phase 4); its host polling is in the next row |
| all e2e groups | | host-side polling: `compose ps`, `docker inspect` and a fresh `compose exec python` every 0.5 s while a run waits | PR 185: one read-only connection inside the jobs container waits for the run; about 1,000 to 1,300 |
| `pytest stack/runner: serving` | 1,821 (est.) | 504 serving and export security cases | PR 188: one relayed operator session per worker; about 50. The rest is native DuckDB work and one Postgres backend per connection, which the cases check |
| e2e `sample_postgres` | 1,677 | the Postgres chain; 10 policy tag security cases ride on it | PR 185: now also holds the preview case below; its pages, blocks, goals and shell renders are left out (`test-cuts.md`) |
| e2e `main_policy_duckdb` | 802 to 846 | `preview_store` and `policy_tags` security cases, about 70 s of tests on a stack of their own | PR 185: folded back into `main_duckdb`; about 700 |
| `pytest stack/runner: syncs` | 1,571 | 715 sync security cases | PR 192: one sync-service host and policy Cerbos per worker, a case per session; about 300 |
| `pytest stack/runner: warehouses` | 1,314 (est.) | 658 warehouse security cases | nothing found: native DuckDB and Postgres work the cases check |
| e2e `scale_1_duckdb` | 1,299 | the same volume case on DuckDB, and the dbt memory bound | kept, as `scale_1_postgres` |
| `vitest apps/api: routes` | 1,254 | route authorization; 84% of the API's Postgres tests are security files | nothing inside the shard: the cost is `mb` start-up, about 0.4 to 0.75 CPU-seconds a call. Lazy imports in `apps/cli` are the lever; a fork server was refused because it shares an environment between calls |
| `pytest apps/cli: project` | 1,225 (est.) | 3,853 security cases | PR 187: the fake Infisical starts without site; about 75. Next lever: a leaner fake for `test_internal_infisical_scope_refuses_launcher_controls`, 30% of the cost |
| e2e `previews_postgres` | 981 | one case, `full_template_previews_security_test` | PR 185: runs last on `sample_postgres` against one report; about 900 |

"est." scales the shard's recorded CPU by its share of tests that are security
tests, which is what the full run keeps.

After step 3 the work is about 30,000 CPU-seconds, 42 minutes at 12 busy CPUs,
and the simulator puts the run at 56 minutes on 8 slots. Every remaining
second is a security proof, lint, a type check, a scanner or a unit suite, so
30 minutes needs step 4 to take about 9,000 CPU-seconds out of those proofs.
Martin chose that over leaving security tests out of the full run (8 December
2026).

Step 4 found about a third of the 9,000 without loosening a proof, which puts the
work near 27,000 CPU-seconds, about 37 minutes at 12 busy CPUs. The simulator
reads recorded wall time, so it shows the gain only after a VM run records it.
The levers left in the table are small (`mb` start-up, a leaner fake
Infisical); the rest of the 9,000 is the scale 1 chains and container work the
proofs check, so 30 minutes now needs a decision on what the full run keeps.

## How to check a step

1. `mb check --all --e2e --dry-run --json --jobs 8 > plan.json`, then
   `uv run python apps/cli/scripts/simulate_full_run.py --plan plan.json --seconds 'NAME=SECONDS'`
   with the changed check's new figure from `mb check --only "<name>" --json`.
2. Compare the simulator's total with the work: `cpu_ms + container_cpu_ms` of
   every check, divided by the CPUs. A schedule within 10% of that has nothing
   left to win from ordering.
3. The next release's `mb check --all --e2e` run is the confirmation. Its
   progress file gives the total and `busy_cpus` and `load` give the machine's
   side. Record them in the table above.
