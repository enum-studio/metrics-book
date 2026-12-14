import json
import os
import signal
import subprocess
import sys
import time
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import replace
from pathlib import Path
from threading import Barrier, Event, Lock
from types import ModuleType

import pytest
import typer
from typer.testing import CliRunner

from metrics_book.checks.e2e_proofs import e2e_checks
from metrics_book.checks.registry import Invocation, Outcome, checks_for, invocations
from metrics_book.checks.report import report, run_planned
from metrics_book.checks.runner import (
    Engine,
    completed_checks,
    run_checks,
    usable_cpus,
)
from metrics_book.cli import app


@pytest.mark.parametrize("failed", [False, True])
@pytest.mark.parametrize("expected", [None, {"e2e": 100, "test_images": 1}])
def test_image_dependencies_use_completion_order(
    tmp_path: Path, failed: bool, expected: dict[str, float] | None
) -> None:
    together = Barrier(2, timeout=10)
    release_images = Event()
    events: list[str] = []

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        name = argv[0]
        events.append(name)
        if name in {"test_images", "e2e"}:
            together.wait()
        if name == "test_images":
            assert release_images.wait(10)
            events.append("images finished")
        if name == "probe":
            release_images.set()
        return Outcome(int(failed and name == "test_images"), "")

    planned = [
        Invocation(
            "dependent", "test", ("dependent",), after=frozenset({"test_images"})
        ),
        Invocation("test_images", "test", ("test_images",)),
        Invocation("e2e", "test", ("e2e",)),
        Invocation("probe", "test", ("probe",)),
    ]
    results = run_planned(
        planned, runner, tmp_path, jobs=2, json_output=True, expected_seconds=expected
    )
    assert events.index("e2e") < events.index("images finished")
    assert next(each for each in results if each.name == "test_images").start_order == 0
    assert [
        each.name for each in planned if each.name not in {r.name for r in results}
    ] == (["dependent"] if failed else [])
    assert all(each.passed for each in results) is not failed
    if not failed:
        assert events.index("images finished") < events.index("dependent")


def test_unplanned_dependency_raises(tmp_path: Path) -> None:
    invocation = Invocation("reader", "test", ("reader",), after=frozenset({"absent"}))
    with pytest.raises(ValueError, match="absent"):
        list(run_checks([invocation], lambda argv, cwd: Outcome(0, ""), tmp_path))


def test_three_independent_checks_overlap_and_keep_plan_order(tmp_path: Path) -> None:
    handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGHUP)}
    together = Barrier(3, timeout=10)

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        together.wait()
        time.sleep(1)
        return Outcome(int(argv[0] == "second"), argv[0])

    planned = [
        Invocation(name, "test", (name,)) for name in ("first", "second", "third")
    ]
    results = list(run_checks(planned, runner, tmp_path, jobs=3))
    assert all(signal.getsignal(sig) == handler for sig, handler in handlers.items())
    assert [(result.name, result.passed) for result in results] == [
        ("first", True),
        ("second", False),
        ("third", True),
    ]


def test_resources_exclude_shared_state_and_respect_capacity(
    tmp_path: Path,
) -> None:
    lock = Lock()
    active: set[str] = set()
    peak = 0
    intervals: dict[str, tuple[float, float]] = {}
    together = Barrier(2, timeout=10)

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        nonlocal peak
        name, resource = argv
        with lock:
            assert resource not in active
            active.add(resource)
            peak = max(peak, len(active))
        started = time.monotonic()
        if name != "second":
            together.wait()
        time.sleep(0.05)
        with lock:
            active.remove(resource)
        intervals[name] = (started, time.monotonic())
        return Outcome(0, "")

    planned = [
        Invocation(name, "test", (name, resource), resources=frozenset({resource}))
        for name, resource in (
            ("first", "shared"),
            ("second", "shared"),
            ("third", "own"),
        )
    ]
    assert all(
        result.passed for result in run_checks(planned, runner, tmp_path, jobs=3)
    )
    assert intervals["first"][1] <= intervals["second"][0]
    assert peak == 2


def test_text_reports_completion_before_plan_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    printed = Event()
    lines: list[str] = []

    def echo(line: str) -> None:
        lines.append(line)
        if "fast" in line:
            printed.set()

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        if argv[0] == "slow":
            assert printed.wait(10)
        return Outcome(1, "one\ntwo")

    monkeypatch.setattr("metrics_book.checks.report.typer.echo", echo)
    planned = [Invocation(name, "test", (name,)) for name in ("slow", "fast")]
    results = run_planned(
        planned,
        runner,
        tmp_path,
        json_output=False,
        jobs=2,
        prefix_output=True,
    )
    results = [replace(each, started_ms=0, duration_ms=0) for each in results]
    details: dict[str, object] = {"budget": 2}
    with pytest.raises(typer.Exit) as exit_result:
        report(
            "check",
            results,
            json_output=True,
            results_key="checks",
            code="check.run",
            nothing_to_do="",
            details=details,
        )
    assert exit_result.value.exit_code == 1
    document = json.loads(lines[-1])
    assert document["critical_path"] == "slow"
    assert all("completed_at" not in each for each in document["checks"])
    assert details == {"budget": 2}
    assert [result.name for result in results] == ["slow", "fast"]
    assert "fast" in lines[0]
    assert all(line.startswith("fast:") for line in lines[0].splitlines())
    assert all(line.count("fast") == 1 for line in lines[0].splitlines())


