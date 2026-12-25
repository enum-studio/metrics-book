"""The checks every checkout has, by area; the scanners are the ones `--all` adds.

A command is written as one string, with `{files}`, `{python_package}` or
`{node_package}` where the changed files go (see registry.Check). `{python}` is
the interpreter mb runs in and `{config}` the folder of configs mb ships, for the
tools that read mb's own configuration.
metrics_book.checks.tools says where each scanner runs from.

The registry leaves out the checks a project turns off, so nothing here reads
the stack.yml.
"""

from collections.abc import Callable
from pathlib import Path

from metrics_book.assets import ASSETS
from metrics_book.checks.astro_types import SYNCS as ASTRO_SYNCS
from metrics_book.checks.containers import Stack, WorkerContainer
from metrics_book.checks.files import (
    in_node_repository,
    is_dbt_sql,
    is_node_package_input,
    is_prettier_file,
    is_python,
    is_python_package_input,
    is_script,
    is_stack_input,
    is_test_fixture,
    is_workflow,
    is_yaml,
    package_of,
)
from metrics_book.checks.registry import AGENT_EVALS_CHECK, Check, register
from metrics_book.checks.semgrep import process_report
from metrics_book.checks.services import API_TEST_STACK
from metrics_book.checks.shards import Shard
from metrics_book.checks.site_pages import DOCS_DIST
from metrics_book.checks.tools import PRETTIER, RUFF_FORMAT, TRIVY_CANARY, words
from metrics_book.checks.verdict import trivy_report


def is_linted_dbt_sql(path: Path) -> bool:
    """sqlfluff renders a model with dbt, so it lints SQL in a dbt project; a
    template's files are linted where they are installed, in examples/ecommerce."""
    return (
        (is_dbt_sql(path) or path.name == "dbt_project.yml")
        and package_of(path, "dbt_project.yml", root_counts=True) is not None
        and not is_test_fixture(path)
    )


AGENT_EVALS = Path("apps/cli/tests/agent_evals")


def is_agent_evals_input(path: Path) -> bool:
    return (
        is_python_package_input(path)
        and path.is_relative_to("apps/cli")
        and Path("apps/cli/pyproject.toml").is_file()
    )


# agent_evals files that tests outside the folder read, with those tests. A change
# to one plans them, because the `pytest apps/cli` check leaves the folder out.
AGENT_EVALS_READERS: dict[Path, tuple[Path, ...]] = {
    AGENT_EVALS / "grader_support.py": (
        Path("apps/cli/tests/check/subprocess_data_flow_security_test.py"),
    ),
    AGENT_EVALS / "verdict_security_test.py": (
        Path("apps/cli/tests/check/test_docker_selection.py"),
    ),
}


# Tests in agent_evals that guard other code, each as one node: the whole file
# starts Docker graders. A change to a listed input (a file, or a folder for its
# Python files) plans that node. The registry test asserts the grader names a
# phase for every registered check, and a check can be registered in any module
# of the checks folder.
AGENT_EVALS_NODES: tuple[tuple[tuple[Path, ...], Path, str], ...] = (
    (
        (
            Path("apps/cli/src/metrics_book/checks"),
            Path("apps/cli/src/metrics_book/agent_evals/grading.py"),
        ),
        AGENT_EVALS / "verdict_security_test.py",
        "test_check_phases_cover_registry",
    ),
)


def is_pytest_input(path: Path) -> bool:
    return is_python_package_input(path) and (
        not path.is_relative_to(AGENT_EVALS) or path in AGENT_EVALS_READERS
    )


TEST_REPORTER = Path(__file__).with_name("failure-reporter.mjs")

