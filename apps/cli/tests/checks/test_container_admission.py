"""The scheduler admits checks within one CPU budget, containers included."""

import json
import re
from collections.abc import Sequence
from functools import partial
from pathlib import Path
from threading import Event, Lock

import pytest
import yaml
from testkit import anfra
from testkit import runner as testkit_runner
from typer.testing import CliRunner

from metrics_book.checks import registry
from metrics_book.checks.containers import (
    Stack,
    WorkerContainer,
    compose_cpus,
    cpus_value,
    stacks_cpus,
    worker_cpus,
)
from metrics_book.checks.durations import load_cpu_ledger
from metrics_book.checks.e2e_proofs import e2e_checks
from metrics_book.checks.registry import Invocation, Outcome
from metrics_book.checks.runner import _admit, check_cost, completed_checks
from metrics_book.checks.shards import base_name
from metrics_book.cli import app

ROOT = Path(__file__).resolve().parents[4]


def _compose(tmp_path: Path, services: dict[str, object]) -> Path:
    path = tmp_path / "compose.yml"
    path.write_text(json.dumps({"services": services}))
    return path


def _limited(cpus: str, **extra: object) -> dict[str, object]:
    return {"deploy": {"resources": {"limits": {"cpus": cpus}}}, **extra}


def test_compose_cpus_counts_what_stays_up(tmp_path: Path) -> None:
    path = _compose(
        tmp_path,
        {
            "api": _limited(
                "1.0", depends_on={"init": {"condition": "service_healthy"}}
            ),
            "anfra": _limited(
                "2.0",
                depends_on={"init": {"condition": "service_completed_successfully"}},
            ),
            "init": _limited("1.0"),
            "workers": {
                "deploy": {"replicas": 3, "resources": {"limits": {"cpus": "0.5"}}}
            },
            "short_form": {"cpus": 0.25},
            "exporter": _limited("0.5", profiles=["restarts_only"]),
        },
    )
    assert compose_cpus(path) == 1.0 + 2.0 + 1.5 + 0.25
    assert compose_cpus(path, ("restarts_only",)) == 1.0 + 2.0 + 1.5 + 0.25 + 0.5
    assert compose_cpus(path, ("other",)) == compose_cpus(path)


def test_compose_cpus_can_count_only_what_a_profile_adds(tmp_path: Path) -> None:
    path = _compose(
        tmp_path,
        {
            "api": _limited("1.0"),
            "exporter": _limited("0.5", profiles=["restarts_only"]),
            "probe": _limited("0.25", profiles=["restarts_only"]),
            "debug": _limited("4", profiles=["debug"]),
        },
    )
    assert compose_cpus(path, ("restarts_only",), profiled_only=True) == 0.75


def test_stacks_count_once_each_and_a_missing_file_starts_nothing(
    tmp_path: Path,
) -> None:
    # A service being written without its limit yet does not stop planning.
    _compose(tmp_path, {"api": _limited("1.5"), "new": {}})
    stacks = (Stack("compose.yml"), Stack("compose.yml"), Stack("absent.yml"))
    assert stacks_cpus(stacks, tmp_path) == 3.0
    assert stacks_cpus((), tmp_path) == 0.0


def test_compose_cpus_refuses_a_running_service_without_a_limit(
    tmp_path: Path,
) -> None:
    path = _compose(tmp_path, {"api": _limited("1.0"), "unlimited": {}})
    with pytest.raises(ValueError, match="unlimited declares no CPU limit"):
        compose_cpus(path)


def test_a_sized_limit_is_planned_at_its_floor() -> None:
    """mb dev up sizes jobs and anfra from the host; the plan keeps the file's."""
    assert cpus_value("${MB_JOBS_CPUS:-${MB_HOST_JOBS_CPUS:-2}}") == 2.0
    assert cpus_value("0.5") == 0.5
    with pytest.raises(ValueError):
        cpus_value("${MB_JOBS_CPUS}")


