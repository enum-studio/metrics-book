import json
import math
import re
import subprocess
import sys
import textwrap
from collections.abc import Iterable, Sequence
from concurrent.futures import Future
from concurrent.futures import wait as original_wait
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pytest
from cli_support import Repository
from typer.testing import CliRunner

from metrics_book.checks import report, runner
from metrics_book.checks.durations import cpu_ledger_warnings
from metrics_book.checks.registry import Check, Invocation, Outcome, register
from metrics_book.checks.report import run_planned
from metrics_book.cli import app
from metrics_book.commands import check as check_command


@pytest.mark.parametrize(
    "quota, affinity, expected",
    [
        ("600000 100000", 12, (6, "cgroup")),
        ("max 100000", 12, (12, "affinity")),
        ("650000 100000", 12, (7, "cgroup")),
        ("600000 100000", 4, (4, "affinity")),
    ],
)
def test_usable_cpus(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    quota: str,
    affinity: int,
    expected: tuple[int, str],
) -> None:
    monkeypatch.setattr(runner.sys, "platform", "linux")
    monkeypatch.setattr(
        runner.os, "sched_getaffinity", lambda _: set(range(affinity)), raising=False
    )
    (tmp_path / "cpu.max").write_text(quota)
    assert runner.usable_cpus(tmp_path) == expected
    (tmp_path / "cpu.max").unlink()
    (tmp_path / "cpu").mkdir()
    (tmp_path / "cpu/cpu.cfs_quota_us").write_text("600000")
    (tmp_path / "cpu/cpu.cfs_period_us").write_text("100000")
    assert runner.usable_cpus(tmp_path) == (
        min(affinity, 6),
        "affinity" if affinity <= 6 else "cgroup",
    )


@pytest.mark.parametrize("quota", ["", "600000", "x 100000", "600000 0x"])
def test_an_unreadable_cpu_controller_leaves_affinity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, quota: str
) -> None:
    monkeypatch.setattr(runner.sys, "platform", "linux")
    monkeypatch.setattr(
        runner.os, "sched_getaffinity", lambda _: set(range(12)), raising=False
    )
    (tmp_path / "cpu.max").write_text(quota)
    assert runner.usable_cpus(tmp_path) == (12, "affinity")


