# Test architecture: light checks on task branches, one full run at merge

Status: decided on 17 November 2026, with the cuts in D8 and the ownership rule in D9.
The implementation is `apps/cli/src/metrics_book/commands/check.py` and `apps/cli/src/metrics_book/checks/`.

Task branches run the light set.
A maintainer runs the full suite once, alone, when a phase reaches `main`.
The whole tier 3 run, including the full sweep, aims at 20 minutes on a quiet developer Mac.
No single check or test command may take longer than 30 minutes.
These are a target and a limit, not a claim that the current suite has met them.
A longer run is a bug to fix by sharing setup or running work in parallel.
Never drop or loosen what a test proves to meet the target (Martin, 17 November 2026).

## What the suite proves

| Layer | Proof | Services |
|---|---|---|
| Static | format, lint, types, scanners, dbt rules and config checks | pinned scanner images where required |
| Unit | logic without external services | none; the API unit project has no service setup |
| Component | each part against real Postgres, DuckDB, dbt, anfra, Cerbos and containers | shared servers, private databases and built fixtures; a private container when its boundary is the subject |
| Stack | deployed wiring, chain, serving, API and MCP answers, warnings, upgrades and previews | grouped stacks, with warehouse coverage declared per module |

Tests use real Postgres, never a mock.
A test proves a product limit at the boundary that enforces it.
It must not depend on host free space, an idle CPU or finishing within a host wall clock under load.
A harness give-up can fail a stuck test; it is not a performance assertion.
A moved or folded assertion, a security assertion above all, is named in the pull request that moves it.
A skipped test is a failed test.
Selection before execution, including rotation and untriggered upgrade proofs, is reported separately.

## Decisions

Each decision gives its reason and when it stops being right.

### D1. One scheduler with a deadline per check