def test_the_project_stack_leaves_out_serve_init_and_adds_monitoring() -> None:
    compose = ROOT / "examples/ecommerce/compose.yml"
    plain = compose_cpus(compose)
    monitored = compose_cpus(compose, ("restarts_only",))
    # serve_init exits before the stack serves; the six monitors add theirs.
    assert plain == 7.5
    assert monitored == 9.5


class _Recorder:
    """Runs fake checks, recording what overlapped and the most CPUs held."""

    def __init__(self, costs: dict[str, int], wait_for: dict[str, str]):
        self.costs = costs
        self.wait_for = wait_for
        self.started = {name: Event() for name in costs}
        self.order: list[str] = []
        """Start order as the scheduler admits checks, not as threads run."""
        self.running: set[str] = set()
        self.together: list[frozenset[str]] = []
        self.peak = 0
        self.lock = Lock()

    def __call__(self, argv: Sequence[str], cwd: Path) -> Outcome:
        name = argv[0]
        with self.lock:
            self.running.add(name)
            self.together.append(frozenset(self.running))
            self.peak = max(self.peak, sum(self.costs[each] for each in self.running))
        self.started[name].set()
        if name in self.wait_for:
            assert self.started[self.wait_for[name]].wait(10)
        with self.lock:
            self.running.discard(name)
        return Outcome(0, "")


def _run(
    tmp_path: Path,
    plan: list[Invocation],
    cpus: dict[str, float] | None,
    wait_for: dict[str, str] | None = None,
    jobs: int = 12,
) -> _Recorder:
    recorder = _Recorder(
        {each.name: check_cost(each, jobs, cpus) for each in plan}, wait_for or {}
    )

    def admitted(invocation: Invocation, started_ms: int, order: int) -> None:
        recorder.order.append(invocation.name)

    results = list(
        completed_checks(
            plan,
            recorder,
            tmp_path,
            jobs=jobs,
            on_start=admitted,
            expected_cpus=cpus,
        )
    )
    assert sorted(result.name for _, result in results) == sorted(
        each.name for each in plan
    )
    assert all(result.passed for _, result in results)
    return recorder


def _check(name: str, limits: float = 0.0, workers: int = 1) -> Invocation:
    return Invocation(name, "test", (name,), weight=workers, container_cpus=limits)


@pytest.mark.parametrize(
    ("workers", "limits", "measured", "cost"),
    [
        # Measured alone: workers, containers and image builds, rounded up. The
        # limits and the worker count say nothing more.
        (1, 9.5, 4.2, 5),
        (8, 29.75, 2.6 / 8, 3),
        (1, 0.0, 0.2, 1),
        # Not measured: several workers, or a fifth of one worker's limits.
        (1, 9.5, None, 2),
        (6, 29.75, None, 6),
        (1, 0.0, None, 1),
        # Never more than the machine, so the check still runs, alone.
        (1, 60.0, None, 12),
        (1, 0.0, 30.0, 12),
    ],
)
def test_one_cost_covers_workers_containers_and_builds(
    workers: int, limits: float, measured: float | None, cost: int
) -> None:
    check = _check("check", limits, workers)
    cpus = {} if measured is None else {"check": measured}
    assert check_cost(check, 12, cpus) == cost
    # Only --all reads measurements; every other run counts as if it had none.
    assert check_cost(check, 12, None) == check_cost(check, 12, {})


def test_e2e_groups_without_all_do_not_start_a_stack_per_slot(tmp_path: Path) -> None:
    """`mb check --e2e` reads no measurements and starts only stacks."""
    plan = [_check(f"e2e {number}", 9.5) for number in range(8)]
    recorder = _run(tmp_path, plan, None)
    assert max(len(running) for running in recorder.together) <= 6


