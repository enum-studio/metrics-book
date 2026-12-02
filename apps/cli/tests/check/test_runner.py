import sys
import time
from collections.abc import Sequence
from dataclasses import MISSING, fields
from pathlib import Path
from types import SimpleNamespace

import pytest
from cli_support import FakeRunner

from metrics_book.checks import runner as checks_runner
from metrics_book.checks.registry import Invocation, checks_for, invocations
from metrics_book.checks.runner import (
    CheckResult,
    Outcome,
    completed_checks,
    run_checks,
    subprocess_runner,
)
from metrics_book.dev import test_resources


def test_each_invocation_becomes_a_result_with_its_outcome_and_a_duration(
    fake_runner: FakeRunner,
) -> None:
    fake_runner.failing.add("mypy")
    planned = [
        Invocation("ruff_check", "python", ("uv", "run", "ruff", "check", "a.py")),
        Invocation("mypy apps/cli", "python", ("uv", "run", "mypy", "apps/cli/src")),
    ]

    results = list(run_checks(planned, fake_runner, Path("/work")))

    assert [(r.name, r.area, r.passed) for r in results] == [
        ("ruff_check", "python", True),
        ("mypy apps/cli", "python", False),
    ]
    assert all(isinstance(r.duration_ms, int) and r.duration_ms >= 0 for r in results)
    assert results[1].output_tail == "first line\nsecond line"
    assert fake_runner.calls == [list(i.argv) for i in planned]
    assert set(fake_runner.directories) == {Path("/work")}


def test_the_output_tail_keeps_the_last_forty_lines(fake_runner: FakeRunner) -> None:
    fake_runner.failing.add("noisy")
    fake_runner.failure_output = "\n".join(f"line {number}" for number in range(100))

    (result,) = run_checks(
        [Invocation("noisy", "x", ("noisy",))], fake_runner, Path(".")
    )

    lines = result.output_tail.splitlines()
    assert (len(lines), lines[0], lines[-1]) == (40, "line 60", "line 99")


def run_one(argv: tuple[str, ...], exit_code: int, output: str) -> CheckResult:
    (result,) = run_checks(
        [Invocation("check", "x", argv)],
        lambda command, cwd: Outcome(exit_code, output),
        Path("."),
    )
    return result


HISTORY_SCAN = ("gitleaks", "git", "--redact", "--no-banner", "--no-color", ".")


def test_a_history_scan_that_read_no_commits_fails_though_it_exited_0() -> None:
    # What gitleaks prints from a worktree whose history is not mounted.
    output = "fatal: not a git repository\nINF 0 commits scanned.\nINF no leaks found"

    result = run_one(HISTORY_SCAN, 0, output)

    assert not result.passed
    assert "scanned 0 commits" in result.output_tail
    assert "INF 0 commits scanned." in result.output_tail


def test_a_history_scan_that_never_reports_its_commits_fails() -> None:
    result = run_one(HISTORY_SCAN, 0, "INF no leaks found")

    assert not result.passed
    assert "did not report" in result.output_tail


def test_a_history_scan_that_read_commits_passes() -> None:
    result = run_one(HISTORY_SCAN, 0, "INF 212 commits scanned.\nINF no leaks found")

    assert result.passed


def test_a_tree_scan_is_not_judged_by_commits() -> None:
    result = run_one(("gitleaks", "dir", "."), 0, "INF scanned ~1000 bytes")

    assert result.passed


def test_a_package_without_tests_fails_and_says_every_package_needs_tests() -> None:
    result = run_one(
        ("uv", "run", "--frozen", "pytest", "-q", "stack/runner"),
        5,
        "no tests ran in 0.01s",
    )

    assert not result.passed
    assert "every package must have tests" in result.output_tail
    assert "no tests ran in 0.01s" in result.output_tail


def test_other_pytest_failures_keep_pytests_own_output() -> None:
    result = run_one(("uv", "run", "pytest", "apps/cli"), 1, "1 failed")

    assert (result.passed, result.output_tail) == (False, "1 failed")


def ruff_check_command(path: Path) -> tuple[str, ...]:
    (ruff_check,) = [c for c in checks_for([path], all=False) if c.name == "ruff_check"]
    (invocation,) = invocations(ruff_check, [path])
    return invocation.argv


def test_ruff_really_fails_a_dirty_file_and_passes_a_clean_one(
    tmp_path: Path, repo_root: Path
) -> None:
    dirty = tmp_path / "dirty.py"
    dirty.write_text("import os\n")
    clean = tmp_path / "clean.py"
    clean.write_text("import os\n\nprint(os.name)\n")

    failed = subprocess_runner(ruff_check_command(dirty), repo_root)
    passed = subprocess_runner(ruff_check_command(clean), repo_root)

    assert failed.exit_code != 0
    assert "F401" in failed.output
    assert (passed.exit_code, passed.output.strip()) == (0, "All checks passed!")


def test_a_command_that_cannot_start_fails_with_the_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    missing = subprocess_runner(["no-such-command-here"], tmp_path)
    monkeypatch.setenv("PATH", str(tmp_path))
    scanner = subprocess_runner(["trivy", "config", "."], tmp_path)

    assert missing.exit_code != 0
    assert "no-such-command-here: command not found" in missing.output
    assert scanner.exit_code != 0
    assert "trivy requires docker" in scanner.output


