"""The scheduler admits checks that start stacks by their compose CPU limits."""

import json
import re
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from threading import Event, Lock

import pytest
import yaml
from testkit import anfra
from testkit import runner as testkit_runner
from typer.testing import CliRunner

from metrics_book.checks import registry
from metrics_book.checks.containers import (
    CONTAINER_CPUS_ENV,
    Stack,
    WorkerContainer,
    compose_cpus,
    container_budget,
    cpus_value,
    stacks_cpus,
    worker_cpus,
    workers_within,
)
from metrics_book.checks.e2e_proofs import e2e_checks
from metrics_book.checks.registry import Invocation, Outcome
from metrics_book.checks.runner import _admit, completed_checks
from metrics_book.checks.shards import base_name
from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError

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


@pytest.mark.parametrize(
    ("value", "expected"), [(None, 24.0), ("30", 30.0), ("7.5", 7.5)]
)
def test_the_container_budget_defaults_to_twice_the_cpus(
    monkeypatch: pytest.MonkeyPatch, value: str | None, expected: float
) -> None:
    if value is None:
        monkeypatch.delenv(CONTAINER_CPUS_ENV, raising=False)
    else:
        monkeypatch.setenv(CONTAINER_CPUS_ENV, value)
    assert container_budget(12) == expected