def test_a_light_run_starts_two_suites_beside_each_other(tmp_path: Path) -> None:
    plan = [
        _check("light pytest stack/runner", 23.75, workers=6),
        _check("light pytest apps/cli", 11.75, workers=6),
    ]
    names = [each.name for each in plan]
    recorder = _run(
        tmp_path, plan, None, wait_for=dict(zip(names, reversed(names), strict=True))
    )
    assert recorder.order == names
    assert recorder.peak == 12


def test_a_stack_and_a_suite_share_the_machine_s_cpus(tmp_path: Path) -> None:
    # The 14 December run held one slot for the stack and let the suite start.
    plan = [_check("suite", 13.75, workers=8), _check("stack", 9.5), _check("light")]
    cpus = {"suite": 7.5 / 8, "stack": 4.6, "light": 1.0}
    recorder = _run(tmp_path, plan, cpus, wait_for={"suite": "light"})
    assert recorder.peak <= 12
    assert not any({"suite", "stack"} <= running for running in recorder.together)
    assert recorder.order == ["suite", "light", "stack"]


def test_stacks_that_fit_the_machine_run_together(tmp_path: Path) -> None:
    plan = [_check("stack_a", 9.5), _check("stack_b", 7.5)]
    recorder = _run(
        tmp_path,
        plan,
        {"stack_a": 5.5, "stack_b": 5.5},
        wait_for={"stack_a": "stack_b", "stack_b": "stack_a"},
    )
    assert recorder.peak == 12


def test_a_check_heavier_than_the_machine_runs_alone(tmp_path: Path) -> None:
    plan = [_check("heavy", 60), _check("stack", 5), _check("light")]
    recorder = _run(tmp_path, plan, {})
    assert recorder.peak == 12
    assert not any(
        "heavy" in running and len(running) > 1 for running in recorder.together
    )


def test_every_e2e_check_carries_its_stack_cpus() -> None:
    checks, _ = e2e_checks(ROOT, {}, 12)
    cpus = {each.name: each.container_cpus for each in checks}
    monitored = compose_cpus(ROOT / "stack/compose.yml", ("restarts_only",))
    assert (cpus["e2e main_duckdb"], cpus["e2e reverse_etl_legacy_duckdb"]) == (
        9.5,
        7.5,
    )
    assert cpus["e2e main_duckdb"] == monitored
    assert cpus["e2e test_upgrade_from_wheel"] == compose_cpus(
        ROOT / "apps/api/test/compose.yml"
    )
    assert cpus["e2e no_stack"] == cpus["e2e test_own_source"] == 0.0
    assert all(value >= 0 for value in cpus.values())


def test_an_e2e_group_without_a_stack_entry_is_refused(tmp_path: Path) -> None:
    folder = tmp_path / "stack/e2e"
    folder.mkdir(parents=True)
    (folder / "e2e_selection.py").write_text(
        "OWN_CASE_MODULES = ()\n"
        "OWN_CASE_COUNTS = {}\n"
        "GROUP_SECONDS = {'new_group': 10}\n"
        "GROUP_STACKS = {}\n"
    )
    with pytest.raises(ValueError, match="new_group"):
        e2e_checks(tmp_path, {}, 12)


