"""The scheduler admits checks that start stacks by their compose CPU limits."""

import json
from collections.abc import Sequence
from pathlib import Path
from threading import Event, Lock

import pytest

from metrics_book.checks.containers import (
    CONTAINER_CPUS_ENV,
    compose_cpus,
    container_budget,
)
from metrics_book.checks.e2e_proofs import e2e_checks
from metrics_book.checks.registry import Invocation, Outcome
from metrics_book.checks.runner import completed_checks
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


def test_compose_cpus_refuses_a_running_service_without_a_limit(
    tmp_path: Path,
) -> None:
    path = _compose(tmp_path, {"api": _limited("1.0"), "unlimited": {}})
    with pytest.raises(ValueError, match="unlimited declares no CPU limit"):
        compose_cpus(path)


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
    assert cpus["e2e main_duckdb"] == 9.5
    assert cpus["e2e sample_postgres"] == 7.5
    assert cpus["e2e test_demo_project"] == compose_cpus(ROOT / "stack/compose.yml")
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