# mypy and pytest read the package they check, so they run from its own
# environment; the Python tools below run from mb's.
CHECKS: tuple[tuple[str, str, str, Callable[[Path], bool]], ...] = (
    (
        "ruff_check",
        "python",
        "{python} -m ruff check --no-cache --config {config}/ruff_config.toml {files}",
        is_python,
    ),
    ("ruff_format", "python", f"{RUFF_FORMAT} --check {{files}}", is_python),
    # Each package keeps its own cache: concurrent runs on one SQLite cache crash
    # mypy with an internal error.
    (
        "mypy",
        "python",
        "uv run --frozen mypy --strict --cache-dir {python_package}/.mypy_cache "
        "{python_package}/src",
        is_python,
    ),
    (
        "pytest",
        "python",
        "uv run --frozen pytest -q {python_package}",
        is_pytest_input,
    ),
    (
        "dbt_project_layout",
        "sql",
        "{python} -m metrics_book.dbt_rules.projects",
        lambda _: Path("stack.yml").is_file(),
    ),
    (
        "sqlfmt",
        "sql",
        "{python} -m metrics_book.dbt_rules.format --check -- {files}",
        is_dbt_sql,
    ),
    (
        "sqlfluff_lint",
        "sql",
        # sqlfluff renders dbt's macros with dbt, which needs a profile, so it runs
        # through the module that sets one up and lints with only mb's config. The
        # dialect is the warehouse's, on the command line over the config's.
        "{python} -m metrics_book.dbt_rules.lint --format-check "
        "--config {config}/sqlfluff.cfg --dialect {sql_dialect} -- {files}",
        is_linted_dbt_sql,
    ),
    # The TypeScript tools need the node_modules of a root package.json, which a
    # project made by mb init has none of: there is nothing for them to read.
    (
        "prettier_check",
        "typescript",
        f"{PRETTIER} --check {{files}}",
        in_node_repository(is_prettier_file),
    ),
    # eslint's own config decides what it lints; a file it ignores, such as a
    # semgrep rule's fixture, is no warning.
    (
        "eslint",
        "typescript",
        "pnpm exec eslint --no-warn-ignored {files}",
        in_node_repository(is_script),
    ),
    (
        "tsc",
        "typescript",
        "pnpm --dir {node_package} exec tsc --noEmit",
        in_node_repository(is_node_package_input),
    ),
    (
        "vitest",
        "typescript",
        "pnpm --dir {node_package} exec vitest run",
        in_node_repository(is_node_package_input),
    ),
    ("stack_tests", "python", "uv run --frozen pytest -q stack/tests", is_stack_input),
    (
        "yamllint",
        "yaml",
        "{python} -m yamllint --config-file {config}/yamllint.yml {files}",
        is_yaml,
    ),
)


# Match the lockfile preset in osv-scanner v2.7.1 and its pinned Scalibr extractors.
LOCKFILES = frozenset(
    [
        "conan.lock",
        "package_config.json",
        "pubspec.lock",
        "mix.lock",
        "go.mod",
        "cabal.project.freeze",
        "stack.yaml.lock",
        "buildscript-gradle.lockfile",
        "gradle.lockfile",
        "verification-metadata.xml",
        "pom.xml",
        "bun.lock",
        "package-lock.json",
        "npm-shrinkwrap.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "packages.config",
        "packages.lock.json",
        "composer.lock",
        "Pipfile.lock",
        "poetry.lock",
        "pdm.lock",
        "pylock.toml",
        "uv.lock",
        "renv.lock",
        "Gemfile.lock",
        "gems.locked",
        "Cargo.lock",
        "Package.resolved",
        "Directory.Packages.props",
        "Directory.Build.props",
        "osv-scanner-custom.json",
    ]
)

# Keep both check names for checks.off compatibility; neither reads project rules.
OWN_SEMGREP_RULES = Path(".semgrep")
CORE_SEMGREP_RULES = ASSETS / "semgrep"
PINNED_SEMGREP_RULES = ("--config", str(ASSETS / "semgrep_rules.json"))
# Semgrep would start one worker per engine CPU while counting as one slot. A
# fixed count keeps its share of the run honest; the dataflow retry still runs
# its timed-out files alone with --jobs=1.
SEMGREP_JOBS = 8
SEMGREP = (
    "semgrep",
    "scan",
    "--jobs",
    str(SEMGREP_JOBS),
    "--error",
    "--metrics",
    "off",
    "--timeout",
    "600",
    "--timeout-threshold",
    "1",
    "--max-target-bytes",
    "0",
    "--json",
)


