# How to check

Moved from the root `AGENTS.md`. Read it before you run a test, choose which tests to run, or ask for a server run.

`uv sync` installs `mb` into the checkout's `.venv`, not onto `PATH`: run it
as `uv run mb <command>`, or activate `.venv` first. The commands below are
written as `mb` for short.

```bash
mb fmt               # every formatter; --check changes nothing
mb check             # the light set: lint and types of changed files, changed tests,
                     # the test beside each changed file, and the fast suite
mb check --no-docker # the light set with Docker tests left out
mb check --no-tests  # format, lint and types only, as the commit hook runs it
mb check --area      # every check and test of each area you changed
mb check --all       # every area and security scanner
```

Run plain `mb check` on your branch. Before it, `mb check --dry-run --json`
shows the selected tests, why each was picked, and `area_tests_not_run`: what
only `--area` runs. The diff is taken from the merge base with `main` or
`origin/main`, whichever is closer to `HEAD`; nothing is fetched.
The pre-commit hook runs `mb check --staged --no-tests`: format, lint and
types of the staged files, and no test. A green commit says nothing about
tests; it lists them under `area_tests_not_run`. Run the ones your change
touches before you ask for the merge, on a test server when you have one
(Test budget, below), and say in the pull request which ran and on which
commit. Merging
`main` into your branch checks only the files where the staged tree differs
from `MERGE_HEAD`: your branch's own work and any conflict resolution. What
`main` changed was checked on `main`.
`mb check --only <name> --json` reruns one named check and what it depends
on. Use `--area` for a change that reaches across its area.

The four big suites run as area shards, one check each: `pytest apps/cli`,
`pytest stack/runner`, `vitest apps/api` and `vitest apps/web`. A shard is
named for its area, such as `pytest apps/cli: check` or
`vitest apps/api: routes`, and `SUITE_SHARDS` in
`apps/cli/src/metrics_book/checks/builtin.py` lists each one's folders.
To run the shard of the area you touched, quote its name:
`mb check --only "pytest apps/cli: check"`. A bare suite name, such as
`--only "pytest apps/cli"`, runs all of that suite's shards.
`area_tests_not_run` names the shards. A new test folder goes in one shard's
list; the shard test fails until it does.
`stack_tests` and `pytest_agent_evals` split the same way into parts, listed by
`STACK_TEST_SHARDS` and `AGENT_EVAL_SHARDS`.

| Folder you changed | Shard |
|---|---|
| `apps/cli/tests/check` | `pytest apps/cli: check` |
| `apps/cli/tests/checks`, `anfra_check`, `brand`, `conventions`, `dbt_rules`, `labels`, `marts`, `metric_values`, `palettes`, `perf`, `project_check`, `quality`, `semantic_rules`, `tags`, `template_semantics` | `pytest apps/cli: checks` |
| `apps/cli/tests/dev`, `host_metrics`, `ops`, `release`, `remote`, `sizing`, `upgrade`, `verify` | `pytest apps/cli: dev` |
| `apps/cli/tests/templates`, `init` | `pytest apps/cli: templates` |
| any other `apps/cli` folder | `pytest apps/cli: project` |
| `stack/tests` | `stack_tests: images`, `packages`, `other` |
| `apps/cli/tests/agent_evals` | `pytest_agent_evals: tasks`, `wholesale`, `sql`, `other` |
| `stack/runner` serving, served generation and published export tests | `pytest stack/runner: serving` |
| other `stack/runner` warehouses, catalog | `pytest stack/runner: warehouses`, `catalog` |
| backup, restore and rollback jobs | `pytest stack/runner: recovery` |
| sync and publish jobs | `pytest stack/runner: syncs`, `publish` |
| other `stack/runner/tests/jobs` | `pytest stack/runner: jobs` |
| lane and secret boundary security tests | `pytest stack/runner: isolation` |
| any other `stack/runner` file | `pytest stack/runner: lanes` |
| `apps/api/src/services` | `vitest apps/api: services` |
| `apps/api/src/services/query-warning-decisions-*.test.ts` | `vitest apps/api: warnings` |
| the Vitest `serial` project of `apps/api` | `vitest apps/api: serial` |
| `apps/api/src` rest, mcp, http, spa, semantic | `vitest apps/api: routes` |
| `apps/api` access, admin, auth, db, ops, sync, `test/` | `vitest apps/api: access` |
| `apps/web/src` admin, goals, home, search, settings | `vitest apps/web: stack_admin` |
| `apps/web/src` catalog, pages, reports | `vitest apps/web: stack_catalog` |
| any other `apps/web/src` folder | `vitest apps/web: stack_shell` |

