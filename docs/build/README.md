# Building the core: context every change shares

Read this after the root `AGENTS.md`, then the spec sections your change
touches. It holds the names, interfaces and tooling that every part of the
core builds against.

- Repository: `enum-studio/metrics-book`, which is public. A pushed branch
  is public too (root `AGENTS.md`, "This repository is public").
- Spec: `docs/specs/2026-10-25-open-data-stack.md`.
- Raw sample-data contract: `docs/design/sample_data.md`.

## Your worktree's own environment

Some agent tools link a git worktree's `.venv` and `node_modules` to the main
checkout's. A `uv run` or `pnpm install` through that link rewrites the
shared environment, so parallel agents would test each other's code. First
thing in a new worktree, before any `uv` or `pnpm` command. The paths are
named, not globbed: zsh stops a loop whose glob matches nothing.

```bash
for p in .venv node_modules apps/api/node_modules apps/web/node_modules; do
  if [ -L "$p" ]; then rm "$p"; fi
done
ls -la .venv 2>/dev/null | head -1   # must be absent or a real directory, never a link
uv sync
pnpm install --frozen-lockfile
```

Keep any command output you save inside your own worktree (under
`.metrics_book/state/`, which git ignores), never in a folder other agents
share: a report read from a file another agent overwrote says DONE for
checks that failed.

Test image cleanup keeps images of deleted checkouts on purpose.
A checkout removes only images carrying its own checkout label and exact kind
prefix, and keeps images that containers reference.
Reclaiming a deleted checkout's images requires an operator's explicit selection.

## CPU budget

`mb check` sizes its CPU budget from Linux affinity and cgroup quotas, or the
host CPU count elsewhere, capped by the Docker engine's CPUs. `MB_CHECK_CPUS`
caps it further for nested runs and must be a positive integer. JSON reports
`budget_basis.cpu_source`, minute `load` samples and `busy_cpus`: host and container
CPU time divided by wall time. Text reports CPUs, source, busy CPUs and max load.

One CPU budget covers a check's workers, its containers and its image builds.
Each suite gets the smaller of its configured workers and half the slots, rounded
down to at least one; `MB_TEST_WORKERS_<SUITE>` overrides this. The CPU ledger
records each check as `[busy_cpus, measured_workers]`. A check costs its busy CPUs
per measured worker times its granted workers, rounded up and bounded from one to
the run's slots, and the running checks' costs stay within the slots (test
architecture D13). Results report `workers` beside `cost_slots`. Each started check
gets `MB_CHECK_CPUS` equal to cost divided by workers, rounded down to at least one,
preserving a lower inherited value. The e2e prebuild pool uses one thread per four
usable CPUs, with at least one, whatever `MB_CHECK_CPUS` says.

A check without a ledger entry costs its workers. One with a single worker, such as
an e2e group, costs a fifth of its `container_cpus`: the CPU limits of the compose
stacks it keeps up. Only `--all` reads the ledger. The e2e groups name theirs in
`GROUP_STACKS`; the test suites in `TEST_STACKS` in `checks/builtin.py`
and in `stacks` on `stack_tests` and `monitoring_tests`. `--dry-run --json` lists
them.