def every_file(path: Path) -> bool:
    return True


def is_lockfile(path: Path) -> bool:
    return (
        path.name in LOCKFILES
        or path.name.endswith((".deps.json", ".csproj", ".vbproj", ".fsproj"))
        or ("requirements" in path.name and path.suffix == ".txt")
        or path.match("pylock.*.toml")
        or path.as_posix()
        in {
            "lib/apk/db/installed",
            "var/lib/apk/db/installed",
            "usr/lib/apk/db/installed",
            "var/lib/dpkg/status",
            "usr/lib/opkg/status",
        }
        or (
            path.as_posix().startswith("var/lib/dpkg/status.d/")
            and not path.name.endswith(".md5sums")
        )
    )


def is_zizmor_input(path: Path) -> bool:
    return is_workflow(path) or path.name in {
        "action.yml",
        "action.yaml",
        "dependabot.yml",
        "dependabot.yaml",
        ".pre-commit-config.yml",
        ".pre-commit-config.yaml",
        ".pre-commit-hooks.yml",
        ".pre-commit-hooks.yaml",
    }


def has_own_semgrep_rules(path: Path) -> bool:
    return OWN_SEMGREP_RULES.is_dir()


def lacks_own_semgrep_rules(path: Path) -> bool:
    return not OWN_SEMGREP_RULES.is_dir()


# A scanner applies when a file it reads is there: zizmor stops with
# "no inputs collected" in a repository that has none, and
# osv-scanner stops on a lockfile it is named that does not exist.
SCANNERS: tuple[tuple[str, str, Callable[[Path], bool]], ...] = (
    (
        "gitleaks_tree",
        "gitleaks dir --config {config}/gitleaks_config.toml "
        "--redact --no-banner --no-color .",
        every_file,
    ),
    (
        "gitleaks_history",
        "gitleaks git --config {config}/gitleaks_history.toml "
        "--redact --no-banner --no-color .",
        every_file,
    ),
    (
        "osv_scanner",
        "osv-scanner scan source --config {config}/osv_scanner.toml -- {files}",
        is_lockfile,
    ),
    (
        "trivy_config",
        "trivy config --config {config}/trivy_config.yaml --exit-code 1 "
        "--format json --include-non-failures .",
        every_file,
    ),
    (
        "trivy_image",
        "{python} -m metrics_book.checks.image_scan",
        every_file,
    ),
    (
        "zizmor",
        "zizmor --config {config}/zizmor.yml "
        "--strict-collection --no-ignores -- {files}",
        is_zizmor_input,
    ),
)


# apps/api shares the docs build output with site_pages. The runner suite holds
# nothing: each pytest session names its Postgres servers after its own run id.
TEST_RESOURCES = {
    # docs_security_test.ts builds apps/docs/dist, as site_pages does.
    Path("apps/api"): frozenset({DOCS_DIST}),
}

# The suites that borrow the checkout's API test stack (apps/api/test/compose.yml).
TEST_SERVICES = {
    package: frozenset({API_TEST_STACK})
    for package in (
        Path("apps/cli"),
        Path("apps/api"),
        Path("apps/web"),
        Path("stack/runner"),
    )
}

# The compose stacks a suite keeps up, so the scheduler admits it by their CPU
# limits beside the e2e groups (architecture D13). A suite that borrows the API
# test stack counts all of it: the stack serves that suite's workers, and on 3
# December 2026 two e2e groups beside five such suites drove the 12-CPU test VM
# to load 38 while docker exec calls timed out.
API_TEST_COMPOSE = Stack("apps/api/test/compose.yml")
TEST_STACKS = {package: (API_TEST_COMPOSE,) for package in TEST_SERVICES}
# stack/tests start the services of the production compose file.
STACK_TEST_STACKS = (Stack("stack/compose.yml"),)