API_TEST_CPUS = compose_cpus(ROOT / "apps/api/test/compose.yml")
ANFRA_SERVER_CPUS = worker_cpus(
    [WorkerContainer("apps/api/test/anfra-fixture.ts", "ANFRA_SERVER_CPUS")], ROOT
)
# The suites that start containers, each with the stack its tests keep up.
SUITE_CPUS = {
    "pytest apps/cli": API_TEST_CPUS,
    "pytest stack/runner": API_TEST_CPUS,
    "vitest apps/api": API_TEST_CPUS,
    # The web seed starts one anfra for the whole run.
    "vitest apps/web": API_TEST_CPUS + ANFRA_SERVER_CPUS,
    "stack_tests": compose_cpus(ROOT / "stack/compose.yml"),
    "monitoring_tests": compose_cpus(ROOT / "stack/compose.yml", ("restarts_only",))
    - compose_cpus(ROOT / "stack/compose.yml"),
}
# What each worker of a suite starts for itself, from where testkit starts it.
# A runner worker's Postgres has no limit and counts as the stack's postgres.
STACK_POSTGRES_CPUS = cpus_value(
    yaml.safe_load((ROOT / "stack/compose.yml").read_text())["services"]["postgres"][
        "deploy"
    ]["resources"]["limits"]["cpus"]
)
CERBOS_WORKER_CPUS = cpus_value(
    yaml.safe_load((ROOT / "apps/api/test/compose.yml").read_text())["services"][
        "cerbos_worker"
    ]["deploy"]["resources"]["limits"]["cpus"]
)
WORKER_CPUS = {
    "pytest apps/cli": float(anfra.TOOL_CPUS),
    "vitest apps/api": CERBOS_WORKER_CPUS,
    "pytest stack/runner": STACK_POSTGRES_CPUS + testkit_runner.CPUS,
}


@pytest.fixture(scope="module")
def full_plan() -> dict[str, dict[str, object]]:
    """The release gate's plan, as mb check --all --e2e --dry-run gives it."""
    with pytest.MonkeyPatch.context() as patch:
        patch.chdir(ROOT)
        patch.setenv("MB_TEST_ROTATION", "all")
        result = CliRunner().invoke(
            app, ["check", "--all", "--e2e", "--dry-run", "--jobs", "12", "--json"]
        )
    assert result.exit_code == 0, result.output
    return {each["name"]: each for each in json.loads(result.stdout)["planned"]}


def test_every_suite_that_starts_containers_carries_its_stack_cpus(
    full_plan: dict[str, dict[str, object]],
) -> None:
    assert API_TEST_CPUS == 5.75
    assert SUITE_CPUS["monitoring_tests"] == 2.0
    assert WORKER_CPUS == {
        "pytest apps/cli": 1.0,
        "vitest apps/api": 0.5,
        "pytest stack/runner": 3.0,
    }
    assert SUITE_CPUS["vitest apps/web"] == API_TEST_CPUS + 2.0
    # The four big suites are planned as their area shards; each counts the
    # suite's stack, except the unit projects, which start no container.
    suites = {
        name: each for name, each in full_plan.items() if base_name(name) in SUITE_CPUS
    }
    assert {base_name(name) for name in suites} == set(SUITE_CPUS)
    unit = {"vitest apps/api: unit", "vitest apps/web: unit"}
    assert {name: each["container_cpus"] for name, each in suites.items()} == {
        name: 0.0
        if name in unit
        else SUITE_CPUS[base_name(name)]
        + WORKER_CPUS.get(base_name(name), 0.0) * int(str(each["weight"]))
        for name, each in suites.items()
    }
    assert {
        base_name(name): each["worker_container_cpus"]
        for name, each in suites.items()
        if each["worker_container_cpus"]
    } == WORKER_CPUS
    assert full_plan["pytest_agent_evals: tasks"]["container_cpus"] == API_TEST_CPUS
    # Every suite that reads a test image starts containers from it.
    readers = [
        name for name, each in full_plan.items() if "test_images" in each["after"]
    ]
    assert {base_name(name) for name in readers} == registry.TEST_IMAGE_READERS
    for name in readers:
        assert full_plan[name]["container_cpus"] > 0, name


def test_every_borrower_of_a_shared_stack_declares_that_stack() -> None:
    registry.load_checks()
    for check in registry._checks:
        assert check.package_services.keys() <= check.package_stacks.keys(), check.name
        assert not check.services or check.stacks, check.name


def _ordered(
    plan: dict[str, dict[str, object]], names: Sequence[str]
) -> list[tuple[int, Invocation]]:
    return [
        (
            index,
            Invocation(
                name,
                "test",
                (name,),
                weight=int(str(plan[name]["weight"])),
                container_cpus=float(str(plan[name]["container_cpus"])),
            ),
        )
        for index, name in enumerate(names)
    ]