A suite whose workers each start their own containers also names them in
`TEST_WORKER_CONTAINERS`, each read where testkit starts it, and counts them
once per worker as `worker_container_cpus`: 3 CPUs for `stack/runner` (its
jobs container at testkit's `runner.CPUS`, and its Postgres, which has no CPU
limit, at the stack's `postgres` limit of 1) and 1 for `apps/cli` (testkit's
`anfra.TOOL_CPUS`); `vitest apps/api` adds `cerbos_worker`'s 0.5 per worker
(`VITEST_WORKER_CONTAINERS`), and `vitest apps/web` counts its seed's one anfra, 2
CPUs, once (`VITEST_RUN_CONTAINERS`).
Left out on purpose, as small or short: containers one test starts and
removes, session containers one test file starts (`testkit_cerbos`, the
catalogue test's `testkit_postgres`, the cerbos and semgrep tool containers),
and the checks `pytest stack/testkit`, `cerbos_compile`, `anfra_validate` and
`metric_values`. Their ledger entries count them.

`pytest apps/cli`, `pytest stack/runner`, `vitest apps/api` and `vitest apps/web`
run as area shards, one check each, named `<suite>: <area>` (test architecture
D8 D). `SUITE_SHARDS` in `checks/builtin.py` lists each shard's folders; one
shard per package, and per Vitest project, is the rest and runs what no other
shard names. Each shard has its own deadline, ledger entries and admission: it
borrows its package's stacks and per-worker containers, except the API and web
unit projects, which start none, and a shard that runs one file at a time gets
one worker (`most_workers`). Run one with
`mb check --only "pytest stack/runner: jobs"`;
`apps/cli/tests/checks/test_suite_shards.py` fails when a test file is in no
shard or in two.

## Tests without Docker

Run `mb check --no-docker` for the core light set while Docker is unavailable
or another run owns it. It collects fixture dependencies, applies pytest's
`-m "not docker"` and lists excluded files in `area_tests_not_run`.
A mixed file can appear in both the selected tests and the excluded files.
The flag keeps the API unit project and leaves out Docker-backed integration
projects, the web's `*.stack.test.ts` files and definition checks.
It is only available for the core light set.

For direct pytest runs, use `uv run pytest <paths> -m "not docker"`.
A Docker-starting fixture declares `docker_engine` as a dependency.
The marker follows transitive, autouse and literal dynamic fixture requests.
Nested pytest runs inherit the Docker exclusion, and only that: a child's own
`-m` is combined with `not docker`, and the parent's other markers do not
reach it. A nested `--collect-only` run inherits nothing, so a collection
contract sees every test.
Tests request real scanner, container and process helper fixtures.
Split local and Docker cases, or select the real helper through a fixture
parameter. Collection follows that dependency without copying test branches
into collection predicates. Do not add `pytest.mark.docker` to individual tests.
No hand declarations remain: zero declaration-only fixtures and zero direct
`docker_engine` requests in test parameters.
The evaluator tests request the real `evaluate`, `direct_grade` and
`direct_capture_grade` helpers. Their Docker daemon cases follow literal fixture
requests; forged-output and overflow cases run as local Python processes.
The policy compiler requests the real process helper.
Compose tests request a real `SubprocessExecutor` from `runtime_container`.
The date and Parquet cases request `check_root` and `check_semantic`.

The API's `unit` Vitest project has no Docker-backed setup.
Run it with `pnpm --dir apps/api test:unit`.
The light selector plans the unit project and lists integration project files
under `area_tests_not_run` before Docker filtering.

After configure hooks register their markers, both conftests use the shared
`docker_deselected` decision before collection and tests.
Docker is excluded only when the expression is false for every combination of
registered markers containing `docker`.
`-m network` and `-m "network or docker"` can select Docker tests.
`-m "not docker"` and `-m "not docker and not network"` exclude them.
The root conftest then points `DOCKER_HOST` at a new missing socket.
`DOCKER_HOST` overrides `DOCKER_CONTEXT` in the Docker CLI.
The guard clears `DOCKER_CONTEXT` for child tools too.
A missed fixture dependency fails loudly without reaching the shared engine.
This includes expressions such as `-m "not docker and not network"`.
Collection runs no Docker cleanup.
Docker-excluding runs also leave engine cleanup and leak inspection out.
The guard does not stop Docker or affect other stacks on the machine.

## Rotating test families

Rotate only cases that share one mechanism and retain a cheap decision-level
proof for every case on every run. Never rotate containment or access decisions.
Pass unique case names, a positive window and repository-relative Git input pathspecs, including the test and helper.
Changes since the merge base with `main` or `origin/main`, whichever is closer, including uncommitted files, force the whole family. Missing history fails.
A checkout whose `refs/worktree/changes-base` is set compares with that commit; the merge gate points it at the last main SHA whose gate run passed, so every landing since forces its families.
Without it, a detached checkout at a commit `main` or `origin/main` holds compares with the merge base of that commit's parents, which misses earlier commits of the same push. A shallow one fails.
`MB_TEST_ROTATION_BASE=<ref>` compares inputs with that ref instead, including uncommitted and untracked files.
Use `test_rotation_support.rotation_cases(cases, window, input_paths)` with `@pytest.mark.parametrize("case", ...)`.
API and web use `rotationCases` from `apps/api/test/test-rotation.ts` with the same arguments
and `it.each(...)("%s", (_label, value) => ...)` so failures name the seed.
Only selected cases are generated. Helpers print `MB_TEST_ROTATION_SEED`; pytest's `-s` shows collection output and `-v` shows case IDs.
Sorted cases wrap from `(commit_count * window) % case_count` and cover all cases within `ceil(case_count / window)` commits.
`MB_TEST_ROTATION_SEED=<count>` reproduces a slice.
`MB_TEST_ROTATION=all` runs every rotated and reduced family. The full release proof,
`uv run python apps/cli/scripts/release.py verify <version> --heavy`, run only when a maintainer asks, sets it before
`uv run --frozen mb check --all --json`, then
`uv run --frozen pytest stack/e2e -q -n 4 --dist loadgroup`, stopping at a failure.
Both steps inherit the release environment. E2e runs separately because the full release proof can exceed an ordinary check's 1,800 second deadline.
The first step includes runner, CLI, monitoring, stack, api and web suites. Its JSON reports `full_test_rotation`.
Ordinary full and e2e runs retain rotation unless this setting is requested.

Each e2e stack appends one JSON line to
`.metrics_book/state/e2e/timings/<MB_E2E_RUN_ID>.jsonl` when it closes, so a
killed run still shows where its time went. A `stack` line has the seconds waiting for images, `mb dev up`,
open to tests and teardown, and every job it ran. A `prebuild` line has one
group's image build. The 20 newest files are kept. The controller builds group
images beside the workers, and a stack waits only for its own group's build.

## Result cache

`mb check --all` in the core keeps each clean pass in the user's cache folder
(`~/Library/Caches/metrics-book/check-results` on macOS,
`$XDG_CACHE_HOME` or `~/.cache` elsewhere; `MB_CHECK_CACHE_DIR` names another)
and replays it on a later run whose inputs are byte-identical. The design and
what the key holds are D14 in `docs/specs/2026-11-17-test-architecture.md`.

- `--json` gives each check a `cache` object: `status` (`hit`, `miss` or
  `bypass`), a `code`, the `key`, for a hit `from_run` and `original_duration_ms`,
  for a miss `changed_inputs` (the components that differ from the check's last
  green run: `files:<folder>`, `index`, `history`, `environment`, `tools`,
  `date`, `checkout`, `check`, `images`) and `stored` after the run. A run's
  `result_cache` holds the totals and the checks it did not store, with why.
- `--dry-run --json` shows the same decision for each planned check.
- Codes: `check.cache_hit`, `check.cache_miss`, `check.cache_bypass`,
  `check.cache_unavailable` (the store cannot be used), and the reasons a check
  runs: `check.cache_off` (`--no-cache`), `check.cache_release`
  (`MB_TEST_ROTATION=all`), `check.cache_mode` (not a core `--all` run),
  `check.cache_stage`, `check.cache_scanner`, `check.cache_evidence` and
  `check.cache_requested` (named with `--only`).
- A replayed check has `duration_ms: 0`, no CPU figures and its stored test
  counts, so the ledger update commands below skip it (they read `cache`).
- Deleting the folder is always safe. Entries older than three days are pruned
  at the start of a run; the date is in the key, so none could be found again.
- A repository inside the checkout, or an ignored path hidden by a `.gitignore`
  Git does not track, turns the cache off for the run (`check.cache_unavailable`).
  A check that writes an ignored file another check reads (`astro sync` and
  `tsc`) runs whenever the reader runs. A stopped run stores what had passed.
  The store folder must belong to you and not be writable by others; it is
  trusted like the checkout, not signed (D14).
- Ignored files (installed packages, build outputs, `.env`, `.metrics_book/state/`)
  are not inputs. Packages are in the `tools` component. A check whose result
  depends on another ignored file must not be cached; name it in
  `bypass_reason` (`checks/result_cache.py`).

## Check duration ledger

`check-cpu.json` beside the duration ledger maps check names to average busy
CPUs: `machine_cpu_ms / duration_ms`, the CPU the whole machine used while the
check ran, image builds included. It is only the check's own cost when nothing else
ran, so measure one check at a time on a quiet Linux machine: `mb check --only NAME
--no-cache --json`. Never take an entry from a run of several checks at once: each
got less CPU than it wants. `mb check --help` has the update command, which skips
such checks, failed ones and those without the figure. Measure `test_images` on a
commit whose images are not built yet; with them built it does nothing.
On a test VM, measure with `test-vm.sh proof --exclusive`: the figure counts every
run in the test container.

A core `--all` run on Linux warns with `check.cpu_ledger_low` when the machine used
a quarter and a whole CPU more than the ledger counts, or its average load passed
1.5 times its CPUs. The entry has `used_cpus`, `recorded_cpus`, `average_load` and
`missing`, the checks without an entry. Other runs on the machine count too, so it
is only about the ledger when the run was alone. `machine_busy_cpus` in the JSON is
the average CPUs the machine used during the run, null off Linux.

Core `--all` runs load both ledgers before planning and refuse invalid CPU entries
with `check.cpu_ledger_invalid`. Measured costs round up and cap at the slots.
They govern admission only; suite worker counts stay unchanged. Progress and JSON
results record `cost_slots`.

`check-durations.json` records expected seconds per check name, exactly as
`mb check --json` reports it, measured on a quiet developer machine. The four
suites' figures were time until a deadline stopped them, about 1,800 seconds,
so since 3 December 2026 they run as area shards; each shard's entry is
measured on the test VM or, until a run measures it, estimated
(the table below). The update commands below skip a
check whose `code` is `check.deadline`, as `mb check --json` reports a check
stopped at its deadline, so a kill never replaces a figure, and a duration
warning for a killed check says to keep the entry. Durations are observations, never proof that a check passed or failed.

Read [check-durations.json](check-durations.json) as a mapping from each check name to its recorded seconds, including time until termination for checks that hit their deadline.

The shards' first entries, with where each came from (3 December 2026). A
measured figure is the wall time of the shard's folders run alone with
`pytest -n 4 --dist loadgroup` or `vitest --maxWorkers 4` on the 12-CPU test
VM beside one other such run; an estimate shares the suite's unmeasured time
out by its Docker tests and test count, and the next quiet run replaces it.

| Check | Folders | Seconds | Source |
|---|---|---|---|
| `pytest apps/cli: check` | tests/check | 494 | measured: 1,036 passed, 1 error |
| `pytest apps/cli: checks` | tests/checks and the rule folders | 500 | estimated |
| `pytest apps/cli: dev` | dev, host_metrics, ops, release, remote, upgrade, verify | 679 | measured: 2,793 passed, 100 failed |
| `pytest apps/cli: templates` | templates, init | 500 | estimated |
| `pytest apps/cli: project` | the rest | 400 | estimated |
| `pytest stack/runner: serving` | serving, served generation and published export tests in tests/warehouses | 410 | split from the warehouses figure by the 4 December release gate's per-file time (44%) |
| `pytest stack/runner: warehouses` | the rest of tests/warehouses | 523 | measured 933 as one shard: 1,694 passed, 130 failed; the rest after the serving split |
| `pytest stack/runner: recovery` | backup, restore and rollback tests | 840 | estimated; all of tests/jobs passed 1,800 s at about 80% |
| `pytest stack/runner: syncs` | sync tests, top level and in jobs | 800 | estimated |
| `pytest stack/runner: publish` | publish and prune jobs | 315 | estimated |
| `pytest stack/runner: jobs` | the other jobs | 865 | estimated |
| `pytest stack/runner: catalog` | tests/catalog | 460 | estimated |
| `pytest stack/runner: isolation` | lane, secret and uid boundary tests | 700 | estimated |
| `pytest stack/runner: lanes` | the rest | 435 | estimated |
| `stack_tests: images` | the API image's file cases and the Cerbos restart proof | 447 | measured alone on a 16-CPU test VM, 14 December 2026 |
| `stack_tests: gateways` | the cloud images and the warehouse gateway and relay stacks | 475 | the same |
| `stack_tests: packages` | jobs_packages_security_test.py, the emulated foreign architecture included | 1,015 | the same |
| `stack_tests: other` | the rest of stack/tests | 109 | split from the 730 s of one run by the 4 December release gate's per-file time (15%) |
| `pytest_agent_evals: tasks` | test_tasks.py | 287 | the 513 s first split of test_tasks.py, shared with `wholesale` by test count (84 of 151 tests); the 5 December release gate stopped the whole file at its 1,800 s deadline |
| `pytest_agent_evals: wholesale` | test_wholesale_task.py | 226 | the same split (67 of 151 tests) |
| `pytest_agent_evals: sql` | captured_sql_security_test.py | 315 | the same split (28%) |
| `pytest_agent_evals: other` | the rest of agent_evals | 281 | the same split (25%) |
| `vitest apps/api: unit` | the unit project | 30 | estimated |
| `vitest apps/api: serial` | the serial project | 400 | estimated |
| `vitest apps/api: services` | src/services/ without the sweep | 271 | measured alone on a 16-CPU test VM, 14 December 2026 |
| `vitest apps/api: warnings` | the two warning decision halves | 1000 | from a measured run: 951 s and 960 s, both passed |
| `vitest apps/api: routes` | rest, mcp, http, spa, semantic | 600 | estimated from the services files' rate |
| `vitest apps/api: access` | the rest | 729 | measured alone on a 16-CPU test VM, 14 December 2026 |
| `vitest apps/web: unit` | the unit project | 120 | estimated |
| `vitest apps/web: stack_admin` | admin, goals, home, search, settings | 540 | estimated |
| `vitest apps/web: stack_catalog` | catalog, pages, reports | 540 | estimated |
| `vitest apps/web: stack_shell` | the rest | 420 | estimated |

Shard CPU figures in `check-cpu.json` (14 December 2026), each from a run alone on a
16-CPU test VM: `test_images` (built from nothing), `stack_tests: images` and
`gateways`, and `pytest apps/cli: check` as `mb check` recorded them;
`stack_tests: packages`, `pytest apps/cli: project`, `vitest apps/api: access` and
`services`, and `e2e scale_1_postgres` from the same kernel counter read around the
run, less its setup and image step. The seven of these that had inherited their
whole suite's figure used 1.8 to 13 times as much. The other shards, the agent evals
included, inherited theirs too, so they have no entry until a run measures them
alone. `vitest apps/api: unit` (8 workers) and `vitest apps/web: unit` (4 workers,
152 files, 1,683 tests, no stack) are measured on a developer Mac as user plus
system CPU over wall time. `semgrep`'s 760 seconds are from the same VM and day,
beside one e2e group that left 12 CPUs idle.

Predict the full run with `uv run python apps/cli/scripts/simulate_full_run.py
--jobs 8` (add `--json` for one document). It obtains the full dry-run plan,
including its weight, dependency and resource fields, and drives the real
`completed_checks` scheduler with a virtual clock and executor. It prints each
check's start, end, slot cost and wait reasons, then the total and a critical
chain of checks whose completion releases the next check. Slot waits include
the scheduler's hold for a larger check. `--plan FILE` reads saved dry-run
JSON; without `--jobs`, its budget is used. Repeat `--seconds 'e2e main_duckdb=2400'` to replace
deadline figures or supply missing durations. Each check takes the plan's expected seconds: the ledger's figure, or an e2e group's planned figure
from `stack/e2e/e2e_selection.py`. They stay unchanged across worker budgets and
include time until termination, so predictions are scenarios rather than
measurements of how long the suites need to finish.

There is no recorded current aggregate duration for light, area or full mode:
not measured yet.
The API unit project, selected `light` test invocations and the docs build have
no separate ledger entry: not measured yet.
Do not substitute the whole-package API duration for the unit project.

Do not collect new timing, memory or throughput measurements on a shared machine.

`mb check --all` warns for each completed check above 1.5 times its entry.
Exactly 1.5 times does not warn. A missing entry warns once per check name.
Comparisons run only in the core. No ledger file means no comparison.
Projects never compare durations, even if they contain a ledger file.
Before planning, `--all` validates that the ledger is a JSON object with
positive finite numbers. An invalid ledger refuses with
`check.duration_ledger_invalid`, exit 1, before any check runs.
`--all`, with or without `--e2e`, leaves agent evals out unless
`MB_TEST_ROTATION=all` is set, as a release does.
`left_out_by_design` reports this with `check.release_only`.
Entries absent from the release `--all --e2e` plan warn as stale, including
in dry runs. The plan includes image preparation.
Warnings never change a check's result or the command's exit status.
With `--json`, each duration entry in `duration_warnings` carries `code`, `name`,
`message`, `measured_seconds`, `expected_seconds` and a `suggestion` naming the
entry to update. Expected seconds are null for missing entries; measured seconds
are null for stale entries.
Plain output prints each warning on stderr. Other modes do not compare
durations. Dry runs report only stale entries. Image preparation is included
when it ran. Blocked checks are excluded from measured comparisons.

Each run's `progress-*.jsonl` file records completed checks with `cpu_ms`
(user and system CPU of the process and the descendants it waited for) and
`container_cpu_ms` (sampled CPU of its labelled or named Docker containers).
The same fields appear in `checks[]` with `--json`; null means unavailable.
One Docker stats stream serves the run. Measurement failures never fail a
check; the final progress entry reports `container_cpu: "unavailable: <reason>"`.
End lines show the sum of the known CPU values in seconds.

On a quiet Mac, save `mb check --all --json` output to
`.metrics_book/state/check-result.json`. Convert `checks[].name` and
`duration_ms` to seconds with this command. It keeps entries for checks
absent from this run, such as e2e, and for checks stopped at their deadline
or replayed from the result cache (run with `--no-cache` to measure).
Review the diff before committing it.

```bash
uv run python - <<'PY'
import json
from pathlib import Path
ledger = Path("docs/build/check-durations.json")
entries = json.loads(Path(".metrics_book/state/check-result.json").read_text())
expected = json.loads(ledger.read_text())
expected.update({c["name"]: c["duration_ms"] / 1000 for c in entries["checks"]
                 if c.get("code") != "check.deadline"
                 and c.get("cache", {}).get("status") != "hit"})
ledger.write_text(json.dumps(expected, indent=2, sort_keys=True) + "\n")
PY
```

## Test output

Every suite ends with the same picture in a terminal and in a log. pytest
runs end with a block of files and tests by outcome, start time and duration
(`stack/testkit/src/testkit/summary.py`), before pytest's own last line; each
test counts once, by its worst phase. On a terminal, pytest-sugar shows each
file's progress live, under xdist too; without one it is off and pytest prints
its plain dots. `-p no:sugar` turns it off on a terminal.

A test check in `mb check` (pytest or Vitest) carries `test_counts`:
`total`, `passed`, `failed`, `errors` and `skipped`, counted from its junit
report. It is in `checks[]` with `--json` and in the progress file, and the
run's `test_counts` adds them up; a project's output leaves the run's total
out (rule 16). A check that is not a test check, or a suite that wrote no
report, has none. Result lines and stderr end lines show the counts, as in
`end pytest stack/runner: passed (412 passed, 3 skipped) after 96.1s`. Without
`--json`, a terminal shows the running checks on one redrawn line; other
output gets a plain start line on stderr, with no colour or redrawing. Every
run ends with one table of every check, its status, counts and seconds, and
a line adding up the run: on stdout, or on stderr beside `--json`.

## Toolchain

- Python 3.13 through uv. Run everything as `uv run <tool>` from the
  repository root; the workspace (`pyproject.toml`) holds `apps/cli`
  (package `metrics_book`, command `mb`) and `stack/runner` (package
  `metrics_book_runner`, command `mbr`). pytest and mypy are pinned in the
  root `dev` group; ruff, sqlfmt, sqlfluff and yamllint are runtime
  dependencies of `metrics-book` (`apps/cli/pyproject.toml`), since `mb check`
  runs them inside a project too, and the dev group takes them from there.
- Node 24 and pnpm 11. If your default `node` is older, put Node 24 first on
  `PATH`.
- Docker. Other runs may share the engine: keep containers small, name them
  after your worktree, and stop and remove them when done.
- `sops` and `age` are installed, and the Codex CLI at the version the spec's
  Versions table pins (`npm install -g @openai/codex@0.160.0`): the tests of the
  agent settings run `codex execpolicy check` and fail on another version. anfra runs from its image
  `ghcr.io/holistics/anfra:0.28.0@sha256:88da7d340cbf904f5b84b11896b07b9abd5536ccd5926e31e29855e63d064160`; nothing installs it locally.
- A dependency is pinned to a stable release, never a pre-release, and may be
  taken the day it comes out ([dependencies.md](../decisions/dependencies.md)).
- If you must add a dependency, add it to the manifest of the package you own, run
  `uv lock` or `pnpm install`, and commit the lockfile with it. After a
  lockfile merge conflict, take main's lockfile and run the install again.

## Rules

- `docs/standards/` is the rule for names, SQL, Python, TypeScript and
  modelling, and the `AGENTS.md` of the area you work in says what is
  particular to it. Read the ones your files fall under.
- Code: comments explain why. No swallowed errors, no silenced type checks,
  no hollow tests, no stubs, no emoji.
- Writing (docs, READMEs, commit messages): the point first, no em or en
  dashes, no curly quotes.
- Commit subjects are instructions ("Add the advisory lock to the runner").
  Sign off every commit (`git commit -s`).
- The CLI ships copies of `docs/standards/*`, the root lint configs and parts
  of `stack/`. Whoever changes one of those sources runs
  `uv run python apps/cli/scripts/sync_assets.py` and commits the copies with
  it; `--check` fails when one drifts.
- Keep a change to what its issue or pull request says. If it needs more,
  say so in the pull request.
- Tests: tier 1 (`docs/agents/checking.md`) while working, and the
  area's checks once at the end. Postgres in tests is real, never mocked. A
  skipped test is a failed test.
- No real credentials anywhere. Sample data only. No production.

## Names fixed across the core

Use these exactly; every part of the core builds against them.

| Thing | Name |
|---|---|
| compose services | `api`, `postgres`, `anfra`, `cerbos`, `serve_init`, `jobs` |
| compose networks | `edge` (the proxy and api; not internal), `egress` (jobs, plus the optional warehouse gateway for a cloud warehouse; not internal), `app` (api, cerbos, postgres), `query` (api, anfra), `data` (jobs, serve_init, postgres), `warehouse` (anfra, postgres: anfra's route to a postgres warehouse), `monitoring`; the optional compose.warehouse_gateway.yml adds internal `warehouse_relay` for anfra and its relay, and `warehouse_gateway` for the relay and gateway; `app`, `query`, `data`, `warehouse` and `monitoring` are `internal: true` |
| optional warehouse services | `warehouse_relay`, `warehouse_gateway`, supplied only by `compose.warehouse_gateway.yml`; no Compose profile or `MB_WAREHOUSE_PROXY` variable is used |
| warehouse reader tmpfs | `/run/anfra_credentials`, mounted only by anfra; rendered by its entrypoint, never shared |
| warehouse secrets | `WAREHOUSE_BIGQUERY_CREDENTIALS_JSON` and `WAREHOUSE_SNOWFLAKE_PRIVATE_KEY` for jobs; `WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON` and `WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY` for jobs and anfra; names are reserved in core.yml |
| compose volumes | `pgdata` (postgres), `build` (jobs only, `/data/build`), `marts` (jobs and serve_init write, anfra reads; mounted at `/data/marts`), `anfra_config` (an ordinary volume at `/data/anfra_config`: the uid 1001 worker and serve_init write the manifest, per-run serving catalogs, history and lock; anfra reads them read-only through a link from `/repo/.anfra/`; unsafe volume ownership is refused) |
| core images | `apps/api/Dockerfile` (image `metrics-book-api`), `stack/runner/Dockerfile` (image `metrics-book-jobs`, also used by `serve_init`) |
| project images | `mb build` layers a project's files onto the core images and the pinned anfra and Cerbos images (`stack/project/*.Dockerfile`), tagged `<name>-{api,jobs,anfra,cerbos}:<git sha>` (`name` from `stack.yml`); compose names them through `MB_API_IMAGE`, `MB_JOBS_IMAGE`, `MB_ANFRA_IMAGE`, `MB_CERBOS_IMAGE`, with no defaults. `mb build` refuses project files the commit does not hold as they are; `mb dev up` builds them |
| template dbt layout | the template's `transform/` holds `models/`, `tests/` and `macros/` only, no `dbt_project.yml`; `mb templates install` copies them into the project's own dbt project under `transform/{models,tests,macros}/templates/ecommerce/` and adds the hub packages they call (`dbt_utils`) to the project's `packages.yml`; `mb init` writes the project's `dbt_project.yml`, `packages.yml` and the macros `generate_schema_name` and `profiling` |
| app database | `metrics_book`, on the `postgres` service |
| warehouse database | `warehouse`, on the same server, owned by role `warehouse`; used only when `warehouse.type` is `postgres` |
| Postgres roles | `migrator` (owns every app table, runs migrations), `api_rw`, `audit_writer`, `jobs_rw`, `warehouse` |
| environment | `DATABASE_URL` (the container's own role), `MIGRATOR_DATABASE_URL`, `WAREHOUSE_DATABASE_URL`, `MARTS_URI` (`file:///data/marts`), `ANFRA_URL` (`http://anfra:7878`), `CERBOS_URL` (`http://cerbos:3592`), `VICTORIAMETRICS_URL` and `GATUS_URL` (unset until Phase 7: the runner skips pushing when unset), `PUBLIC_BASE_URL`, `SPA_DIR` (the built SPA folder; `/app/apps/web/dist` in the image; required when starting the api from source), `GIT_SHA` (set at image build), `PROJECT_ROOT` (`/project` inside images), `LOG_LEVEL` |
| core secrets | `apps/cli/src/metrics_book/secrets/core.yml`, which ships with mb, names every secret the core's containers read, and `mb secrets` lists them next to a project's own `secrets.yml`, which may not repeat one; two fields are core.yml's only: `only_when` limits a name to some `stack.yml` settings, and `per_container` makes each container hold its own value (`DATABASE_URL`). Add a secret a core container reads there, in the same commit; `test_core_secrets.py` fails on a variable a core container reads that is neither in core.yml nor in its `NOT_SECRETS` |
| postgres first-start passwords | a person runs `mb secrets provision` for fresh volumes: role passwords stay in an external host file, and container logins go to the chosen provider; env also uses an external names-only Compose override |
| project files in images | `/project` (pipelines, transform, semantic, terms, access, stack.yml) |
| raw sample schema | `raw_sample_ecommerce` |
| dbt layer schemas | `staging`, `intermediate`, `marts`: the name of a model's layer folder, for the organisation's models and the template's alike |
| dbt contract | the runner gives dbt `MB_RUN_ID` (the run's uuid; postgres builds marts in `marts__<first 12 hex>`; duckdb attaches the lake as `lake`, and a mart is a table of its `marts` schema) and `MB_RUN_PROFILES_DIR` (where the profiling pre-hook writes each table model's DuckDB profile), and names its target `prod` |
| staging contract model | `stg_<package>__<entity>` |
| filler | `stg_<package>__<source>_<entity>` |
| fills file | `transform/macros/staging_adapters.sql` |
| project-owned id helper | `transform/macros/adapter_id.sql`: `{{ adapter_id('<source>', '<column>') }}` |
| the sample's staging models in the library | `templates/ecommerce/transform/sample_models/` |

## Interfaces fixed across the core

### CLI commands (package `metrics_book`)

`metrics_book.cli:main` is the `mb` console script: when the first argument
names a command it builds a root with only that command's module, and
otherwise the full app. `metrics_book.cli:app`, built on first use, is the
full Typer app. It registers every module in `metrics_book/commands/`:

- a module that defines `app: typer.Typer` becomes a command group,
  `mb <module name>` (e.g. `mb secrets list`);
- a module that defines `command: Callable[..., None]` becomes a single
  command, `mb <module name>` (e.g. `mb check`).

Every command takes `--json`: with it, the command prints one JSON document
to stdout and nothing else.

### The project (package `metrics_book.project`)

```python
@dataclass(frozen=True)
class WarehouseConfig:
    type: str                       # "duckdb" | "postgres"
    settings: Mapping[str, object]

@dataclass(frozen=True)
class Schedule:
    job: str                        # e.g. "chain"
    cron: str                       # five fields
    max_wait_seconds: int
    sources: tuple[str, ...] = ()   # packages in pipelines/; empty means all

@dataclass(frozen=True)
class StackConfig:
    name: str                       # snake_case, ^[a-z][a-z0-9_]{0,39}$; stable across checkouts
    format: int                     # 1
    core: str                       # semver of the core this project is pinned to
    warehouse: WarehouseConfig
    secrets_provider: str           # "sops" | "env" | "infisical"
    schedules: tuple[Schedule, ...]
    search_provider: str            # "openai" | "gemini"
    search_model: str
    checks_off: tuple[str, ...]

@dataclass(frozen=True)
class Project:
    root: Path
    stack: StackConfig

def load_project(start: Path | None = None) -> Project:
    """Finds the nearest directory upwards with a stack.yml (or PROJECT_ROOT
    when set), validates every project file against the format schemas, and
    raises ProjectError naming the file and the problem."""
```

`stack.yml`, format 3:

```yaml
format: 4
name: acme
core: 0.1.0
warehouse:
  type: duckdb
  settings: {}
secrets:
  provider: sops
schedules:
  - job: chain
    cron: "0 * * * *"
    max_wait_seconds: 600
search:
  provider: openai
  model: text-embedding-3-large
checks:
  off: []
```

### App tables (Drizzle, `apps/api`)

The api owns every migration of the app database. The runner reads and
writes these through `jobs_rw`:

```
run(id uuid primary key default gen_random_uuid(),
    job text not null,
    trigger text not null check (trigger in ('schedule','manual','deploy','bench')),
    git_sha text not null,
    scale numeric,
    started_at timestamptz not null default now(),
    finished_at timestamptz,
    status text not null check (status in ('running','passed','failed','skipped')),
    error text)

run_step(id bigserial primary key,
         run_id uuid not null references run(id) on delete cascade,
         name text not null,
         kind text not null check (kind in ('dlt_pipeline','dlt_resource','dbt_build','dbt_model','publish','rollback','prepare_serving','lineage','embed')),
         started_at timestamptz not null,
         wall_ms integer not null,
         cpu_ms integer,
         peak_rss_bytes bigint,
         rows bigint,
         bytes bigint,
         status text not null check (status in ('passed','failed','skipped')),
         detail jsonb not null default '{}',
         log_tail text)

job_request(id uuid primary key default gen_random_uuid(),
            job text not null,
            args jsonb not null default '{}',
            trigger text not null default 'manual' check (trigger in ('schedule','manual','deploy','bench')),
            requested_by text not null,
            requested_at timestamptz not null default now(),
            taken_at timestamptz,
            run_id uuid references run(id))
```

Grants: `jobs_rw` selects, inserts and updates all three; `api_rw` selects
`run` and `run_step`, and selects and inserts `job_request`.

### Runner jobs (package `metrics_book_runner`)

A job is a module `metrics_book_runner/jobs/<name>.py` that defines:

```python
def run(ctx: JobContext) -> None: ...
```

`JobContext` (from `metrics_book_runner.context`):

```python
class JobContext(Protocol):
    run_id: str
    project: Project            # from metrics_book.project
    warehouse: Warehouse        # from metrics_book_runner.warehouses
    git_sha: str
    def run_step(self, name: str, kind: str, argv: Sequence[str],
                 env: Mapping[str, str] | None = None) -> StepResult:
        """Runs argv as a child process, records a run_step with wall time,
        CPU time and peak memory (getrusage), status, and the redacted last
        200 lines of output. Raises StepFailed on a non-zero exit, after
        recording it."""
    def record_step(self, name: str, kind: str, *, started_at: datetime,
                    wall_ms: int, status: str, rows: int | None = None,
                    bytes: int | None = None, detail: Mapping[str, object] | None = None) -> None:
        """Records a step measured by someone else (a dlt resource from the
        pipeline's trace, a dbt model from run_results.json)."""

@dataclass(frozen=True)
class StepResult:
    exit_code: int
    wall_ms: int
    cpu_ms: int
    peak_rss_bytes: int
    output_tail: str
```

### Warehouses (package `metrics_book_runner.warehouses`)

```python
def load_warehouse(config: WarehouseConfig) -> Warehouse: ...

class Warehouse(Protocol):
    type: str
    sql_dialect: str                                   # sqlglot and sqlfluff dialect
    dlt_loader_file_format: TLoaderFileFormat          # the files dlt loads the warehouse from
    def dlt_destination(self) -> Destination: ...      # dlt.common.destination.Destination
    def dbt_target(self) -> dict[str, object]: ...     # the target block of a profiles.yml
    def dbt_environment(self, run_id: str) -> dict[str, str]: ...  # what dbt reads from its environment in one run
    def prepare_serving(self, manifest_path: Path, out_dir: Path) -> None: ...
    def publish(self, run_id: str) -> None: ...
    def rollback(self) -> str: ...                     # returns the run_id now served
    def explain(self, sql: str) -> QueryPlan: ...
    def storage(self) -> StorageReport: ...
```

## The semantic layer

- `docs/decisions/semantic.md` first: the AML anfra 0.13.3 accepts (tags
  before the field, `'''` descriptions), measures on models and metrics in
  one dataset, where every file goes, and the checks.
- `uv run python templates/ecommerce/semantic/scripts/dev_anfra.py build`
  builds the template on sample data (seed 42, scale 0.1, last day
  2026-10-24) in about 30 seconds; `dev_anfra.py anfra <args>` then runs any
  `anfra` command on `templates/ecommerce/semantic/` over that build, with
  no network: `anfra validate`, `anfra show <dataset>`, `anfra query
  --dataset <name> '<aql>'`. Its state is under your worktree's
  `.metrics_book/state/dev/semantic/`, so worktrees do not share it.
- The AQL and AML skills are synced into `templates/ecommerce/semantic/.claude/skills/`
  by `uv run mb skills sync`: `aml` (with the type definitions), `aql`,
  `write-aql`, `validate-aql`, `build-data-app`. Never guess AML or AQL
  syntax; read the skill or try it with `dev_anfra.py`.
- `examples/ecommerce/` is a project with the template installed, and a test
  fails when its copy differs from `templates/ecommerce/`. After changing a
  template file, run `uv run mb templates install ecommerce` inside
  `examples/ecommerce/` and commit what it writes with your change. Resolve a
  merge conflict in `examples/ecommerce/templates.lock.yml` by installing
  again after the merge.
- When `mb check`'s TypeScript checks fail on a `pnpm install` that waits
  for a terminal, `node_modules` is still the link to the main checkout's:
  run the first step of "Your worktree's own environment". Never set
  `CI=true` to get past the prompt; through the link it deletes the main
  checkout's `node_modules`.
- A `stack/runner` or `stack/e2e` test that fails with Postgres "in recovery
  mode", a dbt timeout or exit code -9 ran short of Docker memory while other
  work built. Rerun that file alone before calling it a failure. Run
  `mb check --all --e2e` with nothing else running.

## CLI integration tests

CLI authorization integration is part of normal API Vitest tests, with a
listening `createApp`, real Postgres/Cerbos and real anfra for query tests.
It runs the actual Python command in an isolated external HOME with synthetic
credentials. There is no opt-in flag or silent skip. Run the harness alone with
Node 24 on PATH:

```bash
pnpm --filter @metrics-book/api exec vitest run src/rest/cli-harness.test.ts
pnpm --filter @metrics-book/api exec vitest run src/rest/cli-
pnpm --filter @metrics-book/api openapi --check
pnpm --filter @metrics-book/client gen:api --check
```

The second command includes every remote-command security file. Normal
`pnpm --filter @metrics-book/api test` includes these too. A change here gets
a security review that confirms the threat model against behavior.

## CLI reference

Run `uv run python apps/cli/scripts/sync_cli_reference.py` after adding a command
or changing its help. After a merge conflict on the page, regenerate it rather
than resolving it by hand. The script keeps the introduction in
`apps/docs/src/content/docs/reference/cli/commands.md` and regenerates the
commands below it. `--check` prints a diff and exits 1 when the page is stale.
`mb check` runs it for CLI and reference page changes.

## Screen checks

A screen change is checked with `check:ui -- --grep <its routes>`, which
starts the real api from your worktree with the built `dist/` as `SPA_DIR`,
on containers named after the worktree (the api tests' `mb_api_test_*`
Postgres and Cerbos, and an `mb-<worktree>-ui-*` anfra). It seeds the
example's catalog with the real catalog job, signs in through the dev
sign-in, and fails on any failed request unless the route is on `CANNOT_LOAD`
in `apps/web/scripts/spec-routes.ts` (`apps/web/AGENTS.md`, Check). The first
run in a worktree builds the sample data and the seed in about a minute;
later runs reuse both. Add to `CANNOT_LOAD` only data the stack cannot serve
yet, and name it in your report.
A fetch that starts after the quiet window is not waited for.

## Release and deploy

- Read `docs/decisions/release.md` before packaging or deployment changes.
  `apps/cli/scripts/release.py` prepares the changelog before the tag;
  `release_dry_run.py` proves local packaging without publishing and runs
  no test suite unless given `--heavy`. The first
  public release has not shipped. Tag-only signing and publishing run first at
  that release.
- `mb upgrade` changes managed files in a reviewed project pull request.
  Capture authorized closed months with `mb verify-baseline` before merging;
  `mb verify` reads deployment evidence afterwards with `agent_readonly` only.
  No agent holds a production write credential or deploys.
- A person provisions fresh-volume passwords with `mb secrets provision` and
  installs root-owned host code with `mb host-metrics`. Keep host environment
  files and both Compose overrides outside projects. Put extra mappings in the
  operator's names-only local override; provisioning rewrites only its own.
  Collector output uses `/var/lib/metrics-book/textfiles/<project>`. The
  Linux proof belongs in `docs/decisions/evidence/host_unit_linux.md`.
- `docs/operations/public-demo.md` records the sample demo and its open go-live
  checks. Offsite backup installation uses `docs/operations/backup-offsite.md`.
  Railway images bake in their required configuration, but a local image build
  does not prove the deployment. Checks on a live Railway account remain open.