The `unit` shards of the API and web run the files of the Vitest `unit`
project. `SUITE_SHARDS` is the exact list.

`mb check --no-docker` runs the light set without Docker: it applies
`-m "not docker"` and names the excluded files under `area_tests_not_run`.
The same works by hand: `uv run pytest <paths> -m "not docker"`. The API's
`unit` Vitest project needs no services: `pnpm --dir apps/api test:unit`.
How the `docker` marker is assigned: `docs/build/README.md`.

The fast suite, about 600 tests, is part of every light run:

```bash
uv run pytest apps/cli/tests/agent_first apps/cli/tests/dev/test_shipped_files.py apps/cli/tests/test_help.py \
  apps/cli/tests/secrets/host_launch_security_test.py::test_every_compose_interpolation_is_reserved_for_projects \
  apps/cli/tests/secrets/test_core_secrets.py::test_every_variable_a_core_container_reads_is_declared_or_not_a_secret
```

The last two fail when a variable the api, the runner, an image or compose
names is neither declared nor reserved. Declare a secret in `secrets/core.yml`.
Add any other variable to `PROJECT_RESERVED_NAMES` in `secrets/manifest.py` and
to `NOT_SECRETS` in the test. A string that only looks like one goes in
`NOT_SETTINGS`. The two must run: a run that skips or leaves out either fails.

| Tier | Target, not a measurement | Runs |
|---|---|---|
| 1 | under 2 minutes | `mb check`, or the one test file you are touching |
| 2 | minutes | the changed dbt models and downstream on sample data, api tests on real Postgres, the security tests of the areas changed |
| 3 | about 20 minutes, none over 30 | `mb check --all --e2e`, end to end on `duckdb` |