# The containers each pytest worker of a suite starts for its session and most
# of its test files use, counted once per worker the scheduler grants
# (architecture D13). Each limit is read where the container is started. A
# runner worker's own Postgres (testkit_postgres) runs with no CPU limit; it
# runs the image and migrations of the stack's postgres service, so it counts
# at that service's limit, 1 CPU. Left out: containers one test starts and
# removes (anfra.server, a test's own start_database), and session containers
# that one test file starts (testkit_cerbos in backup_security_test and
# test_cerbos_check, testkit_postgres in sql_runner_catalogue_security_test,
# the cerbos and semgrep tool containers), which at most a few workers hold.
TEST_WORKER_CONTAINERS = {
    Path("stack/runner"): (
        WorkerContainer("stack/compose.yml", "postgres"),
        WorkerContainer("stack/testkit/src/testkit/runner.py", "CPUS"),
    ),
    Path("apps/cli"): (
        WorkerContainer("stack/testkit/src/testkit/anfra.py", "TOOL_CPUS"),
    ),
}

# vitest apps/api scales cerbos_worker to its workers minus one
# (apps/api/test/database.ts); counting one per worker errs high by one. The web
# suite's seed starts one anfra for the whole run.
VITEST_WORKER_CONTAINERS = {
    Path("apps/api"): (WorkerContainer("apps/api/test/compose.yml", "cerbos_worker"),),
}
VITEST_RUN_CONTAINERS = {
    Path("apps/web"): (
        WorkerContainer("apps/api/test/anfra-fixture.ts", "ANFRA_SERVER_CPUS"),
    ),
}