E2E_PAIR = ("e2e main_duckdb", "e2e anfra_upgrade_duckdb")
# One shard of each sharded suite, and the suites that run whole.
HEAVY = (
    "pytest apps/cli: check",
    "pytest stack/runner: warehouses",
    "vitest apps/api: services",
    "vitest apps/web: stack_admin",
    "stack_tests: images",
    "monitoring_tests",
)


@pytest.mark.parametrize("names", [[*E2E_PAIR, *HEAVY], [*HEAVY, *E2E_PAIR]])
def test_the_checks_of_the_overloaded_runs_no_longer_start_together(
    full_plan: dict[str, dict[str, object]], names: list[str]
) -> None:
    """The 3 and 14 December runs held all of these at once, load 35 to 55."""
    cpus = load_cpu_ledger(ROOT)
    cost = partial(check_cost, jobs=12, expected_cpus=cpus)
    pending = _ordered(full_plan, names)
    admission = _admit(
        pending, [], {}, jobs=12, cost=cost, expected_seconds=None, now=0.0
    )
    assert sum(cost(each) for _, each in pending) > 12
    assert 0 < sum(cost(each) for _, each in admission.starts) <= 12


def test_worker_cpus_reads_compose_services_and_testkit_constants(
    tmp_path: Path,
) -> None:
    _compose(tmp_path, {"db": _limited("1.5"), "open": {}})
    (tmp_path / "kit.py").write_text("OTHER = 9\nCPUS = 2\nTYPED: float = 0.5\n")
    containers = [
        WorkerContainer("compose.yml", "db"),
        WorkerContainer("compose.yml", "open"),
        WorkerContainer("kit.py", "CPUS"),
        WorkerContainer("kit.py", "TYPED"),
        WorkerContainer("missing.py", "CPUS"),
    ]
    assert worker_cpus(containers, tmp_path) == 4.0


def test_worker_cpus_reads_a_typescript_constant(tmp_path: Path) -> None:
    (tmp_path / "fixture.ts").write_text(
        'const OTHER = "9";\nexport const SERVER_CPUS = "2.0";\n'
    )
    assert worker_cpus([WorkerContainer("fixture.ts", "SERVER_CPUS")], tmp_path) == 2.0
    assert worker_cpus([WorkerContainer("fixture.ts", "MISSING")], tmp_path) == 0.0


def test_the_anfra_fixture_passes_its_declared_cpu_limit_to_docker() -> None:
    source = (ROOT / "apps/api/test/anfra-fixture.ts").read_text()
    assert re.search(r'"--cpus",\s*ANFRA_SERVER_CPUS,', source)
    assert ANFRA_SERVER_CPUS == 2.0


@pytest.mark.parametrize(("asked", "workers"), [(None, 6), ("8", 8)])
def test_a_suite_counts_its_workers_containers_for_the_workers_it_gets(
    monkeypatch: pytest.MonkeyPatch, asked: str | None, workers: int
) -> None:
    if asked is None:
        monkeypatch.delenv("MB_TEST_WORKERS_RUNNER", raising=False)
    else:
        monkeypatch.setenv("MB_TEST_WORKERS_RUNNER", asked)
    suite = Invocation(
        "pytest stack/runner",
        "python",
        ("uv", "run", "pytest", "-q", "stack/runner"),
        container_cpus=5.75 + 3.0,
        worker_container_cpus=3.0,
    )
    planned = registry.suite_invocation(suite, 12)
    assert planned.weight == workers
    assert planned.argv[planned.argv.index("-n") + 1] == str(workers)
    assert planned.container_cpus == 5.75 + 3.0 * workers
    # Planning twice, as mb check does, keeps the stack counted once.
    assert registry.suite_invocation(planned, 12) == planned