@pytest.mark.parametrize("raw", ["0", "bad"])
def test_a_bad_inherited_share_is_refused_with_jobs(
    repository: Repository, monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    monkeypatch.setenv("MB_CHECK_CPUS", raw)
    result = CliRunner().invoke(app, ["check", "--jobs", "4", "--dry-run", "--json"])
    assert result.exit_code == 2, result.output
    [refusal] = json.loads(result.stdout)["refusals"]
    assert (refusal["field"], refusal["value"]) == ("MB_CHECK_CPUS", raw)


@pytest.mark.parametrize("raw", ["3", "0", "-1", "bad"])
def test_inherited_cpus(
    repository: Repository, monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    monkeypatch.setenv("MB_CHECK_CPUS", raw)
    monkeypatch.setattr(check_command, "default_budget", runner.default_budget)
    monkeypatch.setattr(runner, "usable_cpus", lambda: (12, "affinity"), raising=False)
    monkeypatch.setattr(
        runner,
        "subprocess",
        SimpleNamespace(
            run=lambda *a, **kw: SimpleNamespace(returncode=1),
            DEVNULL=runner.subprocess.DEVNULL,
            TimeoutExpired=runner.subprocess.TimeoutExpired,
        ),
    )
    result = CliRunner().invoke(app, ["check", "--all", "--dry-run", "--json"])
    details = json.loads(result.stdout)
    if raw == "3":
        assert result.exit_code == 0, result.output
        assert details["budget_basis"]["cpus"] == 3
        assert details["budget_basis"]["cpu_source"] == "inherited"
    else:
        assert result.exit_code == 2, result.output
        [refusal] = details["refusals"]
        assert refusal["field"] == "MB_CHECK_CPUS"
        assert refusal["value"] == raw
        assert refusal["suggestion"] == "Set MB_CHECK_CPUS=1"


def test_run_cpu_details(
    repository: Repository, isolated_registry: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    register(Check("cpu", "test", ("true",), lambda _: True, required=True))
    ticks = iter([0.0, 2.0])
    monkeypatch.setattr(
        check_command, "time", SimpleNamespace(perf_counter=lambda: next(ticks))
    )
    monkeypatch.setattr(check_command.os, "getloadavg", lambda: (4.5, 0, 0))
    monkeypatch.setattr(
        check_command,
        "run_planned",
        lambda *a, **kw: [
            runner.CheckResult(
                "cpu", "test", True, 2000, "", 0, cpu_ms=2500, container_cpu_ms=750
            )
        ],
    )
    result = CliRunner().invoke(app, ["check", "--all", "--json"])
    assert result.exit_code == 0, result.output
    details = json.loads(result.stdout)
    assert details["budget_basis"]["cpu_source"] == "host"
    assert details["load"] == [4.5]
    assert details["busy_cpus"] == 1.62


@pytest.mark.parametrize(
    ("used_ms", "warned"),
    [
        # 2 suites of 8 workers the ledger counts at 4 CPUs each, over 100 s.
        (800_000, False),
        (950_000, False),
        (1_400_000, True),
        (None, False),
    ],
)
def test_a_run_that_outgrew_the_cpu_ledger_warns(
    used_ms: int | None, warned: bool
) -> None:
    results = [
        runner.CheckResult(name, "test", True, 100_000, "", 0, workers=8)
        for name in ("a", "b")
    ]
    replayed = runner.CheckResult(
        "c", "test", True, 100_000, "", 0, workers=8, cache={"status": "hit"}
    )
    warnings = cpu_ledger_warnings(
        [*results, replayed], {"a": 0.5, "b": 0.5, "c": 0.5}, used_ms, 100_000
    )
    assert [
        (each["code"], each["used_cpus"], each["recorded_cpus"]) for each in warnings
    ] == ([("check.cpu_ledger_low", 14.0, 8.0)] if warned else [])


@pytest.mark.parametrize(
    ("load", "warned"), [([90, 14, 20], False), ([3, 40, 50], True), ([90], False)]
)
def test_an_overloaded_machine_warns_though_it_can_use_no_more(
    load: list[float], warned: bool
) -> None:
    """A starved check runs longer, which hides its cost from the CPU used."""
    result = runner.CheckResult("a", "test", True, 100_000, "", 0, workers=8)
    warnings = cpu_ledger_warnings(
        [result], {"a": 13 / 8}, 1_600_000, 100_000, load=load, cpus=16
    )
    assert [each["average_load"] for each in warnings] == ([45.0] if warned else [])


def test_a_check_without_an_entry_is_named_when_the_ledger_is_low() -> None:
    result = runner.CheckResult("new suite", "test", True, 100_000, "", 0, workers=8)
    [warning] = cpu_ledger_warnings([result], {}, 500_000, 100_000)
    assert warning["missing"] == ["new suite"]
    # It counts as the slots it held, so a run that kept to its budget is fine.
    held = runner.CheckResult(
        "new suite", "test", True, 100_000, "", 0, workers=8, cost_slots=8
    )
    assert cpu_ledger_warnings([held], {}, 800_000, 100_000) == []
    # A quiet check beside the machine's own background work says nothing.
    assert cpu_ledger_warnings([result], {}, 90_000, 100_000) == []


def test_load_samples_each_minute(monkeypatch: pytest.MonkeyPatch) -> None:
    waits = iter([False, False, True])
    intervals: list[int] = []
    monkeypatch.setattr(
        report,
        "Event",
        lambda: SimpleNamespace(
            wait=lambda seconds: (intervals.append(seconds), next(waits))[1],
            set=lambda: None,
        ),
    )
    loads = iter([1.0, 2.0, 3.0])
    monkeypatch.setattr(report.os, "getloadavg", lambda: (next(loads), 0, 0))
    with report.sample_load() as samples:
        pass
    assert samples == [1.0, 2.0, 3.0]
    assert intervals == [60, 60, 60]


@pytest.mark.parametrize("weight, busy", [(1, None), (1, 6), (8, 2.5 / 8)])
def test_cpu_cost_controls_overlap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, weight: int, busy: float | None
) -> None:
    released = Event()
    events: list[str] = []

    def wait(
        futures: Iterable[Future[runner.CheckResult]], *, return_when: str
    ) -> tuple[set[Future[runner.CheckResult]], set[Future[runner.CheckResult]]]:
        released.set()
        return original_wait(futures, return_when=return_when)

    def fake(argv: Sequence[str], cwd: Path) -> Outcome:
        assert released.wait(10)
        return Outcome(0, "")

    monkeypatch.setattr(runner, "wait", wait)
    results = list(
        runner.completed_checks(
            [
                Invocation(name, "test", (name,), weight=weight)
                for name in ("first", "second")
            ],
            fake,
            tmp_path,
            jobs=8,
            expected_cpus=None
            if busy is None
            else dict.fromkeys(("first", "second"), busy),
            on_start=lambda invocation, *_: events.append("start " + invocation.name),
            on_finish=lambda result, _: events.append("end " + result.name),
        )
    )
    assert all(result.passed for _, result in results)
    if busy != 6:
        assert events[:2] == ["start first", "start second"]
    else:
        assert events == ["start first", "end first", "start second", "end second"]


@pytest.mark.parametrize("inherited", [None, "1", "9"])
@pytest.mark.parametrize(
    "weight, busy, share", [(4, None, 1), (1, None, 1), (2, 3, 3), (8, 2.5 / 8, 1)]
)
def test_nested_check_cpu_share(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    inherited: str | None,
    weight: int,
    busy: float | None,
    share: int,
) -> None:
    monkeypatch.delenv("MB_CHECK_CPUS", raising=False)
    if inherited is not None:
        monkeypatch.setenv("MB_CHECK_CPUS", inherited)
    started: list[Invocation] = []
    [(_index, result)] = runner.completed_checks(
        [Invocation("child", "test", ("true",), weight=weight)],
        lambda *_: Outcome(0, ""),
        tmp_path,
        jobs=8,
        expected_cpus=None if busy is None else {"child": busy},
        on_start=lambda invocation, *_: started.append(invocation),
    )
    assert started[0].environment["MB_CHECK_CPUS"] == str(
        min(share, int(inherited)) if inherited else share
    )
    assert result.cost_slots == (
        weight if busy is None else min(8, math.ceil(busy * weight))
    )


@pytest.mark.parametrize(
    "weight, expected, jobs, cost",
    [
        (8, 2.5 / 8, 8, 3),
        (6, 2.5 / 8, 12, 2),
        (4, 0.3, 8, 2),
        (1, 40, 8, 8),
        (1, 6, 2, 2),
    ],
)
def test_cost_floor_cap_and_a_check_costing_every_slot_runs_alone(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    weight: int,
    expected: float,
    jobs: int,
    cost: int,
) -> None:
    # A check ends only once the scheduler waits, so a second start before that
    # wait would show as two starts in a row.
    released = Event()

    def wait(
        futures: Iterable[Future[runner.CheckResult]], *, return_when: str
    ) -> tuple[set[Future[runner.CheckResult]], set[Future[runner.CheckResult]]]:
        released.set()
        return original_wait(futures, return_when=return_when)

    def fake(argv: Sequence[str], cwd: Path) -> Outcome:
        assert released.wait(10)
        return Outcome(0, "")

    monkeypatch.setattr(runner, "wait", wait)

    results = run_planned(
        [Invocation(name, "test", (name,), weight=weight) for name in ("a", "b")],
        fake,
        tmp_path,
        json_output=True,
        jobs=jobs,
        expected_cpus={"a": expected, "b": expected},
        progress=tmp_path / "progress.jsonl",
    )
    assert [result.cost_slots for result in results] == [cost, cost]
    entries = [
        json.loads(line)
        for line in (tmp_path / "progress.jsonl").read_text().splitlines()
    ]
    assert [
        entry["cost_slots"] for entry in entries if entry["status"] == "passed"
    ] == [cost, cost]
    if cost == jobs:
        events = [entry["status"] for entry in entries]
        assert events == ["started", "passed", "started", "passed"]


def test_cpu_cost_in_json(
    repository: Repository, isolated_registry: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    repository.write("docs/build/check-cpu.json", '{"cpu": [6, 8]}')
    register(Check("cpu", "test", ("true",), lambda _: True, required=True, weight=8))
    monkeypatch.setattr(check_command, "runner", lambda *_: Outcome(0, ""))
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", "8", "--json"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["checks"][0]["cost_slots"] == 6
    assert json.loads(result.stdout)["checks"][0]["workers"] == 8


@pytest.mark.parametrize(
    "raw",
    [
        '{"a":0}',
        '{"a":-1}',
        '{"a":NaN}',
        '{"a":"6"}',
        "[]",
        '{"a":[1,0]}',
        '{"a":[1,true]}',
        '{"a":[1,1.5]}',
        '{"a":[0,8]}',
        '{"a":[NaN,8]}',
    ],
)
def test_bad_cpu_ledger_refuses_before_planning(
    repository: Repository, monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    repository.write("docs/build/check-cpu.json", raw)

    def no_planning(*args: object, **kwargs: object) -> None:
        pytest.fail("Invalid CPU ledger reached planning")

    monkeypatch.setattr(check_command, "checks_for", no_planning)
    result = CliRunner().invoke(app, ["check", "--all", "--jobs", "8", "--json"])
    assert result.exit_code == 1, result.output
    [refusal] = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "check.cpu_ledger_invalid"
    assert refusal["field"] == "docs/build/check-cpu.json" + (
        ":a" if raw != "[]" else ""
    )


def test_machine_cpu_reads_the_cgroup_total(tmp_path: Path) -> None:
    assert runner.machine_cpu_ms(tmp_path) is None
    (tmp_path / "cpu.stat").write_text("usage_usec 5000000\nuser_usec 4000000\n")
    assert runner.machine_cpu_ms(tmp_path) == 5000


def test_a_check_records_what_the_machine_used_while_it_ran(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    used = iter([1000, 4500])
    monkeypatch.setattr(runner, "machine_cpu_ms", lambda: next(used))
    [(_, result)] = runner.completed_checks(
        [Invocation("builds", "test", ("true",))], lambda *_: Outcome(0, ""), tmp_path
    )
    assert result.machine_cpu_ms == 3500


def test_the_help_ledger_script_writes_what_the_loader_reads(tmp_path: Path) -> None:
    from metrics_book.checks.durations import load_cpu_ledger

    help_text = check_command.command.__doc__
    assert help_text is not None
    start = help_text.index('ledger = Path("docs/build/check-cpu.json")')
    script = help_text[help_text.rindex("<<'PY'", 0, start) + len("<<'PY'") :]
    script = re.split(r"\n\s*PY\n", script, maxsplit=1)[0]
    (tmp_path / "docs/build").mkdir(parents=True)
    (tmp_path / ".metrics_book/state").mkdir(parents=True)
    (tmp_path / ".metrics_book/state/check-result.json").write_text(
        json.dumps(
            {
                "checks": [
                    {
                        "name": name,
                        "started_ms": started,
                        "duration_ms": 2000,
                        "cpu_ms": 1000,
                        "machine_cpu_ms": machine,
                        "workers": 8,
                        "passed": True,
                        **extra,
                    }
                    for name, started, machine, extra in (
                        ("alone", 0, 4000, {}),
                        ("off_linux", 2000, None, {}),
                        ("killed", 4000, 9000, {"passed": False}),
                        ("beside", 6000, 9000, {}),
                        ("other", 7000, 9000, {}),
                        ("replayed", 0, 9000, {"cache": {"status": "hit"}}),
                        ("not_started", 9000, 9000, {"cpu_ms": None}),
                        # Its images were built already, so it did nothing.
                        ("test_images", 11000, 20, {}),
                    )
                ],
                "added_for_dependencies": ["test_images"],
            }
        )
    )
    subprocess.run(
        [sys.executable, "-c", textwrap.dedent(script)], cwd=tmp_path, check=True
    )
    # Only a check nothing overlapped has the machine's CPU to itself.
    assert load_cpu_ledger(tmp_path) == {"alone": 2 / 8}