On a branch you run the light set once, `mb check` or the same tests by file
name on a test server, which covers the test files
you changed, the test beside each changed file, the fast suite, and lint and
types for the files you touched. Add tier 2 for the area you changed when it
is a dbt model, an api route or a security test. Never start a full run on
a branch: the full suite, tier 3, runs once, alone, at the merge to `main`.
A full run keeps every `*_security_test` file, lint, types, the scanners,
the unit suites and the end-to-end groups that hold a security test; the other
shard files and end-to-end groups, the agent evals and the full numeric
warning sweep run under `release.py verify --heavy` (`MB_TEST_ROTATION=all`),
on request, and `--all --dry-run
--json` lists them under `left_out_by_design`. Why it is split this way: [D8](docs/specs/2026-11-17-test-architecture.md#d8-prove-each-thing-where-it-can-change-martin-17-november-2026), [D9](docs/specs/2026-11-17-test-architecture.md#d9-agents-run-the-light-set-the-full-suite-runs-once-at-the-merge-to-main-martin-19-november-2026)
and [D11](docs/specs/2026-11-17-test-architecture.md#d11-medium-and-low-tests-measure-a-third-as-much-martin-23-november-2026).

A full run replays a check whose inputs are byte-identical to a green run of
it: a stopped or failed run's rerun does not repeat what passed. The key covers
every file of the checkout, the command, the environment (`PATH` too), the
tools and the date, so any change to any file reruns every check; nothing narrows it to an
area, because the areas read each other. `--json` shows each check's `cache`
(status, key, the run it came from) and `result_cache`; `--no-cache` runs and
keeps nothing, and the light set, `--area`, scanners, `--only` names and
releases never replay. A security test is replayed only if it passed with no
skipped test on exactly these bytes. The store lives outside the checkout
(`MB_CHECK_CACHE_DIR`); never edit it to get a pass, and deleting the folder
is always safe. Design: [D14](docs/specs/2026-11-17-test-architecture.md#d14-a-full-run-replays-a-green-result-whose-inputs-are-byte-identical-8-december-2026).

High never shrinks: every `*_security_test` file, the protected end-to-end
groups and the scanners keep measuring all they measure. Medium and Low
tests measure less instead, and every cut goes in `docs/build/test-cuts.md`
with what it no longer measures. Other stacks on the machine keep running
while you test.

A test over 30 minutes is a bug. No single check or test command takes
longer than 30 minutes on a quiet developer machine, and the whole tier 3
run aims at 20. A longer run is a bug to fix, not a cost to plan around:
make it parallel or share its setup, never drop or loosen what it proves.
Each check keeps within its deadline in [D1](docs/specs/2026-11-17-test-architecture.md#d1-one-scheduler-with-a-deadline-per-check).

On Linux, full runs and Docker proofs can run inside the test image,
`stack/dev/test.Dockerfile`, so the host needs only Docker and git
(`stack/dev/README.md`). A tool the tests need goes in `stack/dev/setup.sh`,
not on the host by hand.

Test budget: a branch tests only what it changes, a few minutes. Commit, then
run `stack/dev/test-vm.sh plan` from your checkout. It reads git, runs nothing,
and lists the test files for the diff: the tests you changed, the tests that
import each changed module or file, and the tests that name a changed script.
It also names the areas the diff changes by the release's own rule
(`areas_of_paths` in `apps/cli/scripts/release.py`); the security tests of those
areas belong in the run. Those of `apps/cli` take hours, so there the plan
narrows to test folders only where its own tests show who reads a file: a file
in `apps/cli/tests/<folder>` touches that folder, a module in
`apps/cli/src/metrics_book/<package>` that an `apps/cli` test imports the
folders named after its package or itself (`checks/lint.py` touches
`apps/cli/tests/checks`), and a script in `apps/cli/scripts` the folders of the
tests that name it. Every security test that imports or names your change comes
too. Anything else plans all of them: a file no `apps/cli` test reaches, a
module none imports or whose package and name no test folder carries
(`commands/query.py`), data the app reads, a package's `__init__.py`, a module
25 test files import, a helper directly in `apps/cli/tests`. It lists the files
it leaves to the release; `--areas apps/cli` runs all. Only direct importers
count, so a branch proof can leave out a security test that reaches your module
through another module; the release runs every one. The release adds `stack/e2e`
and `stack/tests` for a change in an app or the stack; the plan
names them as an option, with 60 minutes, for a change that reaches that far. A
file the rule cannot place makes it every area, except `stack/dev/test-vm.sh`,
which is an area of its own here (no security test exercises it). A changed file
under "no test found", a deleted file nothing imports and uncommitted changes
are each said in the plan: they need a decision from you, not a wider run. The
Python tests of `apps/site` read the built site, so a proof refuses them and the
plan points to `mb check`'s `site_pages`. Paste the proof command it prints.

A pull request gets one server run, `test-vm.sh proof --tests SHA --areas A
FILE...`, stopped after 10 minutes (`--minutes N` sets up to 60); merging `main`
is no reason for another unless it conflicted in your own code. It refuses, before
running anything, a file that is not a tracked test file, an area it does not know
and a run with nothing in it. It runs the files first and stops there when one
fails, then runs the security tests of the areas. Each suite root gets its own
call, because `stack/e2e` and `stack/tests` cannot share a pytest call. The log
names every test, and a call quiet for 3 minutes says so with its last line. A
skipped test fails the proof and is listed.
A proof runs two Python tests at once, which fits one slot. With the server to itself
(`--exclusive`), add `--workers 6` after the SHA: on 12 CPUs the same 476 tests took 77
seconds instead of 122, and ten at once were no faster.
`proof SHA -- CMD` still works: name the test files in the command, as a folder or
a script hides what runs. The run's `receipt:` line says the files named and the
minutes used against the limit. A branch proof is not the full
security floor: only the release runs every required file, and
`release.py security-runs` decides which ran. Never run `mb check` on a server,
never start a second copy of a proof that is queued or running, and never set 60
minutes by habit. A release gets targeted server runs, not the full suite
(Through Git, rule 6).

Tests run against real Postgres, never a mock. A skipped test is a failed
test. Nothing is done before its area's check passes.

## The paid tests on a real account

Two tests run a project on a real BigQuery account. They cost money, so only a
maintainer runs them, by hand. No check, light set or workflow collects
`stack/e2e_real`. An agent runs them only when a maintainer asks for that run, and never
asks for the key.

Prove a claim with the smallest data that shows it. The example at the scales below
is enough: one chain bills about 6 GiB, the first test about 17 GiB in all, and
BigQuery's first 1 TiB a month is free. Before you ask for a run, say in one line what
it proves and what the last such run billed. Set `MB_E2E_MAX_BILLED_BYTES` to a few
times that, never to the worst case you can think of. A yes to one run, its cost or
its key covers that run and no other. For more data, first name what the example
cannot show and the smallest size that shows it.

Each needs a Google Cloud project used for nothing else, with billing on, and a
service account with the role in `apps/docs/src/content/docs/deploy/warehouses.md`. The test refuses a
project that holds a dataset you did not list, and at the end deletes the datasets
this run's installation made.

| Variable | What it says |
|---|---|
| `WAREHOUSE_BIGQUERY_CREDENTIALS_JSON` | The service account's key, as the core reads it |
| `MB_E2E_WAREHOUSE_SETTINGS` | `warehouse.settings` of `stack.yml` as JSON: `project`, `location`, `max_bytes_billed_per_query` (at most 5 GiB), `max_chain_runs_per_day` (at most 4) |
| `MB_E2E_SPEND_APPROVED` | `yes`, set by the person who pays |
| `SOURCES__SAMPLE_ECOMMERCE__SCALE` | At most 0.1. Unset is 0.02 in the first test. The second needs 0.1 |
| `MB_E2E_MAX_BILLED_BYTES` | Optional. The most the whole run may bill, checked after each step: 50 GiB unless set |
| `MB_E2E_DROP_DATASETS` | Optional. Datasets already in the project, with commas between them, that the test deletes first |
| `MB_E2E_LEAVE_OUT` | Optional. The test's own models to go without, once one is known to fail |
| `MB_E2E_STEPS` | Optional. Only these steps after the first run, with commas between them, to look into one that failed. A run of some steps proves only those |
| `MB_E2E_KEEP` | Optional. `1` keeps the datasets of this run. The next run then needs them in `MB_E2E_DROP_DATASETS` |

```bash
uv run --frozen python stack/e2e_real/preflight.py    # what is missing; sends nothing

# Loads, builds, copies, publishes, rolls back and prunes. No Docker; a laptop is enough.
uv run --frozen pytest -s -n 0 stack/e2e_real/test_build_and_copy.py

# The whole stack in Docker, on a server. Without -s: only captured output is redacted.
uv run --frozen pytest -n 0 stack/e2e_real/test_real_account.py
```

On a test server the key goes in through `test-vm.sh proof --exclusive --stdin`
(`stack/dev/README.md`), never through a file there or a command line, and no other
run goes on beside it.

Leave time before the proof's limit. A run that reaches it is killed 30 seconds later, before it
has deleted its datasets or written its evidence. On a server the first test's first run took 29
minutes at scale 0.1, so use 0.02 or fewer steps there. After such a run, look
at what is left in the project, and name it in `MB_E2E_DROP_DATASETS` for the next one.

What each measured is in `.metrics_book/state/e2e_real/build_and_copy.json` and
`real_account.json`, which git ignores. The key, the project and the account are
replaced in both, and in all that the tests print. Stop a run with Ctrl-C once: it
then deletes what it made. A run that was killed leaves its datasets, and the next
one names them in its refusal.

After a change in that folder, run the free tests beside them. They run every step of
the first test on a stand-in for BigQuery in about five minutes, with real dbt and DuckDB:

```bash
uv run --frozen pytest -q -n 0 stack/e2e_real/test_preflight.py stack/e2e_real/test_stand_in.py
```
