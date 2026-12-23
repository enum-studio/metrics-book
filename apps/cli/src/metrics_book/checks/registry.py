"""The checks `mb check` can run, and which of them a set of changed files calls for.

A project's stack.yml shapes the answer in two ways:
`checks: { off: [...] }` leaves optional checks out, and the warehouse sets
the SQL dialect.
"""

import importlib
import os
import pkgutil
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from functools import cache
from itertools import pairwise
from pathlib import Path

import yaml

import metrics_book.checks as checks_package
from metrics_book.checks.containers import (
    Stack,
    WorkerContainer,
    stacks_cpus,
    worker_cpus,
)
from metrics_book.checks.files import package_of
from metrics_book.checks.planning import planning
from metrics_book.checks.shards import Shard, base_name, present, shard_argv, shard_name
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import STACK_FILE, ProjectError, StackConfig, parse_stack

FILES = "{files}"
PYTHON_PACKAGE = "{python_package}"
NODE_PACKAGE = "{node_package}"
PACKAGE_MARKERS = {PYTHON_PACKAGE: "pyproject.toml", NODE_PACKAGE: "package.json"}
SQL_DIALECT = "{sql_dialect}"
# The core has no warehouse of its own: its templates run on duckdb and postgres,
# and mb check --e2e builds them on both. They lint as duckdb.
CORE_SQL_DIALECT = "duckdb"
CHECK_DEADLINE_SECONDS = 1800


@dataclass(frozen=True)
class Outcome:
    exit_code: int
    output: str
    stderr: str = ""
    partial_dataflow: dict[str, object] | None = None
    partial_parsing: int | None = None
    started: bool = True
    deadline_exceeded: bool = False
    cpu_ms: int | None = None


@dataclass(frozen=True)
class Check:
    """One command `mb check` runs.

    `argv` may hold placeholders for the changed files the check applies to:
    `{files}` expands once per file, including inside an option value.
    `{python_package}` or
    `{node_package}` inside a token makes the check run once for each package
    that holds one of them. A check with no placeholder runs once.
    `{sql_dialect}` becomes the dialect of the project's warehouse.

    A check that is a variant of another, like the same scan with the rules mb
    ships, names that one as its `group`: a project that turns the group off
    turns off the variants with it. File-only tools set `existing_files_only`;
    project checks still receive deleted paths to validate missing outputs.
    Required checks enforce security boundaries and cannot be turned off.
    `needs_docker` excludes checks that require an engine from the light local set.
    `weight` is how many of the run's slots the check occupies, such as the
    worker processes a scanner starts.
    `resources` are held alone while the check runs; `package_services` name
    the shared services a package's tests borrow, which `mb check` stops at
    the end of a run that started them; `services` names them for a check that
    is not per package. `package_ignores` are the paths a package's whole run
    leaves out because another check runs them. `stacks`, or `package_stacks`
    per package, are the compose stacks the check's tests keep up; their CPU
    limits become the invocation's `container_cpus`. `package_worker_containers`
    are the containers each of a package's test workers starts for itself; their
    limits count once per worker the scheduler grants. `package_shards` split a
    package's whole run into one check per area (checks/shards.py).
    """

    name: str
    area: str
    argv: tuple[str, ...]
    applies_to: Callable[[Path], bool]
    needs_all: bool = False
    group: str | None = None
    existing_files_only: bool = False
    required: bool = False
    postprocess: Callable[[str, str, int, Path], Outcome] | None = None
    resources: frozenset[str] = frozenset()
    package_resources: Mapping[Path, frozenset[str]] = field(default_factory=dict)
    package_services: Mapping[Path, frozenset[str]] = field(default_factory=dict)
    package_ignores: Mapping[Path, tuple[Path, ...]] = field(default_factory=dict)
    services: frozenset[str] = frozenset()
    needs_docker: bool = False
    weight: int = 1
    after: frozenset[str] = frozenset()
    """Checks this one waits for when planned; one not planned is not waited for."""
    stacks: tuple[Stack, ...] = ()
    package_stacks: Mapping[Path, tuple[Stack, ...]] = field(default_factory=dict)
    package_worker_containers: Mapping[Path, tuple[WorkerContainer, ...]] = field(
        default_factory=dict
    )
    package_run_containers: Mapping[Path, tuple[WorkerContainer, ...]] = field(
        default_factory=dict
    )
    """Containers one run of the suite starts, however many workers it has."""
    package_shards: Mapping[Path, tuple[Shard, ...]] = field(default_factory=dict)
    shard_root: Path | None = None
    shards: tuple[Shard, ...] = ()
    """For a check that is not per package: its whole run as one check per part,
    each part's paths relative to `shard_root`, the folder its argv names last."""
    environment: Mapping[str, str] = field(default_factory=dict)
    """Variables each run of the check gets over mb's own environment."""
    full_argv: tuple[str, ...] | None = None
    """The command of a full run, where it refuses what a light one only names."""

    @property
    def switches(self) -> frozenset[str]:
        """The names under which `checks.off` turns this check off."""
        return frozenset(name for name in (self.name, self.group) if name)