def test_exit_code_is_required_and_missing_processes_have_none(tmp_path: Path) -> None:
    (result,) = run_checks(
        [Invocation("missing", "checks", ("no-such-command-here",))],
        subprocess_runner,
        tmp_path,
    )
    assert not result.passed
    assert result.exit_code is None
    field = next(field for field in fields(CheckResult) if field.name == "exit_code")
    assert field.default is MISSING


@pytest.mark.parametrize(
    "ending",
    ["pass", "fail", "killed", "stopped", "stopped_after_pass", "observer_fails"],
)
def test_nested_check_finds_its_checkout_marker_and_waits_after_interruption(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ending: str
) -> None:
    checkout = tmp_path / "checkout"
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(checkout))
    monkeypatch.setenv("PATH", str(tmp_path))
    waits: list[float] = []
    monkeypatch.setattr(
        "metrics_book.checks.runner.time",
        SimpleNamespace(
            perf_counter=time.perf_counter, monotonic=time.monotonic, sleep=waits.append
        ),
    )
    program = (
        "import os,signal,sys\n"
        "from metrics_book.dev.test_resources import resource_labels\n"
        "resource_labels()\n"
        + (
            "os.kill(os.getpid(),signal.SIGKILL)"
            if ending in ("killed", "stopped", "observer_fails")
            else f"sys.exit({int(ending == 'fail')})"
        )
    )
    events: list[str] = []
    cleanup = checks_runner.cleanup_resources

    def recorded_cleanup(checkout: Path, **labels: str) -> tuple[str, ...]:
        events.append("cleanup")
        return cleanup(checkout, **labels)

    monkeypatch.setattr(checks_runner, "cleanup_resources", recorded_cleanup)

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        outcome = subprocess_runner(argv, cwd)
        groups = checks_runner._process_groups.get()
        assert groups is not None
        groups.cancelled = ending != "stopped_after_pass" and ending.startswith(
            ("stopped", "observer")
        )
        return outcome

    def on_finish(result: CheckResult, stopped: bool) -> None:
        events.append("result")
        if ending == "observer_fails":
            raise RuntimeError("progress file unwritable")

    checks = completed_checks(
        [Invocation("nested", "checks", (sys.executable, "-c", program))],
        runner,
        tmp_path,
        on_finish=on_finish,
    )
    deferred = ending in ("stopped", "observer_fails")
    if ending == "observer_fails":
        with pytest.raises(RuntimeError, match="progress file unwritable"):
            list(checks)
        # The cleanup still runs when recording the result fails.
        assert events == ["result", "cleanup"]
        return
    ((_, result),) = checks
    # A stopped check that failed records its result before its cleanup,
    # with no wait for late creation, so both land before a supervisor's KILL.
    assert events == (["result", "cleanup"] if deferred else ["cleanup", "result"])
    assert [each["code"] for each in result.findings[:1]] == [
        "check.docker_cleanup_deferred" if deferred else "check.docker_cleanup"
    ]
    if not deferred:
        assert result.findings[0]["value"] == ("Docker unavailable",)
    assert not result.passed
    assert len(list((checkout / ".metrics_book/state/check-docker").iterdir())) == 1
    assert waits == ([30] if ending == "killed" else [])


@pytest.mark.parametrize("kind", ["container", "network", "volume"])
def test_check_reports_objects_found_by_check_run_label_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(tmp_path))
    monkeypatch.setattr(
        test_resources, "shutil", SimpleNamespace(which=lambda _: "docker")
    )
    markers = tmp_path / ".metrics_book/state/check-docker"

    def inventory(resource: str, *filters: str) -> list[str]:
        run = next(markers.iterdir()).name
        return (
            ["leftover"]
            if resource == kind
            and filters == (f"--filter=label={test_resources.CHECK_RUN}={run}",)
            else []
        )

    monkeypatch.setattr(test_resources, "_listed", inventory)
    monkeypatch.setattr(test_resources, "_listed_with_labels", lambda *_: [])
    program = (
        "from metrics_book.dev.test_resources import resource_labels; resource_labels()"
    )
    (result,) = run_checks(
        [Invocation("nested", "checks", (sys.executable, "-c", program))],
        subprocess_runner,
        tmp_path,
    )
    assert not result.passed
    assert result.findings[0]["code"] == "check.docker_cleanup"
    assert result.findings[0]["value"] == (f"{kind} leftover",)
    assert len(list(markers.iterdir())) == 1


@pytest.mark.parametrize("checkout", [".", "link", "trailing/"])
@pytest.mark.parametrize("inherited", [False, True])
def test_parent_refuses_unresolved_checkout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, checkout: str, inherited: bool
) -> None:
    (tmp_path / "link").symlink_to(tmp_path, target_is_directory=True)
    value = "." if checkout == "." else f"{tmp_path}/{checkout}"
    if inherited:
        monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", value)
    program = "from pathlib import Path; Path('started').touch()"
    invocation = Invocation(
        "checkout",
        "checks",
        (sys.executable, "-c", program),
        environment={} if inherited else {"MB_TEST_DOCKER_CHECKOUT": value},
    )
    (result,) = run_checks([invocation], subprocess_runner, tmp_path)
    assert not result.passed and result.exit_code is None
    assert result.findings[0]["code"] == "check.docker_cleanup"
    assert "absolute and resolved" in result.output_tail
    assert not (tmp_path / "started").exists()