# The four suites that outgrew one deadline run as one check per area, each
# with its own deadline, ledger entries and admission (architecture D1, D13).
# Shards replace a package's resources.
# apps/api's serial project must not share the machine with its parallel files,
# as it never did in one run: it holds each parallel shard's resource, and the
# parallel shards hold only their own, so they still run beside each other.
API_SERVICES, API_ROUTES, API_ACCESS = "api-services", "api-routes", "api-access"
API_WARNINGS = "api-warnings"
# The web stack project builds apps/web/dist and serves the seed from it, so its
# shards take turns; it runs one file at a time, so each needs one worker.
WEB_DIST = "web-dist"
# stack_tests and pytest_agent_evals are single checks that outgrew one deadline
# at the 4 December 2026 release gate (1,833 and 1,841 seconds). Each runs as
# parts named `<check>: <part>`, with the paths of the same Shard type, relative
# to the folder the check runs. A file is in one part and each xdist group
# stays in one file or in files of one part (test_suite_shards.py checks it),
# so a session fixture starts once per part. The part that is the rest runs
# every file no other part names.
STACK_TESTS = Path("stack/tests")
STACK_TEST_SHARDS = (
    # The API image's file cases and the two proofs in a Docker of their own.
    Shard(
        "images",
        (
            "api_image_files_security_test.py",
            "cerbos_restart_test.py",
            "test_dev_clean_real_cache.py",
        ),
    ),
    # The cloud images and the warehouse gateway and relay stacks.
    Shard(
        "gateways",
        (
            "test_railway_cloud_images.py",
            "warehouse_gateway_*_test.py",
            "warehouse_relay_security_test.py",
        ),
    ),
    # The jobs image's package installs, the emulated foreign architecture
    # included, apart so its minutes under emulation have a deadline of their own.
    Shard("packages", ("jobs_packages_security_test.py",)),
    # The static compose, pin and render checks.
    Shard(
        "other",
        (
            "age_key_mount_security_test.py",
            "anfra_render_security_test.py",
            "compose_security_test.py",
            "dockerfile_syntax_pin_security_test.py",
            "image_pins_security_test.py",
            "image_tools_pin_security_test.py",
            "named_build_contexts_security_test.py",
            "step_identity_security_test.py",
            "sync_networks_security_test.py",
            "test_anfra_render_support.py",
            "test_warehouse_gateway_support.py",
            "warehouse_names_security_test.py",
            "worker_startup_security_test.py",
        ),
        rest=True,
    ),
)
AGENT_EVAL_SHARDS = (
    # The task graders' verdicts on fresh solutions.
    Shard("tasks", ("test_tasks.py",)),
    # The wholesale_portal task's contracts, decisions and capture routes, apart
    # from the other tasks so neither part nears the deadline under a full run.
    Shard("wholesale", ("test_wholesale_task.py",)),
    # The captured SQL graders.
    Shard("sql", ("captured_sql_security_test.py",)),
    # The agent evals' own security tests, the verdicts, and the rest.
    Shard(
        "other",
        (
            "agent_evals_security_test.py",
            "compile_catalog_security_test.py",
            "offline_packages_security_test.py",
            "test_eval_cache_project.py",
            "test_eval_failures.py",
            "test_grading.py",
            "test_onboarding_grader.py",
            "test_process_cleanup.py",
            "test_proxy_mutants.py",
            "usage_security_test.py",
            "verdict_security_test.py",
        ),
        rest=True,
    ),
)
SUITE_SHARDS: dict[Path, tuple[Shard, ...]] = {
    Path("apps/cli"): (
        # mb check itself: planning, light selection, scheduling and e2e proofs.
        Shard("check", ("tests/check",)),
        # The checks mb check runs, and the rules they apply.
        Shard(
            "checks",
            (
                "tests/checks",
                "tests/anfra_check",
                "tests/brand",
                "tests/conventions",
                "tests/dbt_rules",
                "tests/kit",
                "tests/labels",
                "tests/marts",
                "tests/metric_values",
                "tests/palettes",
                "tests/perf",
                "tests/project_check",
                "tests/quality",
                "tests/semantic_rules",
                "tests/tags",
                "tests/template_semantics",
            ),
        ),
        # Running a stack: mb dev, ops, remote hosts, releases, upgrades and
        # verify. The tests/dev files that share one compose namespace per
        # worker stay in this one shard.
        Shard(
            "dev",
            (
                "tests/dev",
                "tests/host_metrics",
                "tests/sizing",
                "tests/ops",
                "tests/release",
                "tests/remote",
                "tests/upgrade",
                "tests/verify",
            ),
        ),
        # The template library: install, remove, copy and mb init, each
        # building the template's dbt project.
        Shard("templates", ("tests/templates", "tests/init")),
        # The project format and the commands that write it; the rest.
        Shard(
            "project",
            (
                "tests/agent_first",
                "tests/apps",
                "tests/goals",
                "tests/metric",
                "tests/page_catalog",
                "tests/pages",
                "tests/project",
                "tests/reports",
                "tests/secrets",
                "tests/skills",
                "tests/writes",
                "tests/*.py",
                "src",
            ),
            rest=True,
        ),
    ),
    Path("stack/runner"): (
        # Serving a published generation to anfra and exporting from it: half
        # the warehouse tests' time when every case runs at release.
        Shard(
            "serving",
            (
                "tests/warehouses/*serving*_test.py",
                "tests/warehouses/test_serving_*.py",
                "tests/warehouses/served_generation_security_test.py",
                "tests/warehouses/published_export_security_test.py",
            ),
        ),
        # The other warehouse tests: the files above are carved out of the folder.
        Shard("warehouses", ("tests/warehouses",)),
        # Backup, restore and rollback; the restore sandbox's tests alone hold
        # a tenth of the runner's Docker tests.
        Shard(
            "recovery",
            (
                *(
                    f"tests/jobs/{name}.py"
                    for name in (
                        "backup_security_test",
                        "restore_page_previews_security_test",
                        "restore_test_security_test",
                    )
                ),
                # Every warehouse's rollback test, named here by no warehouse.
                "tests/jobs/*rollback_test.py",
                "tests/restore_*_test.py",
                "tests/test_backup_*.py",
            ),
        ),
        # Reverse ETL: the sync worker, sender and lane, and their jobs.
        Shard(
            "syncs",
            (
                "tests/sync_*_test.py",
                "tests/test_sync_*.py",
                "tests/jobs/sync_*_test.py",
            ),
        ),
        # Publishing a generation and pruning old ones.
        Shard(
            "publish",
            (
                "tests/jobs/test_publish*.py",
                "tests/jobs/publication_*_test.py",
                "tests/jobs/*prune*_test.py",
            ),
        ),
        # The other jobs: the files above are carved out of the folder.
        Shard("jobs", ("tests/jobs",)),
        Shard("catalog", ("tests/catalog",)),
        # What a lane may reach: its environment, its children, secrets and
        # the uid boundary.
        Shard(
            "isolation",
            tuple(
                f"tests/{name}.py"
                for name in (
                    "action_lane_security_test",
                    "action_worker_security_test",
                    "child_spawn_security_test",
                    "context_security_test",
                    "crontab_security_test",
                    "descendant_deadline_security_test",
                    "lane_environment_security_test",
                    "lane_process_security_test",
                    "redaction_security_test",
                    "startup_refusal_security_test",
                    "test_network_security_test",
                    "test_secret_reach_security_test",
                    "uid_boundary_security_test",
                )
            ),
        ),
        # The runner's own process: its CLI, schedule, records and serving.
        Shard("lanes", ("tests/*.py", "src"), rest=True),
    ),
    Path("apps/api"): (
        Shard("unit", (), project="unit", rest=True, stack=False),
        Shard(
            "serial",
            (),
            project="serial",
            rest=True,
            # The project runs one file at a time.
            most_workers=1,
            resources=frozenset({API_SERVICES, API_WARNINGS, API_ROUTES, API_ACCESS}),
        ),
        Shard(
            "services",
            ("src/services/",),
            project="parallel",
            resources=frozenset({API_SERVICES}),
        ),
        # The two halves of the warning decision sweep, carved out of
        # src/services/. Each decides 5,500 pairs without a compile; with
        # MB_RECORD_WARNING_DECISIONS=1 each compiles them all again, for
        # re-recording after a new anfra pin.
        Shard(
            "warnings",
            tuple(
                f"src/services/query-warning-decisions-{half}.test.ts"
                for half in (1, 2)
            ),
            project="parallel",
            resources=frozenset({API_WARNINGS}),
            most_workers=2,
        ),
        # The HTTP surfaces: REST, MCP, the SPA and the anfra proxy.
        Shard(
            "routes",
            ("src/rest/", "src/mcp/", "src/http/", "src/spa/", "src/semantic/"),
            project="parallel",
            # docs_security_test.ts builds apps/docs/dist, as site_pages does.
            resources=frozenset({API_ROUTES, DOCS_DIST}),
        ),
        # Sign-in, access, the database and ops; the rest.
        Shard(
            "access",
            (
                "src/access/",
                "src/admin/",
                "src/ask/",
                "src/audit/",
                "src/auth/",
                "src/brand/",
                "src/db/",
                "src/embedding/",
                "src/ops/",
                "src/secrets/",
                "src/sync/",
                "src/*.ts",
                "test/",
                "scripts/",
            ),
            project="parallel",
            rest=True,
            resources=frozenset({API_ACCESS}),
        ),
    ),
    Path("apps/web"): (
        Shard("unit", (), project="unit", rest=True, stack=False),
        Shard(
            "stack_admin",
            ("src/admin/", "src/goals/", "src/home/", "src/search/", "src/settings/"),
            project="stack",
            resources=frozenset({WEB_DIST}),
            most_workers=1,
        ),
        Shard(
            "stack_catalog",
            ("src/catalog/", "src/pages/", "src/reports/"),
            project="stack",
            resources=frozenset({WEB_DIST}),
            most_workers=1,
        ),
        # The shell and the seed's own scripts; the rest.
        Shard(
            "stack_shell",
            ("src/shell/", "src/usage/", "src/*", "scripts/"),
            project="stack",
            rest=True,
            resources=frozenset({WEB_DIST}),
            most_workers=1,
        ),
    ),
}

