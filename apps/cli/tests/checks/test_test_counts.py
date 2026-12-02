import io
import json
import re
import sys
from pathlib import Path

import pytest

from metrics_book.checks.registry import Invocation
from metrics_book.checks.report import (
    RunningLine,
    interactive,
    result_check,
    result_entry,
    run_planned,
    summary_table,
    total_tests,
)
from metrics_book.checks.runner import (
    CheckResult,
    TestCounts,
    format_result,
    subprocess_runner,
)
from metrics_book.output import codes

SUITE = (
    "import pytest\n\n"
    "@pytest.fixture\n"
    "def broken_teardown():\n"
    "    yield\n"
    "    raise RuntimeError('teardown')\n\n"
    "def test_passes():\n    pass\n\n"
    "def test_also_passes():\n    pass\n\n"
    "def test_fails():\n    assert False\n\n"
    "def test_errors_in_teardown(broken_teardown):\n    pass\n\n"
    "@pytest.mark.skip(reason='not here')\n"
    "def test_skipped():\n    pass\n"
)


def test_a_test_check_counts_its_tests_from_its_junit_everywhere_it_reports(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = tmp_path / "test_suite.py"
    source.write_text(SUITE)
    progress = tmp_path / "progress" / "progress.jsonl"
    progress.parent.mkdir()
    invocation = Invocation(
        "pytest suite", "test", (sys.executable, "-m", "pytest", "-q", str(source))
    )

    (result,) = run_planned(
        [invocation],
        subprocess_runner,
        tmp_path,
        json_output=True,
        progress=progress,
        run_id="run",
    )

    counts = TestCounts(total=5, passed=2, failed=1, errors=1, skipped=1)
    assert result.test_counts == counts
    assert "  tests: 1 failed, 1 error, 2 passed, 1 skipped" in format_result(result)
    end = capsys.readouterr().err.splitlines()[-1]
    assert re.fullmatch(
        r"\[ *\d+\.\ds\] end pytest suite: failed"
        r" \(1 failed, 1 error, 2 passed, 1 skipped\) after \d+\.\ds(, cpu .+)?",
        end,
    )
    recorded = json.loads(progress.read_text().splitlines()[-1])
    assert recorded["test_counts"] == {
        "total": 5,
        "passed": 2,
        "failed": 1,
        "errors": 1,
        "skipped": 1,
    }
    assert (
        result_entry(result, result_check(result, codes.CHECK_RUN))["test_counts"]
        == (recorded["test_counts"])
    )


def test_a_vitest_check_counts_its_tests_the_same_way(
    tmp_path: Path, repo_root: Path
) -> None:
    (tmp_path / "probe.test.js").write_text(
        "test('passes', () => {});\n"
        "test('also passes', () => {});\n"
        "test('fails', () => { throw new Error('no'); });\n"
        "test.skip('skipped', () => {});\n"
    )
    config = tmp_path / "vitest.config.mjs"
    config.write_text("export default {test: {globals: true}};\n")
    invocation = Invocation(
        "vitest probe",
        "test",
        (
            "node",
            str(repo_root / "apps/api/node_modules/vitest/vitest.mjs"),
            "run",
            "--root",
            str(tmp_path),
            "--config",
            str(config),
        ),
    )

    (result,) = run_planned(
        [invocation],
        subprocess_runner,
        tmp_path,
        json_output=True,
        progress=tmp_path / "progress.jsonl",
        run_id="run",
    )

    assert not result.passed
    assert result.test_counts == TestCounts(
        total=4, passed=2, failed=1, errors=0, skipped=1
    )


def test_a_suite_that_writes_no_junit_and_other_checks_count_no_tests(
    tmp_path: Path,
) -> None:
    progress = tmp_path / "progress.jsonl"
    planned = [
        Invocation(
            "pytest usage", "test", (sys.executable, "-m", "pytest", "--no-such-flag")
        ),
        Invocation("plain", "lint", (sys.executable, "-c", "pass")),
    ]

    usage, plain = run_planned(
        planned,
        subprocess_runner,
        tmp_path,
        json_output=True,
        progress=progress,
        run_id="run",
    )

    assert (usage.test_counts, plain.test_counts) == (None, None)
    assert "test_counts" not in result_entry(
        plain, result_check(plain, codes.CHECK_RUN)
    )
    assert "tests:" not in format_result(plain)


def check(name: str, ok: bool, seconds: float, **counts: int) -> CheckResult:
    return CheckResult(
        name,
        "test",
        ok,
        round(seconds * 1000),
        "",
        0 if ok else 1,
        test_counts=TestCounts(sum(counts.values()), **counts) if counts else None,
    )


def test_the_summary_table_shows_every_check_and_adds_up_the_run() -> None:
    results = [
        check("ruff_check", True, 0.4),
        check(
            "pytest stack/runner",
            True,
            96.1,
            passed=1412,
            failed=0,
            errors=0,
            skipped=3,
        ),
        check("vitest api", False, 41.0, passed=1004, failed=2, errors=1, skipped=0),
    ]

    table = summary_table(results, ["mypy apps/cli"], 344_000)

    assert table.splitlines() == [
        "check                status   passed  failed  errors  skipped   time",
        "ruff_check           pass          -       -       -        -   0.4s",
        "pytest stack/runner  pass      1,412       0       0        3  96.1s",
        "vitest api           FAIL      1,004       2       1        0  41.0s",
        "mypy apps/cli        not run",
        "4 checks: 2 passed, 1 failed, 1 not run;"
        " tests: 2 failed, 1 error, 2,416 passed, 3 skipped; 344.0s",
    ]
    assert total_tests(results) == TestCounts(2422, 2416, 2, 1, 3)
    assert total_tests(results[:1]) is None


class Terminal(io.StringIO):
    def isatty(self) -> bool:
        return True


def test_a_terminal_gets_one_redrawn_running_line_under_the_results(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TERM", "xterm-256color")
    terminal = Terminal()
    assert interactive(terminal)
    running = RunningLine(terminal, 2, 0.0)
    started, finished = running.observe(None, None)

    started(Invocation("pytest apps/cli", "test", ("pytest",)), 0, 0)
    running.echo("pytest apps/cli: pass  test  1.0s")
    finished(check("pytest apps/cli", True, 1.0), False)
    running.close()

    written = terminal.getvalue()
    assert "\r\x1b[2Krunning 1, done 0 of 2, " in written
    assert ": pytest apps/cli 0s" in written
    assert "\r\x1b[2Kpytest apps/cli: pass  test  1.0s\n" in written
    assert "running 0, done 1 of 2, " in written
    # Closing clears the line, so what follows starts on a clean line.
    assert written.endswith("\r\x1b[2K")


def test_without_a_terminal_each_start_is_one_plain_line_on_stderr(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("TERM", "dumb")
    assert not interactive(Terminal())
    running = RunningLine(None, 1, 0.0)
    started, finished = running.observe(None, None)

    started(Invocation("eslint", "web", ("eslint",)), 1200, 0)
    running.echo("eslint: pass  web  0.3s")
    finished(check("eslint", True, 0.3), False)
    running.close()

    captured = capsys.readouterr()
    assert captured.err == "[     1.2s] start eslint\n"
    assert captured.out == "eslint: pass  web  0.3s\n"