`checks/runner.py` schedules invocations within a slot budget.
The default budget is one slot per CPU, the lower of the Docker engine's and the host's (the host's without an engine), and no more than memory holds.
A slot needs about 1.5 GiB on the host beside a Docker VM and 2 GiB inside the engine (`SLOT_HOST_MIB`, `SLOT_ENGINE_MIB`); on Linux, workers and containers share the host's memory.
`--json` names the CPUs and memory the budget came from and which of them limited it (`budget_basis`).
The default budget counts the CPUs this process may use (affinity and cgroup quota), capped by the Docker engine's. A suite, light runs included, gets the smaller of its default workers and half the slots, with or without `--jobs`, so a 12-slot machine starts 6 workers per suite. `MB_TEST_WORKERS_<SUITE>` is kept as set.
Twice the CPUs was the first default; on 22 November it took a 64 GiB Mac whose Docker VM held 39 GiB to load 109 and 9 GiB of swap at 32 slots.
One slot per CPU has a known cost: the five suites of weight 8 run two at a time, which added about 20 minutes of waiting when it was last measured.
It stops being right if the critical path then passes 30 minutes on a quiet machine; then fewer workers per suite, not more slots, is the next step.
The per-slot figures are estimated from that run; they stop being right when a run that logs memory per minute measures them, and then they take the measured values.
`--jobs N` overrides it; `--jobs 1` runs serially.
The apps/cli tests are two checks, `pytest apps/cli` (everything except `apps/cli/tests/agent_evals`) and `pytest_agent_evals`, each with its own deadline and 8 workers.
Together they were one check that stopped at its deadline after 4,486 of about 11,000 tests, because `agent_evals` took 8,867 of the 13,648 test-seconds in Docker graders, and a slow `agent_evals` hid whether the other tests passed.
A changed file under `agent_evals` selects the second in the light set; any other apps/cli test selects the first.
The first, with `pytest stack/runner`, `vitest apps/api` and `vitest apps/web`, now runs as area shards, each its own check ([D8 D](#d8-prove-each-thing-where-it-can-change-martin-17-november-2026)).
Without expected seconds, test_images is considered first, then heavier ready checks.
Expected seconds come from the duration ledger (`--all` in the core) and, under `--e2e`, from each end-to-end group's planned figure.
With them, test_images is first, then checks expected under 120 seconds, then the rest longest first, so short checks do not wait behind the long suites; a check without expected seconds follows the known ones.
So plain `mb check --e2e` starts the end-to-end groups over 120 seconds before every area check without an expected time.
When the next check in that order does not fit in the free slots, it holds the slots it needs (all running ones when it is heavier than the budget), and a later check starts only if its expected seconds end it before those slots free; a check without expected seconds never starts past the hold.
Declared resources prevent conflicting checks from running together.
An invocation heavier than the budget runs alone.

Every invocation has a 1,800 second deadline.
`MB_CHECK_DEADLINE_SECONDS` may lower it; a value above 1800 is refused.
Expiry kills the process group and fails the check with `check.deadline`.
This is a per-invocation deadline, not a deadline for the whole command.

JSON includes whole-run `duration_ms`, the slot `budget`, each check's `duration_ms` and `started_ms`, and `critical_path`, the last check to finish.
Runs keep their own progress JSONL under `.metrics_book/state/check/`.
A final `finished` record distinguishes a finished run from an interrupted one.
Reason: wall time becomes the critical path instead of the sum, and the 30-minute rule cannot be forgotten.
It stops being right if checks move to several machines.

### D2. Suites use workers and named groups

`checks/registry.py` sets defaults of eight workers for runner, CLI, API, web and e2e, and four for monitoring and `stack/tests`.
`MB_TEST_WORKERS_<SUITE>` overrides a suite's count.
The scheduler accounts for that count as the invocation's weight.
Python suites use xdist with `--dist loadgroup`; the API and web Vitest suites use `--maxWorkers`, so neither picks its own count from the machine's CPUs.
Tests sharing state that cannot be split use an `xdist_group` for that state.
`stack/tests` is one group per file, because its image tags and container names carry the checkout but not the worker, and no two files share a tag.
Fixture names and state paths distinguish checkouts and workers.
Reason: most tests wait on Docker or a subprocess, so parallel workers are nearly free.
A cross-suite exclusive lock was considered and rejected, because each gated test would wait for the longest running test in every suite, and a few dozen of them would add minutes of idle machine.
It stops being right if a test can only pass alone; that test is fixed, not isolated.

### D3. Shared services have one owner

`checks/services.py` lends the API test stack to checks that declare it.
Consumers use private databases and do not tear down a borrowed stack.
The run stops services it started, not services that were already running.
Tests that change cluster-wide state keep their own server or a group that owns that state.
Reason: starting and stopping a compose stack per test was the largest single waste in the CLI suite, and concurrent consumers of a per-checkout stack destroyed each other's state.
It stops being right if two consumers ever need different server configuration; then each gets its own named server.

### D4. Build data once per required state

The runner's `project_snapshots` fixture caches built states per worker and warehouse.
`job_project` copies the project and its warehouse state from the selected snapshot.
DuckDB uses file copies; Postgres uses private database copies.
A test whose subject is a build, publish, prune, rollback or bench operation still runs that operation.
Reason: about 400 dbt subprocesses at several seconds each were most of the runner's 84 minutes.
It stops being right if a test depends on a build it did not run; the copy then has to be made a fresh build, which the test states.

### D5. E2e stacks follow data state and warehouse

`stack/e2e/e2e_support.py` declares stack groups and module order.
`stack/e2e/e2e_selection.py` declares warehouse coverage, operations groups and chain scale.
The main DuckDB group shares its stack across chain, screens, previews, semantic filters and conventions checks.
The anfra comparison has its own 30-minute check. Its four cases share one scale 0.1 publication. When both engine versions are selected, they read the same published marts.
Separate scale-1, sample and operations groups cover the states that need them.
Lifecycle tests keep their own stacks.
Scale-1 groups run at scale 1; other groups use sample scale 0.1, except bootstrap failure at 0.01.
The conftest assigns xdist groups and checks state at module boundaries.
The declarations in code are the complete list; this spec does not keep a second grouping table.
Reason: 15 stacks with up to six chain runs each made e2e 132 minutes.
Groups run side by side so their longest work sets the critical path instead of repeating setup for every module.
It stops being right when Docker's memory cannot hold the groups side by side; the scheduler's weight for e2e then limits how many run at once.

### D6. Keep private containers where the container is the proof

Tests of memory limits, uids, capabilities, network reach or a read-only root keep their own hardened container.
A service needed only to answer requests can be shared at file or worker scope and reset between tests.
Agent-eval sandbox proofs retain containers for distinct verdict paths (D8).
Reason: per-test containers are where the serial suites spent their time, but some are the proof itself.
It stops being right if a borrowed service shows a leak between tests; that test then goes back to its own container.

### D7. Wait for events and retain failure evidence

Poll local state with a deadline and stop when the required event arrives.
Do not use host elapsed-time bounds as proof of a product cap.
Checks retain structured findings and failed test names, including at a deadline.
`--all` prepares test images before suites; a preparation failure names blocked suites under `not_run` and still runs checks that need no test image.
Reason: fixed sleeps and 5-second polls added minutes across thousands of waits.
It stops being right only for a test whose subject is the interval.

### D8. Prove each thing where it can change (Martin, 17 November 2026)

Reason: Measured on 17 November: of the 24,200 e2e test-seconds, the warning sweep file took 9,400 and the two upgrade suites 3,100, and Postgres ran every module a second time. Martin approved three cuts that keep about 99% of what the suite proves in far less time.
Martin ruled on the warning sweep on 18 November 2026.

**A. Rotate numeric warning queries; trigger upgrade contracts by changed inputs.**
Ordinary e2e runs rotate numeric warning queries on both warehouses.
Every run proves all warning decisions at compile level.
Only `MB_WARNING_SWEEP=full` or `MB_TEST_ROTATION=all` selects the full DuckDB numeric sweep.
Postgres keeps the numeric sample even when the full sweep is requested.
Changed inputs deliberately do not select the full numeric sweep.

`checks/e2e_proofs.py` gates `test_anfra_upgrade_contract.py`, `test_anfra_grouped_upgrade_contract.py` and `test_upgrade_from_wheel.py` by their input paths.
The two anfra contracts follow the core, example and bundled Compose files.
The wheel proof follows its declared CLI, API contract, stack, template, standards and dependency inputs.
The result's `triggered` entries name each proof, whether it ran and the matching paths.
An untriggered module is omitted from the invocation.
`test_anfra_upgrade.py` stays in the shared main group; it is not one of those gated modules.
Reason: these proofs compare pinned inputs; with no input changed, a rerun cannot find anything new.
It stops being right if a trigger list misses an input; revisit the list whenever a proof gains an input.

Release verification sets `MB_WARNING_SWEEP=full`, `MB_E2E_UPGRADES=full` and `MB_TEST_ROTATION=all` through `release_proof_environment()`.
`release.py` runs `mb check --all --json`, then `pytest stack/e2e -q -n 4 --dist loadgroup`, stopping at a failure.
`release_dry_run.py` uses the same heavy-proof verification.
The separate release commands do not prove the ordinary full-run target has been met.

**B. Postgres runs what passes through warehouse code.**
Reason: Rule 11 says no code outside `stack/runner/warehouses/` knows the warehouse, so a module whose subject never reaches warehouse code proves nothing new on a second warehouse.
Coverage lives in `MODULE_WAREHOUSES` and `warehouses()` in `stack/e2e/e2e_selection.py`.
Chain, warehouse numbers and other warehouse-dependent paths retain Postgres coverage.
Backup and restore run on DuckDB stacks only since 23 November 2026: the backup reads only `metrics_book` as `backup_reader`, `backup_security_test.py::test_backup_refuses_a_reader_that_can_connect_to_the_warehouse` proves it refuses a role that can reach the warehouse database, and `restore_test_security_test.py::test_restore_refuses_live_targets_before_decryption` proves a restore refuses the warehouse as a live target, both on a server that holds a warehouse database.
Screens and warehouse-independent upgrade paths run on DuckDB.
Preview coverage is explicit: full-template previews use Postgres, template and store previews use DuckDB, and volume previews use both.
Do not infer coverage from a module's category; consult the declarations.
Revisit coverage if a subject begins passing through warehouse code.
It stops being right when code outside `warehouses/` starts depending on the warehouse, which rule 11 already forbids.

**C. Agent-eval graders keep one container case per distinct verdict path.**
Reason: About 165 cases each ran a full `mb check` inside a one-CPU container.
Comparison variants run directly against grader functions.
Sandbox behavior stays in hardened containers.
Each moved security assertion is named in the pull request that moves it and receives a security review.
It stops being right if a variant's verdict depends on the container, in which case that variant keeps its container.

**D. A suite too long for one deadline runs as area shards (3 December 2026).**
`pytest apps/cli`, `pytest stack/runner`, `vitest apps/api` and `vitest apps/web` each run as one check per area of the code, named `<suite>: <area>`, such as `pytest apps/cli: check`.
`SUITE_SHARDS` in `checks/builtin.py` names each shard's folders; `checks/shards.py` turns a package's whole run into one invocation per shard.
One shard of each package, and of each Vitest project, is the rest: it runs the package without the other shards' folders, so a new folder still runs.
A path inside another shard's folder carves that file out of it, such as the restore tests out of `stack/runner/tests/jobs`, and a pytest path may be a pattern such as `tests/sync_*_test.py`; the closest declaration wins.
`apps/cli/tests/checks/test_suite_shards.py` fails when a test file sits in no shard's folders or in two, and when a planned command would run a file in none or two.

| Suite | Shards |
|---|---|
| `pytest apps/cli` | `check` (mb check), `checks` (the checks and their rules), `dev` (dev, ops, remote, release, upgrade, verify), `templates` (the template library and mb init), `project` (the project format and its commands; the rest) |
| `pytest stack/runner` | `warehouses`, `recovery` (backup, restore, rollback), `syncs` (reverse ETL), `publish` (publish and prune), `jobs` (the other jobs), `catalog`, `isolation` (what a lane may reach), `lanes` (the runner's own process; the rest) |
| `vitest apps/api` | `unit`, `serial`, and the parallel project's `services`, `warnings` (the two halves of the warning decision sweep), `routes` (REST, MCP, http, SPA, the anfra proxy) and `access` (auth, access, db, ops; the rest) |
| `vitest apps/web` | `unit`, and the stack project's `stack_admin`, `stack_catalog` and `stack_shell` (the rest) |

Each shard gets its own deadline, duration and CPU ledger entries and container admission (D13); a shard that runs one file at a time, the API's serial project and the web stack project, gets one worker (`most_workers`).
A shard borrows the package's stacks and per-worker containers, except the two unit projects, which start none.
Shards replace a package's resources: the runner's shards hold nothing, because each pytest session names its Postgres servers after its own run id (`testkit.postgres.container_name`), so shards never clash and the old `runner-postgres` resource only queued them; the API's serial shard holds the resource of each parallel shard, so it never runs beside an API parallel file, as in one run, while the parallel shards run beside each other; the web stack shards hold `web-dist`, since each builds `apps/web/dist` and seeds from it.
The serial project ran before the parallel one inside one run; as checks they only never overlap, and the stack they share was already reused across runs.
The light set still runs selected tests per package; `mb check --area` and `area_tests_not_run` name the shards, and `mb check --only "pytest apps/cli: check"` runs one.
Reason: on the 12-CPU test VM all four hit the 1,800 second deadline at four workers in both release gates of 3 December 2026, and the ledger had recorded about 1,800 seconds for days, so no full run proved them.
The target is about 1,200 seconds per shard at four workers, which leaves headroom under the deadline.
It stops being right when a shard passes 1,500 seconds in the ledger: split it by folder again, never by hash.

### D9. Agents run the light set; the full suite runs once, at the merge to main (Martin, 19 November 2026)

Reason: Many agents work at once. When each ran every test of the areas it changed, `apps/cli` alone was 15 minutes per agent on a busy machine. So `mb check` has three modes, and each has one owner.

In the core, `--e2e` adds stack tests and promotes light mode to area mode.
It does not add scanners unless combined with `--all`.

| Mode | Selection | Owner |
|---|---|---|
| `mb check` (light) | format, lint and types for changed inputs; selected test files; the fast suite | task agent while working and before handoff |
| `mb check --area` | checks and every test of each changed area | an agent whose change reaches across its area, or a maintainer before merging a phase |
| `mb check --all` | every file, area suites and security scanners; agent evals only with `MB_TEST_ROTATION=all` | a maintainer; add `--e2e` for the merge to `main`; releases set full rotation |

Changes are relative to the merge base with `main`, including uncommitted and untracked files.
The merge gate points its checkout's `refs/worktree/changes-base` at the last main SHA whose gate run passed, and changes are relative to that commit, because one push can land several merges. The ref is per worktree, so the temporary repositories tests make never see it.
Without it, a detached checkout at a commit `main` or `origin/main` already holds compares with the merge base of that commit's parents, which counts both sides because Git does not record which parent was `main`, but misses earlier commits of the same push. A root commit compares with the empty tree; a shallow checkout fails.
`--staged` selects staged files instead; it cannot be combined with `--all`.
A task branch's diff can therefore include inherited phase changes.
Read `mb check --dry-run --json` before execution.
If inherited phase changes widen the selection, run the changed local test files and the fast suite directly.

Light Python selection includes changed tests, tests beside changed source, and the tests in the same folder as a changed `conftest.py` or `*_support.py`.
A mirrored Python `tests/` path also counts as beside source.
In that mirrored folder a test named with the package folder in front also counts: `tests/remote/test_remote_device.py` for `remote/device.py`.
A command module `commands/<name>.py` selects every test in `tests/<name>/`, since those tests run the command through the CLI.
`TESTS_ELSEWHERE` in `checks/light.py` names the few modules tested in a folder named for an area, and a test in `apps/cli/tests/check/test_light_selection.py` fails when a module tested in a folder named for it is missing from the selection (Kai, 23 November 2026, after a `check.py` change ran none of its tests).
A changed `conftest.py` at the root or under `apps/cli/tests` also runs the two fixture-scope tests of `apps/cli/tests/test_worker_isolation.py` as nodes, because they read every fixture's scope and xdist group.
A change to the check registry (any module under `apps/cli/src/metrics_book/checks/`) or to `agent_evals/grading.py` runs the grader's registry coverage test, `test_check_phases_cover_registry`, as one node under the agent_evals check, because a check the grader does not know makes it refuse every solution.
TypeScript tests are beside source; there is no mirrored `tests/` rule or support-file fanout.
A change in `apps/api` selects the API unit project from `apps/api/test/unit-files.json`.
Changed API integration and security files appear under `area_tests_not_run`.
`stack/e2e` and the paid `stack/e2e_real` are never in the light set.

The fast suite is `apps/cli/tests/agent_first`, `apps/cli/tests/dev/test_shipped_files.py` and `apps/cli/tests/test_help.py`.
Light mode replaces whole-package pytest, Vitest and `stack_tests` invocations with selected tests.
Other applicable checks remain, including dbt, SQL, monitoring, access, sync, Cerbos and template checks.
A light plan can therefore still need Docker.
`--no-docker` is available only in core light mode.
It collects fixture dependencies, excludes Docker tests and checks, and names them under `area_tests_not_run`.
[The build guide](../build/README.md#tests-without-docker) describes the marker and engine guard.

Core JSON names `mode`, selected `tests` with their reasons, and `area_tests_not_run`.
Reasons are `changed`, `beside_changed_file`, `shares_changed_support_file`, `api_unit_project`, `reads_changed_agent_evals_file`, `guards_changed_check_registry`, `guards_changed_fixture_scopes`, `guards_test_setup` and `fast_suite`.
A test's `path` is a file, or `file::name` when one test is picked by itself.
Plain output also names what was left out.
A project's plain `mb check` remains the area run and omits those core-only JSON keys (rule 16).
It stops being right if a change merged on the light set breaks `main` more than once a week: then the light set grows, starting with the tests that broke.

### D10. Agent evals run on release runs only (Martin, 23 November 2026)

Reason: on the quiet night run of 23 November, `pytest_agent_evals` took 680 s and was the last link of the critical chain (test_images, e2e, vitest apps/api, agent evals).

`mb check --all`, with or without `--e2e`, leaves the checks in `RELEASE_ONLY_CHECKS` (apps/cli/src/metrics_book/checks/registry.py) out unless `MB_TEST_ROTATION=all` is set, as `release_proof_environment()` sets it for a release.
The run's JSON names each under `left_out_by_design` with the code `check.release_only`, and text output prints one line for each.
It is not a failure or a skip, it is not in `not_run`, and it does not change the exit code. A dry run reports the same.
The duration ledger keeps its entry, because the release plan still runs it.
Light and area runs select the evals as before when their inputs change.

Loss: a merge that breaks how agents follow the docs or the MCP tools is caught only at the release run, or in a light or area run that touched the eval inputs.
It stops being right if releases become rare enough that such a break sits unnoticed across many merges.

### D11. Medium and Low tests measure a third as much (Martin, 23 November 2026)

Reason: on the 12-CPU reference VM the suite's CPU work does not fit in 30 minutes, however it is scheduled.

High tests stay exactly as they are:
- every `*_security_test` file, wherever it sits (rule 13);
- the e2e groups `main_duckdb`, `main_semantic_duckdb`, `main_semantic_oracles_duckdb` and its five dataset parts (`main_semantic_oracles_profit_duckdb`, `_marketing_duckdb`, `_customers_duckdb`, `_inventory_duckdb` and `_copies_duckdb`, cut on 6 December 2026), `main_conventions_duckdb`, `anfra_upgrade_duckdb`, `anfra_upgrade_grouped_duckdb`, `reverse_etl_sync_duckdb`, `reverse_etl_sync_postgres`, `reverse_etl_replay_duckdb`, `reverse_etl_replay_postgres`, `test_upgrade_from_wheel` and `template_removal` (main and reverse_etl_sync were split on 3 December 2026, main's policy part folded back on 8 December, and main_semantic, anfra_upgrade and reverse_etl_sync_postgres on 4 December, to fit the deadline, measuring the same);
- the D8 warning sweep;
- semgrep, gitleaks and the other scanners.

Every other test area is Medium or Low and runs in at most one third of its CPU seconds on the night run of 23 November (710186e9).
It gets there by measuring less while keeping the point of each test:
- fewer parameter combinations, one case for each behaviour;
- the smallest data that still shows the behaviour, from the one shared demo and sample set;
- shared setup across cases;
- the one check under test instead of a nested `mb check --all`;
- injected clocks and faults instead of real sleeps and timeouts;
- no case whose proof another test already gives.

Each cut is listed in [the test cuts ledger](../build/test-cuts.md) with its file, before and after seconds, what it no longer measures and which test still covers it.

Loss: a defect that only shows in a dropped combination, at a data size the smaller set no longer reaches, or through a nested full check is no longer caught by that test.
The ledger names where each such proof still lives, or that it is dropped.
It stops being right if a defect reaches `main` that a dropped case would have caught; that case comes back.

### D12. End-to-end groups are checks (24 November 2026)

Each e2e bucket is a scheduled check with its own deadline.
Stack groups use one worker; own-case modules use loadgroup workers and no_stack uses load workers.
This replaces D1's e2e priority: test_images stays first, then the ordinary duration and weight ordering applies.
Every controller receives the parent's run id and claims its own group folder.
Each controller removes only that folder's project image tags after its builds and stacks finish.
Core prebuilds share a file-locked cache that checks each tag's image ID.
File-lock slots cap group prebuilds across controllers at one per four usable CPUs.

Reason: in the 24 November 2026 full run on a 12-CPU Linux test VM under load 40, four groups took 1,394 to 1,795 seconds each.
Only five of 35 xdist groups started before the single 1,800 second check expired, and no_stack's 215 cases never ran.
It stops being right if one group's process cannot finish within its deadline; split that group's state or share its setup.

### D13. Checks that start stacks are admitted by their compose CPU limits (2 December 2026)

Each check carries `container_cpus`: the CPU limits of the containers it keeps up at once, read from the compose files it starts (`checks/containers.py`).
A service counts when no profile hides it, one-shot services that others wait for with `service_completed_successfully` do not, and replicas multiply.
Every e2e group names its compose file and profiles in `GROUP_STACKS` beside `GROUP_SECONDS` in `stack/e2e/e2e_selection.py`, and `test_e2e_selection.py` checks them against each group's monitoring.
The project stack holds 7.5 CPUs of limits, and 9.5 with the monitoring profile.
The scheduler keeps the running checks' container CPUs within the container budget, twice the CPUs the slot budget counts, or `MB_CHECK_CONTAINER_CPUS`.
A container check that does not fit waits, later container checks queue behind it, and checks without containers keep starting, so light checks flow beside the stacks.
A check heavier than the budget starts once no other container check runs.
Slots, the hold and resources apply as before; an e2e group still costs one slot for its controller.
`--dry-run --json` gives each check's `container_cpus` and the `container_budget`, and `apps/cli/scripts/simulate_full_run.py` predicts the run with them (`--container-cpus` to try another budget).

Reason: on 1 December 2026 the 12-CPU test VM ran eight e2e groups at once, 64 CPUs of limits, at one slot each.
Load stayed at 40 to 48 with 3 to 5 percent idle, the containers drew 7 to 10 CPUs and the rest went to the controllers, nested `mb check` runs and image builds, and 12 checks failed at their 1,800 second deadline.
Limits are ceilings: on 25 November four own-source workers drew 2.8 busy CPUs.
Twice the CPUs admits two monitored stacks or three plain ones on that VM.
The simulator puts the full run at about 83 minutes on 9 slots with the planned group seconds; the planned work does not fit 30 minutes on 12 CPUs by scheduling alone, and the scheduler's job is that every check finishes within its deadline.
It stops being right when a quiet VM run, load logged, shows the stacks leave CPUs idle or still drive load past the CPU count; then the budget's factor follows that run.

Admission counts measured CPUs, not limits (8 December 2026).
The 0.1.2 gate on the 12-CPU test VM held one or two checks running for its last 90 minutes: an e2e stack declares 9.5 CPUs and measured 0.65 to 1.97 (31 groups, `docker stats` over wall time), a runner or CLI shard declares 17.8 and measured 0.5 to 2.4, and the 24 CPU budget fitted two stacks or one shard.
An e2e group now counts the lower of its limits and `STACK_BUSY_CPUS`, 3 CPUs, twice the busiest group's average.
Any other check with a figure in `check-cpu.json` counts `CONTAINER_HEADROOM`, 2, times its measured busy CPUs and its workers (`container_cost` in `checks/runner.py`), never more than its limits.
`container_cpus` in `--dry-run --json` stays the limits, and the worker count a suite gets still fits the limits beside its shared stack.
The slot budget now holds the busy CPUs near the machine's: eight slots cost 1.35 to 1.6 busy CPUs each, 11 to 13 on 12 CPUs.
That is the figure to watch against the 1 December overload above (eight stacks, load 40 to 48, deadline failures): the first full run after this change records its load, and a run that shows the machine overloaded lowers `STACK_BUSY_CPUS` or the slot budget, not the limit rule.
The simulator puts the run at 112 minutes on 8 slots, where the recorded work is 76,500 CPU-seconds, 106 minutes of 12 busy CPUs.
So order is no longer the limit; the work is (the steps and their predicted savings are in `docs/build/full-run-plan.md`).

Test suites that start containers are admitted the same way (3 December 2026).
Each names the compose stacks its tests keep up: `TEST_STACKS` beside `TEST_SERVICES` in `checks/builtin.py`, and `stacks` on `stack_tests` and `monitoring_tests`.
A suite that borrows the API test stack counts all of it, 5.75 CPUs: `pytest apps/cli`, `pytest stack/runner`, `pytest_agent_evals`, `vitest apps/api` and `vitest apps/web`.
Each of their area shards (D8 D) counts it too, except the two unit projects, which borrow nothing; so the shared stack's overstatement grows with the shards.
`stack_tests` counts the production stack, 7.5 CPUs, and `monitoring_tests` the 2 CPUs its `restarts_only` services add.
The shared stack is one stack, so its sum over borrowers overstates its limits.
Counting the shared stack alone under-counts a suite whose workers each start containers of their own with `docker run`: `pytest stack/runner` with eight workers kept eight Postgres servers and eight jobs containers up, 2 CPUs of limits each, and was still admitted as 5.75 (review of 3 December 2026).
So each such suite also names its per-worker containers, `TEST_WORKER_CONTAINERS` in `checks/builtin.py`, each read where it is started: `stack/runner` counts its jobs container at testkit's `runner.CPUS`, 2, and its Postgres at 1; `apps/cli` counts its anfra tool container at testkit's `anfra.TOOL_CPUS`, 1; `vitest apps/api` counts `cerbos_worker` at its compose limit, 0.5, per worker (it scales that service to workers minus one, so the count errs high by one replica).
`vitest apps/web` also counts the one anfra container its seed starts for the whole run, once, at `ANFRA_SERVER_CPUS` in `apps/api/test/anfra-fixture.ts`, 2 (`VITEST_RUN_CONTAINERS`).
A worker's Postgres (`testkit_postgres`) runs with no CPU limit; it runs the image and migrations of the stack's `postgres` service, so it counts at that service's compose limit, 1 CPU, not at the machine's CPUs it could take.
A suite's `container_cpus` is its shared stacks once plus `worker_container_cpus` times the workers the scheduler grants.
Without `MB_TEST_WORKERS_<SUITE>`, the scheduler grants no more workers than fit the container budget beside the shared stacks, and at least one; a suite that does not fit with one worker runs without other container holders, as any check heavier than the budget does, so admission cannot deadlock.
Fewer workers rather than admitting the suite alone: a suite that fits keeps running beside light checks and small stacks, and on 24 CPUs `pytest stack/runner` still gets its six workers, 23.75 CPUs.
Left out on purpose: containers one test starts and removes (`anfra.server`, a test's own `start_database`); session containers that one test file starts, which at most a few workers hold (`testkit_cerbos` in `backup_security_test` and `test_cerbos_check`, `testkit_postgres` in `sql_runner_catalogue_security_test`, the cerbos and semgrep tool containers); and checks that start small or short-lived containers: `pytest stack/testkit`, `cerbos_compile`, `anfra_validate` and `metric_values`.
That under-count stops being right when a VM run shows a left-out container held by most workers or for most of a check, or the engine overloaded with the budget kept; then name it in `TEST_WORKER_CONTAINERS` or give the check `stacks`.
Two e2e groups leave no room for a suite beside them on 24 CPUs, and the runner suite at six workers leaves none for another API-stack suite.
Reason: the 3 December 2026 release gate on the 12-CPU test VM ran two e2e groups beside five such suites, about 50 CPUs of limits against a budget of 24, because only e2e groups counted.
Load stayed between 15 and 38 while 3.4 CPUs were busy, `docker exec` timed out after 60 seconds, Cerbos could not decide, and eight checks hit their deadline.
The simulator then put the run at 5,161 seconds on 8 slots; with the suites counted it puts it at 7,517, because the deadline figures the ledger holds for four suites are kills, not durations.
With the per-worker containers counted it puts the run at 9,616 seconds on 8 slots and 24 CPUs, against 7,576 before, and 9,798 on 12 slots, against 7,517. Counting the API suite's Cerbos replicas and the web seed's anfra makes it 9,916 on 8 slots and 24 CPUs.
With the four suites as area shards (D8 D) it puts the run at 14,811 seconds on 12 slots and 24 CPUs, against 9,798 before: the shards carry the time the suites need, measured or estimated, where the ledger held kills at 1,800 seconds, and each shard borrowing the API test stack counts all of it. Split into shards with the same seconds as before, the run is 9,243 seconds.
It stops being right when a VM run shows the queued suites leave the engine idle; then count the shared stack once across its borrowers instead.

### D14. A full run replays a green result whose inputs are byte-identical (8 December 2026)

`mb check --all` in the core keeps each passed result under a key over everything that can change it (`checks/result_cache.py`), in the user's cache folder (`MB_CHECK_CACHE_DIR` moves it).
A later full run replays a check whose key matches: it is not started, `--json` shows `cache.status: hit` with the key and the run it came from, and the summary table says `cached`.
The key holds the check's name, argv, deadline and run environment, every file of the checkout (tracked, or untracked and not ignored) by content and executable bit, which files Git tracks, the commit and change base, the process environment (`PATH` included, since a test runs the binary it finds) but for session noise, the maintainer's private-terms list, which a guard reads from outside the checkout, the UTC date, the tool versions and installed packages, the test images' ids and the checkout's path.
It is an HMAC under a random salt kept in the store, so the store holds no environment value and no hash of one.
Only a clean pass is kept: exit 0, no deadline or cleanup finding and, for a test suite, counts with nothing failed, errored or skipped.
A result is stored only if no input changed while the run went on, counting a file written and put back (the key holds contents, and a stat signature of every file is compared before and after).
A stopped run (Ctrl-C, SIGTERM, SIGHUP) stores what had already passed.
A check that a waiting check reads the output of, such as `astro sync` for `tsc`, runs whenever the waiting check runs, because the output is an ignored file the key does not cover.
Never replayed: the image stage, scanners (they read advisory data, rules or history that change without a file changing), checks that feed the conventions review, and a check named with `--only`, which runs and refreshes its entry.
A release (`MB_TEST_ROTATION=all`), `--no-cache`, the light set, `--area` and projects neither read nor write the store.
A store that cannot be opened turns the cache off; every check runs and `result_cache.code` says why.
So does a checkout the key cannot cover: a repository inside it, or an ignored path hidden by a `.gitignore` that Git does not track.
The store is trusted the way the checkout is: by the user who owns it. The salt sits beside the entries, so the HMAC keeps values out of the store and does not prove who wrote an entry; a process running as the same user can forge one, as it could edit the checkout or the tests. A store folder that is a link, belongs to another user or can be written by another user is refused, a stored entry whose counts do not show a clean pass is a miss, and a release (`MB_TEST_ROTATION=all`) never reads the store, so what ships is always run fresh.
A link to a folder turns the cache off, since the files behind it are not in the listing.
Not covered, and the reason a replay is never older than a day: a tracked `.gitignore` edited in the working tree to hide a file (the edit itself is in the key and shows in the diff, but a rerun with a further change to the hidden file would replay), and the content of tools found on `PATH` beyond the versions of node, uv, pnpm, git, docker and its compose plugin.

The key covers the whole checkout, not the folders a suite names, because the references between areas run both ways.
A scan of the files that can run in each suite (every file that is not Markdown) finds that every suite reaches every other area: the runner's tests read the API's migrations, the API's tests run `mb`, which ships every template and example, `stack/testkit` names every folder, and the CLI's release and asset scripts list the rest.
The case that decides it happened on 8 December 2026: migration 0115 in `apps/api` made `restore_test_security_test` in `stack/runner` fail on main, and a key over `stack/runner` alone would have replayed its green result.
A narrower key needs a declared read set for each shard, proven by running the shard in a checkout that holds only that set, as a hermetic build does.
That proof is a separate piece of work, and soundness beats hit rate (rule 13), so no check narrows its key here.

What a whole-checkout key saves is a run on the same tree: after a stopped or failed run, a rerun of what already passed, and a second run of a gate.
It saves nothing across two different trees; the predicted figures are in `docs/build/full-run-plan.md`.

## Recorded durations and targets

[The build guide's duration ledger](../build/README.md#check-duration-ledger) owns the recorded durations, counts and their sources.
Terminated checks do not establish a passing full run.
Current light, area and full-run wall durations are not measured yet.

The tier-1 target is under two minutes; tier 2 has no measured aggregate duration here.
The tier-3 target is 20 minutes including the full sweep, with a 30-minute limit per command.
No new machine measurements belong in a shared-machine task run.

## How a phase reaches main

Each task branch starts from its phase branch and returns there after its light checks pass.
Task agents do not run tier 3.
A maintainer runs `mb check --all --e2e` once, alone, at the phase's merge to `main`.
The pull request uses `.github/pull_request_template.md` and records the business change, layers touched, tier-3 result and duration, and `expected_changes` for closed periods.
A person reviews and merges; `CODEOWNERS` assigns sensitive paths to Martin.
Merge to `main` deploys, and startup applies migrations.

The pull request that relocates a proof names it.
Security tests are never deleted, skipped or loosened to make a run pass.
A full-run result must report failures, blocked checks and selected proof decisions as well as timings.
A short duration without passing assertions is not verification.