# eslint lints with type information: one run over every script of the
# repository, as `mb check --all` asks, holds each package's TypeScript program
# at once. It peaked at 6.3 GB resident on a developer Mac, past Node's 4 GB
# default heap, which ended it; apps/api alone peaked at 4.0 GB, so a run per
# package would not fit either.
ESLINT_HEAP_MB = 8192

for name, area, command, applies_to in CHECKS:
    argv = words(command)
    if name == "vitest":
        argv += ("--reporter=default", f"--reporter={TEST_REPORTER}")
    register(
        Check(
            name,
            area,
            argv,
            applies_to,
            existing_files_only="{files}" in command,
            # dbt deps replaces packages that the other harness checks are parsing.
            resources=frozenset({"dbt-packages"})
            if name == "sqlfluff_lint"
            else frozenset(),
            # Every check that runs dbt waits for the groups check, so dbt's own
            # error on an undefined group never comes first.
            after=frozenset({"domains_groups"})
            if name == "sqlfluff_lint"
            # tsc and eslint read Astro's generated types (astro_types.py).
            else ASTRO_SYNCS
            if name in {"tsc", "eslint"}
            else frozenset(),
            package_resources=TEST_RESOURCES if name in {"pytest", "vitest"} else {},
            package_services=TEST_SERVICES if name in {"pytest", "vitest"} else {},
            package_ignores={Path("apps/cli"): (AGENT_EVALS,)}
            if name == "pytest"
            else {},
            package_stacks=TEST_STACKS if name in {"pytest", "vitest"} else {},
            stacks=STACK_TEST_STACKS if name == "stack_tests" else (),
            package_worker_containers=TEST_WORKER_CONTAINERS
            if name == "pytest"
            else VITEST_WORKER_CONTAINERS
            if name == "vitest"
            else {},
            package_run_containers=VITEST_RUN_CONTAINERS if name == "vitest" else {},
            package_shards=SUITE_SHARDS if name in {"pytest", "vitest"} else {},
            shard_root=STACK_TESTS if name == "stack_tests" else None,
            shards=STACK_TEST_SHARDS if name == "stack_tests" else (),
            environment={"NODE_OPTIONS": f"--max-old-space-size={ESLINT_HEAP_MB}"}
            if name == "eslint"
            else {},
        )
    )