@pytest.mark.parametrize("value", ["0", "-1", "inf", "nan", "many"])
def test_a_bad_container_budget_is_refused(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv(CONTAINER_CPUS_ENV, value)
    with pytest.raises(RefusalError) as refused:
        container_budget(12)
    refusal = refused.value.refusals[0]
    assert (refusal.field, refusal.suggestion) == (
        CONTAINER_CPUS_ENV,
        f"Set {CONTAINER_CPUS_ENV}=24",
    )


class _Recorder:
    """Runs fake checks, recording what overlapped and the container peak."""

    def __init__(self, plan: Sequence[Invocation], wait_for: dict[str, str]):
        self.cpus = {each.name: each.container_cpus for each in plan}
        self.wait_for = wait_for
        self.started = {each.name: Event() for each in plan}
        self.order: list[str] = []
        """Start order as the scheduler admits checks, not as threads run."""
        self.running: set[str] = set()
        self.together: list[frozenset[str]] = []
        self.peak = 0.0
        self.lock = Lock()

    def __call__(self, argv: Sequence[str], cwd: Path) -> Outcome:
        name = argv[0]
        with self.lock:
            self.running.add(name)
            self.together.append(frozenset(self.running))
            self.peak = max(self.peak, sum(self.cpus[each] for each in self.running))
        self.started[name].set()
        if name in self.wait_for:
            assert self.started[self.wait_for[name]].wait(10)
        with self.lock:
            self.running.discard(name)
        return Outcome(0, "")


def _run(
    tmp_path: Path,
    plan: list[Invocation],
    budget: float | None,
    wait_for: dict[str, str] | None = None,
    jobs: int = 8,
) -> _Recorder:
    recorder = _Recorder(plan, wait_for or {})

    def admitted(invocation: Invocation, started_ms: int, order: int) -> None:
        recorder.order.append(invocation.name)

    results = list(
        completed_checks(
            plan,
            recorder,
            tmp_path,
            jobs=jobs,
            on_start=admitted,
            container_budget=budget,
        )
    )
    assert sorted(result.name for _, result in results) == sorted(
        each.name for each in plan
    )
    assert all(result.passed for _, result in results)
    return recorder


def _check(name: str, cpus: float = 0.0) -> Invocation:
    return Invocation(name, "test", (name,), container_cpus=cpus)


def test_stacks_over_the_budget_take_turns_while_light_checks_run(
    tmp_path: Path,
) -> None:
    plan = [_check("stack_a", 9.5), _check("stack_b", 9.5), _check("light")]
    # stack_a ends only once light has started: light runs beside it while
    # stack_b waits for container room.
    recorder = _run(tmp_path, plan, budget=12, wait_for={"stack_a": "light"})
    assert recorder.peak == 9.5
    assert recorder.order == ["stack_a", "light", "stack_b"]


def test_stacks_within_the_budget_run_together(tmp_path: Path) -> None:
    plan = [_check("stack_a", 9.5), _check("stack_b", 7.5)]
    recorder = _run(
        tmp_path, plan, budget=24, wait_for={"stack_a": "stack_b", "stack_b": "stack_a"}
    )
    assert recorder.peak == 17.0


def test_a_stack_heavier_than_the_budget_runs_without_other_stacks(
    tmp_path: Path,
) -> None:
    plan = [_check("heavy", 20), _check("stack", 5), _check("light")]
    recorder = _run(tmp_path, plan, budget=12, wait_for={"heavy": "light"})
    assert recorder.peak == 20
    assert not any({"heavy", "stack"} <= running for running in recorder.together)


def test_a_smaller_stack_waits_behind_the_one_that_does_not_fit(
    tmp_path: Path,
) -> None:
    # small fits beside first, but second came first in the plan; small must
    # not take the room second is waiting for.
    plan = [_check("first", 9.5), _check("second", 9.5), _check("small", 2)]
    recorder = _run(tmp_path, plan, budget=12)
    assert recorder.order.index("second") < recorder.order.index("small")
    assert not any({"first", "small"} <= running for running in recorder.together)


def test_without_a_budget_stacks_are_admitted_by_slots_alone(tmp_path: Path) -> None:
    plan = [_check("stack_a", 9.5), _check("stack_b", 9.5)]
    recorder = _run(
        tmp_path,
        plan,
        budget=None,
        wait_for={"stack_a": "stack_b", "stack_b": "stack_a"},
    )
    assert recorder.peak == 19.0


def test_every_e2e_check_carries_its_stack_cpus() -> None:
    checks, _ = e2e_checks(ROOT, {}, 12)
    cpus = {each.name: each.container_cpus for each in checks}
    # A group is admitted at its measured busy CPUs, not its compose limits.
    assert cpus["e2e main_duckdb"] == cpus["e2e sample_postgres"] == 3.0
    assert (
        cpus["e2e test_demo_project"] == 3.0 < compose_cpus(ROOT / "stack/compose.yml")
    )
    assert (
        cpus["e2e test_upgrade_from_wheel"]
        == 3.0
        < compose_cpus(ROOT / "apps/api/test/compose.yml")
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
        # The 12-CPU test VM's budget, whatever this machine has.
        patch.setenv(CONTAINER_CPUS_ENV, "24")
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
                container_cpus=float(plan[name]["container_cpus"]),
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


@pytest.mark.parametrize(
    ("names", "started"),
    [
        # The e2e groups come first, at their measured 3 CPUs each: the first
        # heavy suite fits beside them, and the rest queue behind it.
        (
            [*E2E_PAIR, *HEAVY, "ruff_check"],
            [*E2E_PAIR, "pytest apps/cli: check", "ruff_check"],
        ),
        # The heavy suites come first: the runner's six workers, each with its
        # own Postgres and jobs container, do not fit beside apps/cli's, and
        # what follows queues behind them.
        (
            [*HEAVY, *E2E_PAIR, "ruff_check"],
            ["pytest apps/cli: check", "ruff_check"],
        ),
    ],
)
def test_two_e2e_groups_and_the_heavy_suites_no_longer_run_together(
    full_plan: dict[str, dict[str, object]],
    names: list[str],
    started: list[str],
) -> None:
    pending = _ordered(full_plan, names)
    admission = _admit(
        pending,
        [],
        {},
        jobs=12,
        cost=lambda _: 1,
        container_budget=24.0,
        expected_seconds=None,
        now=0.0,
    )
    admitted = [each.name for _, each in admission.starts]
    assert admitted == started
    assert sum(each.container_cpus for _, each in admission.starts) <= 24.0
    # The 3 December gate ran both groups beside five suites, 49.5 CPUs of
    # limits; the groups now count 3 CPUs each, so 41.5 here.
    assert sum(each.container_cpus for _, each in pending) > 24.0 + 12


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


@pytest.mark.parametrize(
    ("budget", "workers"),
    [(24.0, 6), (16.0, 3), (12.0, 2), (8.0, 1), (4.0, 1)],
)
def test_a_suite_gets_the_workers_whose_containers_fit_the_budget(
    monkeypatch: pytest.MonkeyPatch, budget: float, workers: int
) -> None:
    monkeypatch.delenv("MB_TEST_WORKERS_RUNNER", raising=False)
    suite = Invocation(
        "pytest stack/runner",
        "python",
        ("uv", "run", "pytest", "-q", "stack/runner"),
        container_cpus=5.75 + 3.0,
        worker_container_cpus=3.0,
    )
    planned = registry.suite_invocation(suite, 12, budget)
    assert planned.weight == workers
    assert planned.argv[planned.argv.index("-n") + 1] == str(workers)
    assert planned.container_cpus == 5.75 + 3.0 * workers
    # One that cannot fit with a single worker still runs, alone.
    assert planned.container_cpus <= budget or workers == 1
    # Planning twice, as mb check does, keeps the stack counted once.
    assert registry.suite_invocation(planned, 12, budget) == planned


def test_a_person_s_worker_count_wins_over_the_container_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_TEST_WORKERS_RUNNER", "8")
    suite = Invocation(
        "pytest stack/runner",
        "python",
        ("uv", "run", "pytest", "-q", "stack/runner"),
        container_cpus=5.75 + 3.0,
        worker_container_cpus=3.0,
    )
    planned = registry.suite_invocation(suite, 12, 24.0)
    assert (planned.weight, planned.container_cpus) == (8, 5.75 + 24.0)


@pytest.mark.parametrize(
    ("workers", "stack", "per_worker", "budget", "granted"),
    [(6, 5.75, 0.0, 1.0, 6), (6, 5.75, 3.0, 24.0, 6), (6, 30.0, 1.0, 24.0, 1)],
)
def test_workers_within_never_grants_none(
    workers: int, stack: float, per_worker: float, budget: float, granted: int
) -> None:
    assert workers_within(workers, stack, per_worker, budget) == granted


def test_a_suite_heavier_than_the_budget_with_one_worker_runs_alone(
    tmp_path: Path,
) -> None:
    heavy = registry.suite_invocation(
        Invocation(
            "pytest stack/runner",
            "python",
            ("uv", "run", "pytest", "-q", "stack/runner"),
            container_cpus=10.0 + 3.0,
            worker_container_cpus=3.0,
        ),
        12,
        12.0,
    )
    assert (heavy.weight, heavy.container_cpus) == (1, 13.0)
    # The fake executor runs a check by its name.
    plan = [replace(heavy, argv=(heavy.name,)), _check("e2e", 9.5), _check("ruff")]
    recorder = _run(tmp_path, plan, budget=12, wait_for={"pytest stack/runner": "ruff"})
    assert recorder.peak == 13.0
    assert not any(
        {"pytest stack/runner", "e2e"} <= running for running in recorder.together
    )