@dataclass(frozen=True)
class Invocation:
    name: str
    area: str
    argv: tuple[str, ...]
    postprocess: Callable[[str, str, int, Path], Outcome] | None = None
    resources: frozenset[str] = frozenset()
    weight: int = 1
    deadline_seconds: float = CHECK_DEADLINE_SECONDS
    services: frozenset[str] = frozenset()
    environment: Mapping[str, str] = field(default_factory=dict)
    tests: tuple[Path, ...] = ()
    needs_docker: bool = False
    junit_xml: str | None = None
    after: frozenset[str] = frozenset()
    soft_after: frozenset[str] = frozenset()
    """Like `after`, but only for the checks that are planned."""
    container_cpus: float = 0.0
    """The CPU limits of the containers the check keeps running at once, read
    from the compose files it starts; check_cost counts a share of them for a check
    without a measured cost. A suite counts its shared stacks once and
    worker_container_cpus once per worker: one per unit of weight."""
    worker_container_cpus: float = 0.0
    """The CPU limits of the containers each test worker starts for itself."""
    most_workers: int | None = None
    """The most workers the suite can use here, such as 1 for a project that
    runs one file at a time; None leaves the suite's count."""


def with_soft_dependencies(planned: Sequence[Invocation]) -> list[Invocation]:
    """The invocations with each soft dependency that is planned made a real one."""
    names = {each.name for each in planned}
    return [
        replace(
            each, after=each.after | (each.soft_after & names), soft_after=frozenset()
        )
        if each.soft_after
        else each
        for each in planned
    ]


# agent_evals runs as its own check: its graders run in Docker and took most of
# the time of the apps/cli check, which then ran out of its deadline.
AGENT_EVALS_CHECK = "pytest_agent_evals"
# Full runs leave these out unless a release asks for every reduced family
# (Martin, 23 November 2026); light and area runs select them as any check.
RELEASE_ONLY_CHECKS = frozenset({AGENT_EVALS_CHECK})


def release_only_left_out() -> frozenset[str]:
    """The registered release-only checks a full run leaves out: all of them,
    unless MB_TEST_ROTATION=all, which a release sets."""
    if os.environ.get("MB_TEST_ROTATION") == "all":
        return frozenset()
    return RELEASE_ONLY_CHECKS & {check.name for check in _checks}


TEST_IMAGE_CHECK = Invocation(
    "test_images",
    "stack",
    (
        "uv",
        "run",
        "--frozen",
        "python",
        "-m",
        "metrics_book.checks.test_images",
        "--all",
    ),
)

TEST_IMAGE_READERS = frozenset(
    {
        "pytest apps/cli",
        "pytest_agent_evals",
        "pytest stack/runner",
        "monitoring_tests",
        "stack_tests",
        "vitest apps/api",
    }
)