register(
    Check(
        AGENT_EVALS_CHECK,
        "python",
        words(f"uv run --frozen pytest -q {AGENT_EVALS.as_posix()}"),
        is_agent_evals_input,
        services=frozenset({API_TEST_STACK}),
        stacks=(API_TEST_COMPOSE,),
        shard_root=AGENT_EVALS,
        shards=AGENT_EVAL_SHARDS,
    )
)

for name, command, applies_to in SCANNERS:
    arguments = words(command)
    if name == "trivy_config":
        arguments += (str(TRIVY_CANARY),)
    if name == "gitleaks_history":
        arguments += (
            "--log-opts",
            "--full-history --all --diff-filter=tuxdb "
            "--text --no-ext-diff --no-textconv",
        )
    register(
        Check(
            name,
            "scanners",
            arguments,
            applies_to,
            needs_all=True,
            required=True,
            existing_files_only="{files}" in command,
            postprocess=trivy_report if name == "trivy_config" else None,
        )
    )

register(
    Check(
        "osv_python_packages",
        "scanners",
        words("osv-scanner scan source --lockfile=requirements.txt:{files}"),
        lambda path: path.as_posix().endswith("pipelines/requirements.lock"),
        needs_all=True,
        group="osv_scanner",
        existing_files_only=True,
        required=True,
    )
)

# Written as argv rather than one string: the path to mb's copy of the rules may
# hold a space.
register(
    Check(
        "semgrep",
        "scanners",
        (*SEMGREP, *PINNED_SEMGREP_RULES),
        has_own_semgrep_rules,
        needs_all=True,
        required=True,
        postprocess=process_report,
        weight=SEMGREP_JOBS,
    )
)
register(
    Check(
        "semgrep_core_rules",
        "scanners",
        (*SEMGREP, *PINNED_SEMGREP_RULES),
        lacks_own_semgrep_rules,
        needs_all=True,
        required=True,
        postprocess=process_report,
        weight=SEMGREP_JOBS,
        # The group name also refuses attempts to disable either variant.
        group="semgrep",
    )
)