def test_pytest_checks_have_private_temporary_state(tmp_path: Path) -> None:
    together = Barrier(2, timeout=10)
    folders: list[Path] = []

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        folder = Path(argv[argv.index("--basetemp") + 1])
        folder.mkdir()
        marker = folder / "owner"
        marker.write_text(argv[-1])
        folders.append(folder)
        together.wait()
        assert marker.read_text() == argv[-1]
        return Outcome(0, "")

    planned = [Invocation(name, "test", ("pytest", name)) for name in ("a", "b")]
    assert all(
        result.passed for result in run_checks(planned, runner, tmp_path, jobs=2)
    )
    assert len(set(folders)) == 2 and folders[0].parent == folders[1].parent


@pytest.mark.parametrize("jobs", [0, -1, "abc"])
def test_invalid_jobs_is_a_structured_usage_refusal(jobs: int | str) -> None:
    result = CliRunner().invoke(app, ["check", "--jobs", str(jobs), "--json"])
    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 2
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "usage",
        "--jobs",
        jobs,
    )
    assert refusal["rule"] and refusal["suggestion"]


def test_registered_checks_declare_their_shared_resources(
    repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(repo_root)
    paths = [
        Path("apps/cli/pyproject.toml"),
        Path("stack/runner/pyproject.toml"),
        Path("apps/api/package.json"),
        Path("apps/web/package.json"),
        Path("examples/ecommerce/transform/dbt_project.yml"),
    ]
    dbt_checks = {"dbt_rules", "dbt_catalog", "dbt_project_evaluator", "sqlfluff_lint"}
    planned = [
        invocation
        for check in checks_for(paths, all=True)
        if check.name in {"pytest", "vitest"} | dbt_checks
        for invocation in invocations(check, paths)
    ]
    parallel = {"services", "warnings", "routes", "access"}
    assert {each.name: each.resources for each in planned} == {
        **{
            f"pytest apps/cli: {name}": frozenset()
            for name in ("check", "checks", "dev", "templates", "project")
        },
        **{
            f"pytest stack/runner: {name}": frozenset()
            for name in (
                "serving",
                "warehouses",
                "recovery",
                "syncs",
                "publish",
                "jobs",
                "catalog",
                "isolation",
                "lanes",
            )
        },
        "vitest apps/api: unit": frozenset(),
        # The serial project never shares the machine with a parallel file.
        "vitest apps/api: serial": frozenset(f"api-{name}" for name in parallel),
        "vitest apps/api: services": frozenset({"api-services"}),
        "vitest apps/api: warnings": frozenset({"api-warnings"}),
        # docs_security_test.ts builds apps/docs/dist, as site_pages does.
        "vitest apps/api: routes": frozenset({"api-routes", "docs-dist"}),
        "vitest apps/api: access": frozenset({"api-access"}),
        "vitest apps/web: unit": frozenset(),
        # Each builds apps/web/dist and seeds from it.
        **{
            f"vitest apps/web: {name}": frozenset({"web-dist"})
            for name in ("stack_admin", "stack_catalog", "stack_shell")
        },
        **{name: frozenset({"dbt-packages"}) for name in dbt_checks},
    }
    # One shard of each suite, whose resources leave the others free.
    together = {
        "pytest apps/cli: check",
        "pytest stack/runner: warehouses",
        "vitest apps/api: routes",
        "vitest apps/web: stack_admin",
    }
    planned = [each for each in planned if each.name in together | dbt_checks]
    assert all(
        not check.resources
        for check in e2e_checks(Path(__file__).resolve().parents[4], {}, 16)[0]
    )
    active: set[str] = set()
    lock = Lock()
    suites = Barrier(4, timeout=10)

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        group = "dbt" if argv[0] in dbt_checks else argv[0]
        with lock:
            assert group not in active
            active.add(group)
        if group == "dbt":
            time.sleep(0.02)
        else:
            # One real registered shard of each suite must enter together.
            suites.wait()
        with lock:
            active.remove(group)
        return Outcome(0, "")

    plan = [replace(each, argv=(each.name,), weight=1) for each in planned]
    # Slots for all of them, so only the resources keep two apart.
    assert all(result.passed for result in run_checks(plan, runner, repo_root, jobs=32))


@pytest.mark.parametrize(
    "jobs,interrupt",
    # Each signal once, with one and with two running groups; then a runner error.
    [
        (1, signal.SIGINT),
        (2, signal.SIGTERM),
        (2, signal.SIGHUP),
        (3, None),
    ],
)
def test_interrupt_or_runner_error_stops_every_running_process_group(
    tmp_path: Path, jobs: int, interrupt: int | None
) -> None:
    program = """
import sys, time
from collections.abc import Sequence
from pathlib import Path
from metrics_book.checks import runner as checks_runner
from metrics_book.checks.registry import Invocation, Outcome
from metrics_book.checks.runner import run_checks, subprocess_runner
# The children ignore TERM; KILL after a short grace keeps the test fast.
checks_runner.STOP_GRACE_SECONDS = 0.5
child = ('import os, signal, subprocess, sys; from pathlib import Path; '
         'signal.signal(signal.SIGTERM, signal.SIG_IGN); '
         'descendant = subprocess.Popen(["sleep", "3600"]); '
         'marker = Path(sys.argv[1]); temporary = marker.with_name("." + marker.name); '
         'temporary.write_text(str(os.getpid())); temporary.replace(marker); '
         'descendant.wait()')
planned = [Invocation(str(i), 'test', (sys.executable, '-c', child,
           str(Path(sys.argv[1]) / str(i)))) for i in range(2)]
def runner(argv: Sequence[str], cwd: Path) -> Outcome:
    if argv[0] == 'raise':
        while len(list(Path(sys.argv[1]).glob('[0-9]*'))) < 2:
            time.sleep(0.1)
        raise RuntimeError('runner failed while checks were running')
    return subprocess_runner(argv, cwd)
if sys.argv[2] == '3':
    planned.append(Invocation('error', 'test', ('raise',)))
from metrics_book.cli import app
from metrics_book.commands import check
check.runner = runner
check.checks_for = lambda paths, all: planned
check.invocations = lambda each, paths: [each]
app(args=['check', '--area', '--jobs', sys.argv[2], '--json'])
"""
    process = subprocess.Popen(
        [sys.executable, "-c", program, str(tmp_path), str(jobs)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    groups: list[int] = []
    try:
        deadline = time.monotonic() + 120
        while (
            len(list(tmp_path.glob("[0-9]*"))) < min(jobs, 2)
            and time.monotonic() < deadline
        ):
            time.sleep(0.1)
        groups = [int(path.read_text()) for path in tmp_path.glob("[0-9]*")]
        assert len(groups) == min(jobs, 2)
        if interrupt:
            process.send_signal(interrupt)
        deadline = time.monotonic() + 120
        remaining = set(groups)
        while remaining and time.monotonic() < deadline:
            for group in tuple(remaining):
                try:
                    os.killpg(group, 0)
                except ProcessLookupError:
                    remaining.remove(group)
                except PermissionError:
                    # An inaccessible group has not yet proved it disappeared.
                    continue
            if remaining:
                time.sleep(0.1)
        assert not remaining
        process.communicate(timeout=120)
        assert process.returncode != 0
        for group in groups:
            with pytest.raises(ProcessLookupError):
                os.killpg(group, 0)
    finally:
        for group in groups:
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(group, signal.SIGKILL)
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(process.pid, signal.SIGKILL)
        process.communicate()


def test_heaviest_ready_checks_start_first(tmp_path: Path) -> None:
    started: list[str] = []

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        started.append(argv[0])
        return Outcome(0, "")

    plan = [
        Invocation(name, "test", (name,), weight=weight)
        for name, weight in (("light", 1), ("heavy", 8), ("e2e", 4))
    ]
    results = list(run_checks(plan, runner, tmp_path, jobs=2))
    assert started == ["heavy", "e2e", "light"]
    assert [result.name for result in results] == ["light", "heavy", "e2e"]
    assert results[0].started_ms >= results[2].started_ms >= results[1].started_ms


def test_ledger_starts_short_checks_then_longest_first(
    tmp_path: Path,
) -> None:
    started: list[str] = []

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        return Outcome(0, "")

    def record(invocation: Invocation, started_ms: int, order: int) -> None:
        started.append(invocation.name)

    plan = [
        Invocation(name, "test", (name,), weight=weight)
        for name, weight in (
            ("unknown", 4),
            ("vitest", 1),
            ("pytest_cli", 8),
            ("e2e", 8),
            ("ruff", 1),
            ("mypy", 2),
            ("slow_known", 2),
        )
    ]
    expected = {
        "ruff": 5.0,
        "mypy": 90.0,
        "vitest": 419.0,
        "pytest_cli": 1200.0,
        "e2e": 1500.0,
        "slow_known": 300.0,
    }
    outcomes = list(
        completed_checks(
            plan, runner, tmp_path, jobs=1, on_start=record, expected_seconds=expected
        )
    )
    assert len(outcomes) == len(plan)
    assert started == [
        "mypy",
        "ruff",
        "e2e",
        "pytest_cli",
        "vitest",
        "slow_known",
        "unknown",
    ]


def test_ledger_starts_a_weight_one_long_check_beside_weight_eight_suites(
    tmp_path: Path,
) -> None:
    started: list[str] = []
    two_running = Event()

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        assert two_running.wait(10)
        return Outcome(0, "")

    def record(invocation: Invocation, started_ms: int, order: int) -> None:
        started.append(invocation.name)
        if len(started) == 2:
            two_running.set()

    plan = [
        Invocation(name, "test", (name,), weight=weight)
        for name, weight in (("suite_a", 8), ("suite_b", 8), ("vitest", 1))
    ]
    expected = {"vitest": 419.0, "suite_a": 400.0, "suite_b": 300.0}
    results = list(
        completed_checks(
            plan,
            runner,
            tmp_path,
            jobs=16,
            on_start=record,
            expected_seconds=expected,
        )
    )
    assert all(result.passed for _, result in results)
    assert started[:2] == ["vitest", "suite_a"]


def _started_with_expected(
    tmp_path: Path,
    plan: list[Invocation],
    expected: dict[str, float],
    jobs: int,
    gate: Event | None = None,
    opens_at: int = 0,
    waits: str = "",
) -> list[str]:
    started: list[str] = []

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        if gate is not None and argv[0] == waits:
            assert gate.wait(10)
        return Outcome(0, "")

    def record(invocation: Invocation, started_ms: int, order: int) -> None:
        started.append(invocation.name)
        if gate is not None and len(started) == opens_at:
            gate.set()

    results = list(
        completed_checks(
            plan,
            runner,
            tmp_path,
            jobs=jobs,
            on_start=record,
            expected_seconds=expected,
        )
    )
    assert all(result.passed for _, result in results)
    return started


def test_a_long_check_that_fits_the_free_slots_waits_behind_the_held_head(
    tmp_path: Path,
) -> None:
    first = "test_images"
    plan = [
        Invocation(name, "test", (name,), weight=weight)
        for name, weight in (("short", 1), ("long_four", 4), ("suite", 8), (first, 4))
    ]
    expected = {"short": 5.0, "long_four": 1600.0, "suite": 2000.0, first: 1500.0}
    started = _started_with_expected(tmp_path, plan, expected, jobs=8)
    assert started == [first, "short", "suite", "long_four"]


def test_a_check_heavier_than_the_budget_holds_every_running_slot(
    tmp_path: Path,
) -> None:
    plan = [
        Invocation(name, "test", (name,), weight=weight)
        for name, weight in (("test_images", 4), ("heavy", 8), ("small", 2))
    ]
    expected = {"test_images": 500.0, "heavy": 900.0, "small": 300.0}
    started = _started_with_expected(tmp_path, plan, expected, jobs=6)
    assert started == ["test_images", "small", "heavy"]


def test_a_check_backfills_beside_the_hold_only_when_it_ends_in_time(
    tmp_path: Path,
) -> None:
    plan = [
        Invocation(name, "test", (name,), weight=weight)
        for name, weight in (
            ("test_images", 8),
            ("suite", 8),
            ("too_long", 4),
            ("fits_in_time", 4),
        )
    ]
    expected = {
        "test_images": 1500.0,
        "suite": 2000.0,
        "too_long": 2000.0,
        "fits_in_time": 1400.0,
    }
    started = _started_with_expected(
        tmp_path, plan, expected, jobs=12, gate=Event(), opens_at=2, waits="test_images"
    )
    assert started[:2] == ["test_images", "fits_in_time"]
    assert set(started[2:]) == {"suite", "too_long"}


def test_a_check_without_an_expected_duration_does_not_backfill_past_the_hold(
    tmp_path: Path,
) -> None:
    plan = [
        Invocation(name, "test", (name,), weight=weight)
        for name, weight in (("test_images", 8), ("suite", 8), ("unknown", 4))
    ]
    expected = {"test_images": 1500.0, "suite": 2000.0}
    started = _started_with_expected(tmp_path, plan, expected, jobs=12)
    assert started == ["test_images", "suite", "unknown"]


def test_a_short_weight_one_check_starts_beside_a_suite_while_the_other_suite_waits(
    tmp_path: Path,
) -> None:
    plan = [
        Invocation(name, "test", (name,), weight=weight)
        for name, weight in (
            ("short", 1),
            ("suite_a", 8),
            ("suite_b", 8),
            ("vitest_web", 1),
        )
    ]
    expected = {"short": 5.0, "suite_a": 900.0, "suite_b": 800.0, "vitest_web": 300.0}
    started = _started_with_expected(
        tmp_path, plan, expected, jobs=10, gate=Event(), opens_at=3, waits="suite_a"
    )
    assert started == ["short", "suite_a", "vitest_web", "suite_b"]


def test_weights_limit_occupied_slots_and_oversized_checks_run_alone(
    tmp_path: Path,
) -> None:
    active = 0
    lock = Lock()
    together = Barrier(2, timeout=10)

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        nonlocal active
        weight = int(argv[0])
        with lock:
            active += weight
            assert active <= 4 or active == weight == 8
        if weight < 8:
            together.wait()
        with lock:
            active -= weight
        return Outcome(0, "")

    plan = [Invocation(str(w), "test", (str(w),), weight=w) for w in (1, 3, 8)]
    assert all(result.passed for result in run_checks(plan, runner, tmp_path, jobs=4))


@pytest.mark.parametrize("real_process", [False, True])
def test_deadline_fails_with_measured_seconds_and_kills_children(
    tmp_path: Path, real_process: bool
) -> None:
    from metrics_book.checks.runner import subprocess_runner

    marker = tmp_path / "child"
    child = (
        "import os, subprocess, sys; from pathlib import Path; "
        "Path(sys.argv[1]).write_text(str(os.getpid())); "
        "subprocess.run(['sleep', '3600'], check=True)"
    )

    def fake_runner(argv: Sequence[str], cwd: Path) -> Outcome:
        time.sleep(0.2)  # The elapsed time itself is the subject of this test.
        return Outcome(0, "finished too late")

    invocation = Invocation(
        "sleeping",
        "test",
        (sys.executable, "-c", child, str(marker)),
        deadline_seconds=0.1 if not real_process else 3,
    )
    plan = [invocation]
    if real_process:
        plan.append(
            Invocation(
                "peer", "test", (sys.executable, "-c", "import time; time.sleep(0.7)")
            )
        )
    results = list(
        run_checks(
            plan, subprocess_runner if real_process else fake_runner, tmp_path, jobs=2
        )
    )
    result = results[0]
    assert all(each.passed for each in results[1:])
    assert not result.passed
    assert result.findings[0]["code"] == "check.deadline"
    measured = result.findings[0]["value"]
    rule = result.findings[0]["rule"]
    assert isinstance(measured, (int, float))
    assert measured >= invocation.deadline_seconds
    assert isinstance(rule, str) and "seconds" in rule
    assert "check.deadline" in result.output_tail
    if real_process:
        group = int(marker.read_text())
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            try:
                os.killpg(group, 0)
            except ProcessLookupError:
                break
            except PermissionError:
                pass  # Permission does not prove the group has disappeared.
            time.sleep(0.1)
        else:
            pytest.fail(f"process group {group} survived its deadline")


@pytest.mark.parametrize("value", ["1801", "0", "-1", "bad", "nan"])
def test_invalid_deadline_is_a_structured_usage_refusal(
    repository: object, value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", value)
    result = CliRunner().invoke(app, ["check", "--json"])
    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 2
    assert refusal["code"] == "usage"
    assert refusal["field"] == "MB_CHECK_DEADLINE_SECONDS"
    assert refusal["value"] == value
    assert refusal["rule"] and refusal["suggestion"]


@pytest.mark.parametrize(
    "suite,name,default",
    [
        ("runner", "pytest stack/runner: jobs", 8),
        ("cli", "pytest apps/cli: check", 8),
        ("cli_agent_evals", "pytest_agent_evals: tasks", 8),
        ("monitoring", "monitoring_tests", 4),
        ("api", "vitest apps/api: services", 8),
        ("e2e", "e2e test_own_source", 8),
        ("stack", "stack_tests: images", 4),
    ],
)
@pytest.mark.parametrize("workers", [None, 2])
def test_suite_workers_set_arguments_and_slot_weight(
    suite: str,
    name: str,
    default: int,
    workers: int | None,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_TEST_ROTATION", "all")
    monkeypatch.chdir(repo_root)
    variable = f"MB_TEST_WORKERS_{suite.upper()}"
    if workers is None:
        monkeypatch.delenv(variable, raising=False)
    else:
        monkeypatch.setenv(variable, str(workers))
    paths = [
        Path("stack/runner/pyproject.toml"),
        Path("apps/cli/pyproject.toml"),
        Path("apps/api/package.json"),
        Path("stack/monitoring/tests/test_rules.py"),
        Path("stack/compose.yml"),
    ]
    plan = [
        invocation
        for check in checks_for(paths, all=True)
        for invocation in invocations(check, paths)
    ]
    plan.extend(e2e_checks(Path(__file__).resolve().parents[4], {}, 16)[0])
    invocation = next(each for each in plan if each.name == name)
    expected = default if workers is None else workers
    assert invocation.weight == expected
    flag = "--maxWorkers" if suite == "api" else "-n"
    assert invocation.argv[invocation.argv.index(flag) + 1] == str(expected)
    if suite != "api":
        assert invocation.argv[invocation.argv.index("--dist") + 1] == "loadgroup"


def test_default_budget_falls_back_to_host(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.runner import SLOT_HOST_MIB, default_budget

    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.delenv("MB_CHECK_CPUS", raising=False)
    budget = default_budget()
    cpus = usable_cpus()[0]
    assert budget.engine_memory_mib is None and budget.cpus == cpus
    assert budget.slots == max(1, min(cpus, budget.host_memory_mib // SLOT_HOST_MIB))


def test_default_budget_reads_the_docker_engine(
    subprocess: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.runner import default_budget

    info = subprocess.run(
        ["docker", "info", "--format", "{{.NCPU}} {{.MemTotal}}"],
        capture_output=True,
        text=True,
        check=True,
    )
    cpus, memory = (int(value) for value in info.stdout.split())
    monkeypatch.delenv("MB_CHECK_CPUS", raising=False)
    budget = default_budget()
    host_cpus = usable_cpus()[0]
    assert budget.cpus == min(cpus, host_cpus)
    assert budget.engine_memory_mib == memory // 2**20
    assert 1 <= budget.slots <= cpus


GIB = 1024


@pytest.mark.parametrize(
    ("cpus", "host", "engine_memory", "engine", "slots", "limited_by"),
    [
        # The 22 Nov Mac: 16 engine CPUs, 64 GiB host, a 39 GiB Docker VM.
        (16, 64 * GIB, 39 * GIB, "vm", 16, "cpus"),
        # A 16 GiB laptop with a 12 GiB VM: host workers get 4 GiB.
        (10, 16 * GIB, 12 * GIB, "vm", 2, "host_memory_mib"),
        # A small VM on a large host.
        (16, 128 * GIB, 6 * GIB, "vm", 3, "engine_memory_mib"),
        # Linux: workers and containers share the host's memory.
        (32, 32 * GIB, 32 * GIB, "shared", 9, "host_memory_mib"),
        # A remote engine larger than the host takes nothing from it.
        (16, 64 * GIB, 256 * GIB, "separate", 16, "cpus"),
        # No engine answers: the host is the whole machine.
        (8, 64 * GIB, None, "none", 8, "cpus"),
        # Never below one slot.
        (4, 1 * GIB, 1 * GIB, "vm", 1, "host_memory_mib"),
    ],
)
def test_the_budget_fits_cpus_and_memory(
    cpus: int,
    host: int,
    engine_memory: int | None,
    engine: Engine,
    slots: int,
    limited_by: str,
) -> None:
    from metrics_book.checks.runner import budget_for

    budget = budget_for(cpus, host, engine_memory, engine=engine)
    assert (budget.slots, budget.limited_by) == (slots, limited_by)


@pytest.mark.parametrize(
    ("answer", "exit_code", "engine_cpus", "engine_memory_mib"),
    [
        ("16 41986240512\n", 0, 16, 40041),
        # More engine CPUs than any host here: the host's count wins.
        ("4096 41986240512\n", 0, 4096, 40041),
        ("WARNING: No swap limit support\n16 41986240512\n", 0, 16, 40041),
        ("16 0\n", 0, 16, None),
        ("0 0\n", 0, None, None),
        ("16 41986240512\n", 1, None, None),
        ("not numbers\n", 0, None, None),
    ],
)
def test_default_budget_reads_what_the_engine_answers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    answer: str,
    exit_code: int,
    engine_cpus: int | None,
    engine_memory_mib: int | None,
) -> None:
    from metrics_book.checks.runner import default_budget

    docker = tmp_path / "docker"
    docker.write_text(f"#!/bin/sh\nprintf '{answer}'\nexit {exit_code}\n")
    docker.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("MB_CHECK_CPUS", raising=False)
    budget = default_budget()
    host_cpus = usable_cpus()[0]
    expected = host_cpus if engine_cpus is None else min(engine_cpus, host_cpus)
    assert budget.cpus == expected
    assert budget.engine_memory_mib == engine_memory_mib
    if engine_memory_mib is None:
        assert budget.engine == "none"


def test_a_remote_engine_takes_no_host_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.runner import SLOT_HOST_MIB, default_budget

    docker = tmp_path / "docker"
    # 60 GiB: smaller than a 64 GiB host, so only DOCKER_HOST marks it remote.
    docker.write_text("#!/bin/sh\necho '16 64424509440'\n")
    docker.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("DOCKER_HOST", "ssh://builder.example")
    budget = default_budget()
    assert budget.engine == "separate"
    assert budget.slots == min(budget.cpus, budget.host_memory_mib // SLOT_HOST_MIB, 30)


@pytest.mark.parametrize(
    ("budget", "override", "workers", "light"),
    [
        (3, None, 1, False),
        (16, None, 8, False),
        (12, None, 6, False),
        (2, "8", 8, False),
        (2, None, 1, True),
    ],
)
def test_suite_workers_fit_the_budget(
    monkeypatch: pytest.MonkeyPatch,
    budget: int,
    override: str | None,
    workers: int,
    light: bool,
) -> None:
    from metrics_book.checks.registry import suite_invocation

    if override is None:
        monkeypatch.delenv("MB_TEST_WORKERS_CLI", raising=False)
    else:
        monkeypatch.setenv("MB_TEST_WORKERS_CLI", override)
    suite = Invocation("pytest apps/cli", "cli", ("uv", "run", "pytest", "apps/cli"))
    if light:
        # The light set renames each suite "light <name>".
        suite = replace(suite, name=f"light {suite.name}")
    fitted = suite_invocation(suite, budget)
    assert fitted.argv[fitted.argv.index("-n") + 1] == str(workers)
    assert fitted.weight == workers


def test_a_small_default_budget_starts_no_more_suite_workers_than_slots(
    repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An explicit --jobs is covered by test_json_names_what_chose_the_default_budget
    and the worker arithmetic by test_suite_workers_fit_the_budget. Only the two
    suites are planned; test_registered_checks_declare_their_shared_resources
    covers selecting them among every registered check."""
    from metrics_book.checks import test_images
    from metrics_book.checks.runner import budget_for
    from metrics_book.commands import check

    for suite in ("CLI", "API", "STACK"):
        monkeypatch.delenv(f"MB_TEST_WORKERS_{suite}", raising=False)
    small = budget_for(2, 64 * GIB, None, engine="none")
    monkeypatch.setattr(check, "default_budget", lambda: small)
    # A dry run still names each check's cache key, which includes the image
    # tags (#200); the tag's value does not matter to the worker counts.
    monkeypatch.setattr(test_images, "image_tag", lambda *args: "image-tag")
    monkeypatch.chdir(repo_root)
    suite_files = [Path("apps/cli/pyproject.toml"), Path("apps/api/package.json")]
    suites = [
        each
        for each in checks_for(suite_files, all=False)
        if each.name in {"pytest", "vitest"}
    ]
    monkeypatch.setattr(check, "checks_for", lambda paths, all: suites)
    arguments = ["check", "--all", "--dry-run", "--json"]
    result = CliRunner().invoke(app, arguments)
    planned = {
        each["name"]: each["argv"] for each in json.loads(result.stdout)["planned"]
    }
    cli, api = planned["pytest apps/cli: check"], planned["vitest apps/api: services"]
    workers = "1"
    assert cli[cli.index("-n") + 1] == workers
    assert api[api.index("--maxWorkers") + 1] == workers


@pytest.mark.parametrize("jobs", [None, "4"])
def test_json_names_what_chose_the_default_budget(
    repository: object, monkeypatch: pytest.MonkeyPatch, jobs: str | None
) -> None:
    from metrics_book.checks.runner import budget_for
    from metrics_book.commands import check

    chosen = budget_for(16, 64 * GIB, 39 * GIB, engine="vm")
    monkeypatch.setattr(check, "default_budget", lambda: chosen)
    arguments = ["check", "--json", *(("--jobs", jobs) if jobs else ())]
    details = json.loads(CliRunner().invoke(app, arguments).stdout)
    if jobs:
        assert details["budget"] == 4 and "budget_basis" not in details
    else:
        assert details["budget"] == 16
        assert details["budget_basis"]["limited_by"] == "cpus"
        assert details["budget_basis"]["engine_memory_mib"] == 39 * GIB


def test_e2e_inherits_the_warning_sweep_unchanged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.runner import subprocess_runner

    monkeypatch.setenv("MB_WARNING_SWEEP", "full")
    invocation = Invocation(
        "e2e",
        "stack",
        (sys.executable, "-c", "import os; print(os.environ['MB_WARNING_SWEEP'])"),
    )
    (result,) = run_checks([invocation], subprocess_runner, tmp_path)
    assert result.passed and result.output_tail == "full"


def test_subprocesses_share_the_invocations_remaining_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks import runner as checks_runner

    clock = 100.0
    timeouts: list[float] = []
    communicate = subprocess.Popen.communicate

    def observe(
        self: subprocess.Popen[str],
        input: str | None = None,
        timeout: float | None = None,
    ) -> tuple[str, str]:
        assert timeout is not None
        timeouts.append(timeout)
        return communicate(self, input=input, timeout=timeout)

    monkeypatch.setattr(time, "perf_counter", lambda: clock)
    monkeypatch.setattr(subprocess.Popen, "communicate", observe)

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        nonlocal clock
        first = checks_runner.subprocess_runner(
            (sys.executable, "-c", "print('first finished')"), cwd
        )
        assert first.exit_code == 0 and first.output.strip() == "first finished"
        clock += 29.8
        return checks_runner.subprocess_runner(argv, cwd)

    invocation = Invocation(
        "two_children",
        "test",
        (sys.executable, "-c", "import time; time.sleep(120)"),
        deadline_seconds=30,
    )
    (result,) = run_checks([invocation], runner, tmp_path)
    assert not result.passed
    assert result.findings[0]["code"] == "check.deadline"
    assert timeouts == pytest.approx([30, 0.2, checks_runner.STOP_GRACE_SECONDS])


def test_deadline_returns_when_an_escaped_descendant_holds_the_pipes(
    tmp_path: Path,
) -> None:
    marker = tmp_path / "escaped"
    escaped = (
        "import os, time; from pathlib import Path; "
        "Path('escaped').write_text(str(os.getpid())); time.sleep(300)"
    )
    leader = (
        "import subprocess, sys, time; "
        f"subprocess.Popen([sys.executable, '-c', {escaped!r}], "
        "start_new_session=True); "
        "print('before deadline', flush=True); time.sleep(300)"
    )
    program = f"""
import json, sys
from pathlib import Path
from metrics_book.checks import runner as checks_runner
from metrics_book.checks.registry import Invocation
from metrics_book.checks.runner import run_checks, subprocess_runner
# A short grace still proves the run returns while the descendant holds the pipes.
checks_runner.STOP_GRACE_SECONDS = 0.5
invocation = Invocation('escaped', 'test', (sys.executable, '-c', {leader!r}),
                        deadline_seconds=3)
result, = run_checks([invocation], subprocess_runner, Path.cwd())
print(json.dumps({{'passed': result.passed, 'output': result.output_tail}}))
"""
    try:
        result = subprocess.run(
            [sys.executable, "-c", program],
            cwd=tmp_path,
            check=False,
            capture_output=True,
            text=True,
            timeout=120,
        )
        assert result.returncode == 0, result.stderr
        document = json.loads(result.stdout)
        assert not document["passed"]
        assert "check.deadline" in document["output"]
        assert "before deadline" in document["output"]
    finally:
        if marker.exists():
            with suppress(ProcessLookupError):
                os.killpg(int(marker.read_text()), signal.SIGKILL)


@pytest.mark.parametrize("deadline", [False, True])
def test_grader_distinguishes_deadline_kills_from_memory_failures(
    tmp_path: Path, deadline: bool
) -> None:
    program = """
import sys
from metrics_book.checks import registry
from metrics_book.agent_evals.grading import check_phase
registry.load_checks()
registry._checks[:] = [registry.Check('ruff_check', 'test',
    (sys.executable, '-c', sys.argv[1]), lambda path: True, required=True)]
check_phase(False)
"""
    child = (
        "import time; time.sleep(60)"
        if deadline
        else "import os, signal; os.kill(os.getpid(), signal.SIGKILL)"
    )
    result = subprocess.run(
        [sys.executable, "-c", program, child],
        check=False,
        capture_output=True,
        text=True,
        timeout=10,
        env={**os.environ, "MB_CHECK_DEADLINE_SECONDS": "0.5"},
    )
    assert result.returncode == (1 if deadline else 137), result.stderr
    if deadline:
        assert json.loads(result.stdout)["checks"][0]["code"] == "check.deadline"


def test_jobs_help_names_the_dynamic_default() -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])
    document = json.loads(result.stdout)
    command = next(each for each in document["commands"] if each["name"] == "check")
    option = next(
        option for option in command["options"] if "--jobs" in option["names"]
    )
    assert option["default"] is None
    assert "usable CPU" in option["help"] and "memory" in option["help"]


def test_each_result_carries_the_position_its_check_started_in(tmp_path: Path) -> None:
    order: list[str] = []

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        order.append(argv[0])
        return Outcome(0, "")

    planned = [
        Invocation("light", "test", ("light",)),
        Invocation("other", "test", ("other",)),
        Invocation("heavy", "test", ("heavy",), weight=4),
        Invocation("e2e", "stack", ("e2e",), weight=2),
    ]
    results = list(run_checks(planned, runner, tmp_path, jobs=1))
    assert [result.name for result in results] == ["light", "other", "heavy", "e2e"]
    assert order == ["heavy", "e2e", "light", "other"]
    assert sorted(results, key=lambda result: result.start_order) == [
        results[2],
        results[3],
        results[0],
        results[1],
    ]


def test_monitoring_inventory_runs_in_the_ordinary_monitoring_suite() -> None:
    changed = [Path("stack/monitoring/host_metrics.py")]
    planned = {
        invocation.name: invocation
        for check in checks_for(changed, all=True)
        for invocation in invocations(check, changed)
    }
    main = planned["monitoring_tests"]
    assert "-m" not in main.argv
    assert "stack/monitoring/tests" in main.argv


def test_restore_security_runs_unfiltered_in_the_recovery_shard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MB_TEST_WORKERS_RUNNER", raising=False)
    changed = [Path("stack/runner/src/metrics_book_runner/restore.py")]
    planned = {
        invocation.name: invocation
        for check in checks_for(changed, all=False)
        for invocation in invocations(check, changed)
    }
    # The restore security tests are the recovery shard's; a marker filter added
    # there would skip them, and the lanes shard no longer runs them.
    recovery = planned["pytest stack/runner: recovery"]
    assert "-m" not in recovery.argv
    assert recovery.argv[5:9] == ("-n", "8", "--dist", "loadgroup")
    assert "stack/runner/tests/restore_delivery_security_test.py" in recovery.argv
    assert "stack/runner/tests/jobs/restore_test_security_test.py" in recovery.argv
    assert (
        "stack/runner/tests/jobs/restore_page_previews_security_test.py"
        in recovery.argv
    )


def test_stopping_a_group_of_only_zombies_does_not_end_the_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # macOS answers killpg with EPERM once a group holds only zombies.
    from metrics_book.checks import runner

    child = subprocess.Popen(["true"], start_new_session=True, text=True)
    child.wait()
    signals: list[int] = []

    def refused(group: int, sig: int) -> None:
        signals.append(sig)
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(os, "killpg", refused)
    groups = runner._ProcessGroups()
    groups.running.add(child)
    groups.stop()
    assert signals == [signal.SIGTERM, signal.SIGKILL]