def reads_test_images(invocation: Invocation) -> bool:
    """Whether the suite starts containers from the test images; a shard that
    starts none, such as a Vitest unit project, does not wait for them."""
    shard_without_containers = ": " in invocation.name and not invocation.container_cpus
    return (
        base_name(invocation.name) in TEST_IMAGE_READERS
        and not shard_without_containers
    )


def test_image_plan(suites: Sequence[Invocation]) -> list[Invocation]:
    """The image stage first and its readers after it, without hashing a context."""
    return [
        TEST_IMAGE_CHECK,
        *(
            replace(suite, after=suite.after | {TEST_IMAGE_CHECK.name})
            if reads_test_images(suite)
            else suite
            for suite in suites
        ),
    ]


def with_test_image_tags(root: Path, planned: Sequence[Invocation]) -> list[Invocation]:
    from metrics_book.checks.test_images import DOCKERFILES, image_tag

    tags = {
        f"MB_TEST_{kind.upper()}_IMAGE": image_tag(root, kind) for kind in DOCKERFILES
    }
    return [
        replace(each, environment={**each.environment, **tags})
        if each.name == TEST_IMAGE_CHECK.name or reads_test_images(each)
        else each
        for each in planned
    ]


def test_image_stage(
    root: Path, suites: Sequence[Invocation]
) -> tuple[Invocation, list[Invocation]]:
    stage, *readers = with_test_image_tags(root, test_image_plan(suites))
    return stage, readers


# Suite owners tune these counts without changing the scheduler's slot accounting.
SUITE_WORKERS = {
    "runner": 8,
    "cli": 8,
    "cli_agent_evals": 8,
    "monitoring": 4,
    "api": 8,
    "web": 8,
    "e2e": 8,
    "stack": 4,
}
SUITE_NAMES = {
    "pytest stack/runner": "runner",
    "stack_tests": "stack",
    "pytest apps/cli": "cli",
    "pytest_agent_evals": "cli_agent_evals",
    "monitoring_tests": "monitoring",
    "vitest apps/api": "api",
    "vitest apps/web": "web",
}
# The Vitest suites take --maxWorkers; the pytest suites take xdist's -n.
VITEST_SUITES = frozenset({"api", "web"})


def check_deadline() -> float:
    value = os.environ.get("MB_CHECK_DEADLINE_SECONDS", str(CHECK_DEADLINE_SECONDS))
    try:
        seconds = float(value)
    except ValueError:
        seconds = 0
    if not 0 < seconds <= CHECK_DEADLINE_SECONDS:
        raise refuse(
            codes.USAGE,
            f"Each check needs a deadline of 0 < seconds <= {CHECK_DEADLINE_SECONDS}",
            field="MB_CHECK_DEADLINE_SECONDS",
            value=value,
            suggestion=f"Set MB_CHECK_DEADLINE_SECONDS={CHECK_DEADLINE_SECONDS}",
            exit_code=2,
        )
    return seconds


