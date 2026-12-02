import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import defusedxml.ElementTree
import pytest

from metrics_book.checks import runner
from metrics_book.checks.registry import Invocation
from metrics_book.checks.runner import (
    CheckResult,
    completed_checks,
    run_checks,
    subprocess_runner,
)

SUITE = """
import time
from pathlib import Path

def test_one():
    pass

def test_two():
    pass

def test_last_waits():
    Path("ready").touch()
    time.sleep(120)
"""


# Session finish waits, so a second TERM arrives while junit is still unwritten.
SLOW_FINISH = """
import time
from pathlib import Path
import pytest

@pytest.hookimpl(tryfirst=True)
def pytest_sessionfinish():
    Path("finishing").touch()
    time.sleep(2)
"""


def suite(folder: Path, *, slow_finish: bool = False) -> Path:
    (folder / "pytest.ini").write_text("[pytest]\n")
    if slow_finish:
        (folder / "conftest.py").write_text(SLOW_FINISH)
    tests = folder / "test_suite.py"
    tests.write_text(SUITE)
    return tests


def wait_for(
    path: Path, process: subprocess.Popen[bytes] | subprocess.Popen[str]
) -> None:
    deadline = time.monotonic() + 60
    while not path.exists():
        assert process.poll() is None
        assert time.monotonic() < deadline
        time.sleep(0.05)


def cases(report: Path) -> list[tuple[str, list[str]]]:
    # A missing name sorts first as "".
    return sorted(
        (case.get("name", ""), [child.tag for child in case])
        for case in defusedxml.ElementTree.parse(report).getroot().iter("testcase")
    )


def test_a_stopped_run_terms_pytest_so_its_junit_keeps_what_passed(
    tmp_path: Path,
) -> None:
    published = tmp_path / "published.xml"
    tests = suite(tmp_path)
    argv = (sys.executable, "-m", "pytest", "-p", "metrics_book.checks.pytest_term")
    invocation = Invocation(
        "suite",
        "checks",
        (*argv, "-p", "no:randomly", "-p", "no:cacheprovider", str(tests)),
        junit_xml=str(published),
    )

    def stop_when_ready() -> None:
        deadline = time.monotonic() + 60
        while not (tmp_path / "ready").exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        os.kill(os.getpid(), signal.SIGTERM)

    finished: list[tuple[CheckResult, bool]] = []
    stopper = threading.Thread(target=stop_when_ready)
    stopper.start()
    started = time.monotonic()
    try:
        with pytest.raises(KeyboardInterrupt):
            list(
                completed_checks(
                    [invocation],
                    subprocess_runner,
                    tmp_path,
                    on_finish=lambda *each: finished.append(each),
                )
            )
    finally:
        stopper.join()
    assert (tmp_path / "ready").exists()
    elapsed = time.monotonic() - started
    assert elapsed < 60
    assert cases(published) == [
        ("interrupted", ["error"]),
        ("test_one", []),
        ("test_two", []),
    ]
    (suite_element,) = (
        defusedxml.ElementTree.parse(published).getroot().iter("testsuite")
    )
    assert (suite_element.get("tests"), suite_element.get("errors")) == ("3", "1")
    ((result, stopped),) = finished
    assert stopped and not result.passed
    assert [(each["code"], each["what"], each["line"]) for each in result.findings] == [
        ("test_interrupted", "test_suite.py::test_last_waits", 11)
    ]
    # The seconds the interrupted test ran, so a stopped suite's partial time
    # per test survives in the progress file even when no report is written.
    ran = result.findings[0]["value"]
    assert isinstance(ran, float)
    assert 0 < ran <= elapsed


