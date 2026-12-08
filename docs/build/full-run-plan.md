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

Savings are minutes of a 12-CPU run, from the recorded CPU-seconds above, so
they add up only until the schedule is CPU bound, which the first step reaches.

| # | Step | Predicted | Status |
|---|---|---|---|
| 1 | Admit e2e groups and shards at measured CPUs, not limits (D13) | 403 to 112 min by the simulator at 8 slots | PRs 174 and the one after it |
| 2 | Proofs that run to the 1,800 s deadline stop early or finish: `reverse_etl_replay` on both warehouses (7,000 CPU-seconds, 9% of the work, both nights) and `jobs_packages_security_test::test_documented_lock_installs_on_both_jobs_architectures` (one test held `stack_tests: other` at its deadline both nights; it builds the whole runner image for both architectures, the foreign one emulated) | about 7 min, and three deadline failures gone | open: both need a diagnosis from a run that shows where they wait |
| 3 | Build each image, project copy and chain once per run, in `stack/testkit`: 12 DuckDB groups run the same project copy and each builds images, starts a stack and runs the chain (560 to 820 s of each group on the VM, per the notes in `e2e_selection.py`) | about 17,000 CPU-seconds, 24 min | open: a chain snapshot restored into each group's stack |
| 4 | Medium and Low e2e groups to a third (`reverse_etl_legacy`, `sample`, `scale_1_*`, `ops*`, `monitoring`, `bootstrap_failure`, `railway`, `demo`: 11,000 CPU-seconds) | about 7,000 CPU-seconds, 10 min | open; each cut goes in `test-cuts.md` |
| 5 | Medium and Low shards of `pytest apps/cli` and `pytest stack/runner` to a third, from their junit files | about 9,000 CPU-seconds, 13 min | open: the per-test times come from `junit_xml` in a run |
| 6 | Group splits so no check passes 10 minutes | none of its own; it keeps each check inside its deadline once the above lands | open |

After steps 1 to 5 the recorded work is about 38,000 CPU-seconds: 53 minutes
at 12 busy CPUs. The rest of the gap to 30 minutes is the per-worker Postgres
and jobs containers the runner and CLI shards each start (step 5 shares them
through the testkit) and the e2e chains themselves (step 3 does not touch the
first chain of each project). Each needs a measurement from a run that records
per-test times; none of it is in the data above.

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