def suite_invocation(invocation: Invocation, budget: int = 16) -> Invocation:
    """The invocation with its suite's worker count, and container_cpus for it."""
    suite = SUITE_NAMES.get(base_name(invocation.name))
    if invocation.name.startswith("e2e ") and "--dist" in invocation.argv:
        suite = "e2e"
    if suite is None:
        return invocation
    field_name = f"MB_TEST_WORKERS_{suite.upper()}"
    per_worker = invocation.worker_container_cpus
    stack_cpus = invocation.container_cpus - per_worker * invocation.weight
    default = min(SUITE_WORKERS[suite], max(1, budget // 2))
    if invocation.most_workers is not None:
        default = min(default, invocation.most_workers)
    value = os.environ.get(field_name, str(default))
    try:
        workers = int(value)
    except ValueError:
        workers = 0
    if workers < 1:
        raise refuse(
            codes.USAGE,
            "Suite workers must be a positive integer",
            field=field_name,
            value=value,
            suggestion=f"Set {field_name}={SUITE_WORKERS[suite]}",
            exit_code=2,
        )
    invocation = replace(invocation, container_cpus=stack_cpus + per_worker * workers)
    # Keep the suite path last for existing command consumers and diagnostics.
    argv = invocation.argv
    vitest = suite in VITEST_SUITES
    flag = "--maxWorkers" if vitest else "-n"
    if flag in argv:
        position = argv.index(flag) + 1
        return replace(
            invocation,
            argv=(*argv[:position], str(workers), *argv[position + 1 :]),
            weight=workers,
        )
    position = argv.index("run") + 1 if vitest else argv.index("pytest") + 2
    options = (
        ("--maxWorkers", str(workers))
        if vitest
        else ("-n", str(workers), "--dist", "loadgroup")
    )
    return replace(
        invocation, argv=(*argv[:position], *options, *argv[position:]), weight=workers
    )


_checks: list[Check] = []
_selection_clears: list[Callable[[], None]] = []


def per_selection[T](function: Callable[[Path], T]) -> Callable[[Path], T]:
    """function, remembered from one checks_for call until the next.

    applies_to runs once per path, so a check that needs a whole-tree answer
    computes it once here; invocations then reads the same answers. Each
    checks_for call starts empty and sees files added since the last one.
    """
    remembered = cache(function)
    _selection_clears.append(remembered.cache_clear)
    return remembered


def register(check: Check) -> None:
    if any(known.name == check.name for known in _checks):
        raise ValueError(f"a check named {check.name!r} is already registered")
    uses_files = any(FILES in token for token in check.argv)
    uses_packages = [marker for marker in PACKAGE_MARKERS if _mentions(check, marker)]
    if (uses_files and uses_packages) or len(uses_packages) > 1:
        raise ValueError(
            f"check {check.name!r} mixes {FILES}, {PYTHON_PACKAGE} "
            f"and {NODE_PACKAGE}; use one"
        )
    _checks.append(check)


def load_checks() -> None:
    """Imports every module under metrics_book.checks; each registers its own checks."""
    for module in pkgutil.iter_modules(checks_package.__path__):
        importlib.import_module(f"{checks_package.__name__}.{module.name}")


def checks_for(
    paths: Sequence[Path], *, all: bool, include_disabled: bool = False
) -> list[Check]:
    """The checks that apply to at least one of paths, relative to the repository root.

    The scanners are `needs_all` checks, so they come only with `all`. `all`
    adds them; it does not make a check run for files it has nothing to say about.
    include_disabled includes checks.off entries for reporting, after validation.
    A check the project's stack.yml turns off is left out, whichever module
    registered it. Raises ProjectError for a stack.yml that does not read or
    that turns off a name no check has.
    """
    load_checks()
    for clear in _selection_clears:
        clear()
    off = _turned_off()
    with planning():
        return [
            replace(check, argv=check.full_argv)
            if all and check.full_argv is not None
            else check
            for check in _checks
            if (include_disabled or off.isdisjoint(check.switches))
            and (all or not check.needs_all)
            and not (all and check.name in release_only_left_out())
            and (
                (check.required and check.applies_to(Path.cwd()))
                or any(check.applies_to(path) for path in paths)
            )
        ]


def with_option(argv: tuple[str, ...], *options: str) -> tuple[str, ...]:
    """argv with options placed before a `--` that ends the options, if there is one."""
    end = argv.index("--") if "--" in argv else len(argv)
    return (*argv[:end], *options, *argv[end:])


def invocations(
    check: Check, paths: Sequence[Path], *, only_tests: bool = False
) -> list[Invocation]:
    """The commands to run for check, once its placeholders are filled from paths.

    With only_tests, paths are test files and folders the caller chose, and a
    package check runs just those of each package, not the whole package. A
    Python test outside a nested package runs from the repository root when
    the root holds a pyproject.toml.
    """
    with planning():
        return _invocations(check, paths, only_tests=only_tests)


def _invocations(
    check: Check, paths: Sequence[Path], *, only_tests: bool
) -> list[Invocation]:
    files = [
        path
        for path in paths
        if only_tests
        or (
            check.applies_to(path) and (not check.existing_files_only or path.is_file())
        )
    ]
    if not files and check.required and check.applies_to(Path.cwd()):
        files = [Path.cwd()]
    argv = _with_sql_dialect(check.argv)
    if FILES in argv:
        # Only a bare {files} token gets `--`. osv_python_packages embeds paths in
        # --lockfile values; ending options before those would turn the scanner's
        # options into file operands.
        position = argv.index(FILES)
        if position == 0 or argv[position - 1] != "--":
            argv = (*argv[:position], "--", *argv[position:])
    if any(FILES in token for token in argv):
        if not files:
            return []
        filled = tuple(
            part
            for token in argv
            for part in (
                [token.replace(FILES, path.as_posix()) for path in files]
                if FILES in token
                else [token]
            )
        )
        return [
            Invocation(
                check.name,
                check.area,
                filled,
                check.postprocess,
                check.resources,
                weight=check.weight,
                environment=check.environment,
                needs_docker=check.needs_docker,
                soft_after=check.after,
                container_cpus=stacks_cpus(check.stacks),
            )
        ]
    for placeholder, marker in PACKAGE_MARKERS.items():
        if _mentions(check, placeholder):
            packages = dict.fromkeys(
                package_of(path, marker, root_counts=only_tests) for path in files
            )
            if placeholder == NODE_PACKAGE:
                members = workspace_members()
                packages = {package: None for package in packages if package in members}
            return [
                each
                for package in packages
                if package is not None
                for each in _package_invocations(
                    check,
                    argv,
                    placeholder,
                    marker,
                    package,
                    files,
                    only_tests=only_tests,
                )
            ]
    whole = Invocation(
        check.name,
        check.area,
        argv,
        check.postprocess,
        check.resources,
        weight=check.weight,
        services=check.services,
        environment=check.environment,
        needs_docker=check.needs_docker,
        soft_after=check.after,
        container_cpus=stacks_cpus(check.stacks),
    )
    root = check.shard_root
    parts = () if only_tests or root is None else present(root, check.shards)
    if root is None or not parts:
        return [suite_invocation(whole)]
    return [
        suite_invocation(
            replace(
                whole,
                name=f"{check.name}: {part.name}",
                argv=shard_argv(argv, root, part, parts),
            )
        )
        for part in parts
    ]


def _package_invocations(
    check: Check,
    argv: tuple[str, ...],
    placeholder: str,
    marker: str,
    package: Path,
    files: list[Path],
    *,
    only_tests: bool,
) -> list[Invocation]:
    """The package's run; a whole run of a sharded package is one per shard."""
    tests = (
        [
            path
            for path in files
            if package_of(path, marker, root_counts=True) == package
        ]
        if only_tests
        else None
    )
    whole = Invocation(
        f"{check.name} {package.as_posix()}",
        check.area,
        _filled(
            argv, placeholder, package, tests, check.package_ignores.get(package, ())
        ),
        check.postprocess,
        check.resources | check.package_resources.get(package, frozenset()),
        needs_docker=check.needs_docker,
        soft_after=check.after,
        services=check.package_services.get(package, frozenset()),
        environment=check.environment,
        # One process holds one worker's containers until
        # suite_invocation grants it workers.
        container_cpus=stacks_cpus(check.package_stacks.get(package, ()))
        + worker_cpus(check.package_worker_containers.get(package, ()))
        + worker_cpus(check.package_run_containers.get(package, ())),
        worker_container_cpus=worker_cpus(
            check.package_worker_containers.get(package, ())
        ),
        tests=tuple(tests or ()),
    )
    shards = (
        () if only_tests else present(package, check.package_shards.get(package, ()))
    )
    if not shards:
        return [suite_invocation(whole)]
    # A shard without the stack, such as a Vitest unit project, borrows nothing.
    alone = replace(
        whole, services=frozenset(), container_cpus=0.0, worker_container_cpus=0.0
    )
    return [
        suite_invocation(
            replace(
                whole if shard.stack else alone,
                name=shard_name(check.name, package, shard),
                argv=shard_argv(whole.argv, package, shard, shards),
                resources=check.resources | shard.resources,
                most_workers=shard.most_workers,
            )
        )
        for shard in shards
    ]


def _filled(
    argv: tuple[str, ...],
    placeholder: str,
    package: Path,
    tests: list[Path] | None,
    ignored: tuple[Path, ...] = (),
) -> tuple[str, ...]:
    """argv for one package; with tests, those tests in place of the whole package.

    A test runner given the package as its own argument gets the tests there,
    from the root; one run inside the package (`--dir {package}`) gets them
    last, from the package. Without tests, each ignored path is left out of the
    run before the package argument.
    """
    filled = tuple(token.replace(placeholder, package.as_posix()) for token in argv)
    if tests is None:
        if not ignored:
            return filled
        position = filled.index(package.as_posix())
        return (
            *filled[:position],
            *(f"--ignore={path.as_posix()}" for path in ignored),
            *filled[position:],
        )
    inside = ("--dir", placeholder) in pairwise(argv)
    if placeholder in argv and not inside:
        return tuple(
            part
            for token in argv
            for part in (
                [test.as_posix() for test in tests] if token == placeholder else [token]
            )
        )
    return (*filled, *(test.relative_to(package).as_posix() for test in tests))


def workspace_members() -> set[Path]:
    """The node packages of the pnpm workspace; none without one."""
    workspace = Path("pnpm-workspace.yaml")
    members: set[Path] = set()
    if workspace.is_file():
        for pattern in yaml.safe_load(workspace.read_text())["packages"]:
            members.update(Path().glob(pattern))
    return members


def project_stack() -> StackConfig | None:
    """The project's stack.yml, read from the current directory, or None without one.

    The commands set the current directory to the root of the repository first.
    The core has no stack.yml. One that does not read raises ProjectError, naming
    the problem.
    """
    stack = Path(STACK_FILE)
    return (
        parse_stack(
            stack.read_text(),
            allow_missing_search=Path("access/anonymous.yml").exists(),
        )
        if stack.is_file()
        else None
    )


def _turned_off() -> frozenset[str]:
    stack = project_stack()
    if stack is None:
        return frozenset()
    known = frozenset().union(
        *(check.switches for check in _checks if not check.required)
    )
    for name in stack.checks_off:
        if any(check.required and name in check.switches for check in _checks):
            raise refuse(
                codes.CHECK_REQUIRED,
                "Security boundary checks must run for every applicable project",
                field="stack.yml:checks.off",
                value=name,
                suggestion=f"Remove {name} from checks.off in stack.yml",
            )
        if name not in known:
            raise ProjectError(
                f"{STACK_FILE}: checks.off names {name}, which is no check; "
                f"a project can turn off {', '.join(sorted(known))}"
            )
    return frozenset(stack.checks_off)


def _with_sql_dialect(argv: tuple[str, ...]) -> tuple[str, ...]:
    # Only a command that names the dialect reads the stack.yml for it.
    if not any(SQL_DIALECT in token for token in argv):
        return argv
    stack = project_stack()
    dialect = stack.warehouse.type if stack else CORE_SQL_DIALECT
    return tuple(token.replace(SQL_DIALECT, dialect) for token in argv)


def _mentions(check: Check, placeholder: str) -> bool:
    return any(placeholder in token for token in check.argv)
