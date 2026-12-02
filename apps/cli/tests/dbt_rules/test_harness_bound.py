"""The time a harness child may run, from a per-child bound and the run's end."""

import subprocess
from collections.abc import Callable
from pathlib import Path

import pytest

from metrics_book.dbt_rules import harness as module
from metrics_book.dbt_rules.harness import Harness, HarnessTimeoutError
from metrics_book.output import codes


class Clock:
    """A clock the fake child advances; no test waits for a real timeout."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.bounds: list[float | None] = []

    def __call__(self) -> float:
        return self.now

    def child(
        self, takes: float, *, hangs: bool = False
    ) -> Callable[..., subprocess.CompletedProcess[str]]:
        def run(
            argv: list[str],
            root: Path,
            environment: dict[str, str] | None = None,
            timeout: float = 1800,
            **_: object,
        ) -> subprocess.CompletedProcess[str]:
            self.bounds.append(timeout)
            if hangs or takes > timeout:
                self.now += timeout
                raise subprocess.TimeoutExpired(argv, timeout)
            self.now += takes
            return subprocess.CompletedProcess(argv, 0, "", "")

        return run


def harness(clock: Clock, **bounds: float) -> Harness:
    return Harness(Path("."), Path("."), {}, clock=clock, **bounds)


def test_a_slow_first_child_shortens_the_next_childs_bound(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=90))
    h = harness(clock, end_seconds=1000 + 1740)
    h.run(["deps"], what="dbt deps")
    h.run(["compile"], what="dbt compile")
    assert clock.bounds == [1740, 1650]


def test_a_smaller_per_child_bound_wins_over_the_time_left(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=1))
    harness(clock, timeout_seconds=60, end_seconds=1000 + 1740).run(
        ["compile"], what="dbt compile"
    )
    assert clock.bounds == [60]


def test_less_time_left_than_the_per_child_bound_wins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=1))
    harness(clock, timeout_seconds=60, end_seconds=1000 + 20).run(
        ["compile"], what="dbt compile"
    )
    assert clock.bounds == [20]


def test_a_child_with_no_time_left_does_not_start(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=1))
    h = harness(clock, end_seconds=1000)
    with pytest.raises(HarnessTimeoutError) as error:
        h.run(["compile"], what="dbt compile")
    assert clock.bounds == []
    assert error.value.refusal.code == codes.DBT_CHILD_TIMEOUT
    assert error.value.refusal.field == "dbt compile"
    assert error.value.refusal.value == 0


def test_a_child_that_runs_out_of_the_runs_time_reports_its_bound(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=0, hangs=True))
    h = harness(clock, end_seconds=1000 + 300)
    with pytest.raises(HarnessTimeoutError) as error:
        h.run(["compile"], what="dbt compile")
    assert error.value.refusal.code == codes.DBT_CHILD_TIMEOUT
    assert error.value.refusal.value == 300


def test_a_child_out_of_its_own_bound_is_told_to_raise_timeout_seconds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=0, hangs=True))
    h = harness(clock, timeout_seconds=60, end_seconds=1000 + 1740)
    with pytest.raises(HarnessTimeoutError) as error:
        h.run(["compile"], what="dbt compile")
    assert error.value.refusal.value == 60
    assert error.value.refusal.suggestion == (
        "Remove compile-time warehouse queries or increase --timeout-seconds"
    )


def test_a_child_out_of_the_runs_time_is_told_to_raise_the_check_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "600")
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=0, hangs=True))
    h = harness(clock, timeout_seconds=60, end_seconds=1000 + 20)
    with pytest.raises(HarnessTimeoutError) as error:
        h.run(["compile"], what="dbt compile")
    assert error.value.refusal.value == 20
    assert error.value.refusal.suggestion == (
        "The lint run reached its share of the check deadline: remove "
        "compile-time warehouse queries or set MB_CHECK_DEADLINE_SECONDS up to 1800"
    )


def test_a_child_with_no_time_left_and_no_own_bound_names_the_check_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "600")
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=1))
    with pytest.raises(HarnessTimeoutError) as error:
        harness(clock, end_seconds=1000).run(["compile"], what="dbt compile")
    assert "MB_CHECK_DEADLINE_SECONDS" in str(error.value.refusal.suggestion)


def test_a_hung_child_with_no_own_bound_gets_the_run_end_suggestion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "600")
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=0, hangs=True))
    h = harness(clock, end_seconds=1000 + 540)
    with pytest.raises(HarnessTimeoutError) as error:
        h.run(["compile"], what="dbt compile")
    assert clock.bounds == [540]
    assert error.value.refusal.value == 540
    assert str(error.value.refusal.suggestion).startswith(
        "The lint run reached its share of the check deadline"
    )


def test_the_run_end_suggestion_omits_raising_a_deadline_already_at_the_maximum(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "1800")
    clock = Clock()
    monkeypatch.setattr(module, "run_command", clock.child(takes=0, hangs=True))
    h = harness(clock, end_seconds=1000 + 1740)
    with pytest.raises(HarnessTimeoutError) as error:
        h.run(["compile"], what="dbt compile")
    assert error.value.refusal.suggestion == (
        "The lint run reached its share of the check deadline: remove "
        "compile-time warehouse queries"
    )


def test_a_tie_between_the_bounds_reads_the_clock_once() -> None:
    reads = iter([1000.0, 1000.0 + 60])

    def clock() -> float:
        return next(reads)

    h = Harness(Path("."), Path("."), {}, 60, 1000.0 + 60, clock)
    assert h.child_bound() == (60, False)


def test_a_harness_with_no_bound_passes_no_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[dict[str, object]] = []

    def run(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        seen.append(kwargs)
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(module, "run_command", run)
    Harness(Path("."), Path("."), {}).run(["x"], what="x")
    assert seen == [{}]