def test_a_deadline_terms_the_check_before_it_kills(tmp_path: Path) -> None:
    program = (
        "import signal, sys, time; from pathlib import Path\n"
        "def stop(*_): Path('termed').touch(); sys.exit(0)\n"
        "signal.signal(signal.SIGTERM, stop)\n"
        "time.sleep(120)\n"
    )
    invocation = Invocation(
        "polite", "checks", (sys.executable, "-c", program), deadline_seconds=5
    )
    started = time.monotonic()
    (result,) = run_checks([invocation], subprocess_runner, tmp_path)
    assert time.monotonic() - started < 5 + runner.STOP_GRACE_SECONDS
    assert (tmp_path / "termed").exists()
    assert result.exit_code == 0
    assert result.findings[-1]["code"] == "check.deadline"
    assert not result.passed


def test_a_check_that_ignores_term_is_killed_after_the_grace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(runner, "STOP_GRACE_SECONDS", 0.5)
    program = (
        "import signal, time; from pathlib import Path\n"
        "signal.signal(signal.SIGTERM, lambda *_: Path('termed').touch())\n"
        "time.sleep(120)\n"
    )
    invocation = Invocation(
        "stubborn", "checks", (sys.executable, "-c", program), deadline_seconds=5
    )
    started = time.monotonic()
    (result,) = run_checks([invocation], subprocess_runner, tmp_path)
    assert time.monotonic() - started < 30
    assert (tmp_path / "termed").exists()
    assert result.exit_code == -signal.SIGKILL
    assert result.findings[-1]["code"] == "check.deadline"


def test_pytest_writes_junit_on_term_and_ignores_a_second_term(tmp_path: Path) -> None:
    report = tmp_path / "report.xml"
    tests = suite(tmp_path, slow_finish=True)
    process = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "pytest",
            "-p",
            "metrics_book.checks.pytest_term",
            "-p",
            "no:randomly",
            "-p",
            "no:cacheprovider",
            f"--junitxml={report}",
            str(tests),
        ],
        cwd=tmp_path,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    try:
        wait_for(tmp_path / "ready", process)
        os.killpg(process.pid, signal.SIGTERM)
        wait_for(tmp_path / "finishing", process)
        os.killpg(process.pid, signal.SIGTERM)
        assert process.wait(timeout=30) == pytest.ExitCode.INTERRUPTED
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
    assert cases(report) == [
        ("", []),
        ("test_one", []),
        ("test_two", []),
    ]


def test_a_crashed_xdist_worker_test_is_not_named_as_interrupted(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from metrics_book.checks import pytest_term

    monkeypatch.setattr(pytest_term, "_running", {})
    monkeypatch.setattr(pytest_term, "_terminated", threading.Event())
    for nodeid in ("test_a.py::crashed", "test_a.py::running"):
        pytest_term.pytest_runtest_logstart(nodeid, ("test_a.py", 3, nodeid))
    # xdist reports a crashed worker's test this way, with no logfinish.
    crash = SimpleNamespace(nodeid="test_a.py::crashed", when="???")
    pytest_term.pytest_runtest_logreport(cast(pytest.TestReport, crash))
    pytest_term._terminated.set()
    pytest_term.pytest_keyboard_interrupt()
    printed = [
        json.loads(line) for line in capsys.readouterr().out.splitlines() if line
    ]
    assert [(each["what"], each["line"]) for each in printed] == [
        ("test_a.py::running", 4)
    ]


def test_interrupted_tests_are_named_when_a_session_finish_hook_fails(
    tmp_path: Path,
) -> None:
    tests = suite(tmp_path)
    (tmp_path / "conftest.py").write_text(
        "def pytest_sessionfinish():\n    raise RuntimeError('cleanup failed')\n"
    )
    process = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "pytest",
            "-p",
            "metrics_book.checks.pytest_term",
            "-p",
            "no:randomly",
            "-p",
            "no:cacheprovider",
            f"--junitxml={tmp_path / 'report.xml'}",
            str(tests),
        ],
        cwd=tmp_path,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        start_new_session=True,
    )
    try:
        wait_for(tmp_path / "ready", process)
        os.killpg(process.pid, signal.SIGTERM)
        output, _ = process.communicate(timeout=30)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
    named = [
        json.loads(line)["what"]
        for line in output.splitlines()
        if line.startswith("{") and "test_interrupted" in line
    ]
    assert named == ["test_suite.py::test_last_waits"]
