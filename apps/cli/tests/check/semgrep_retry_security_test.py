import json
import sys
from collections.abc import Sequence
from pathlib import Path

import pytest

from metrics_book.checks.registry import Outcome
from metrics_book.checks.runner import subprocess_runner
from metrics_book.checks.semgrep import process_report, retry_dataflow


def limited_report() -> Outcome:
    timeout = {"location": {"path": "unsafe.py"}}
    return Outcome(
        0,
        json.dumps(dict(results=[], errors=[], time={"fixpoint_timeouts": [timeout]})),
    )


@pytest.mark.parametrize("deadline", [False, True])
def test_first_scan_failure_is_preserved(tmp_path: Path, deadline: bool) -> None:
    first = Outcome(-9, "", "original failure", deadline_exceeded=deadline)
    assert (
        retry_dataflow(first, ("semgrep", "scan"), tmp_path, subprocess_runner) is first
    )


def test_sensitive_retry_limits_and_duplicates(tmp_path: Path) -> None:
    from metrics_book.checks.semgrep import _merge_reports

    hit = dict(
        check_id="unsafe",
        path="apps/unsafe.ts",
        start={"line": 1},
        extra={"message": "unsafe"},
    )
    first = dict(results=[hit], errors=[], time={"fixpoint_timeouts": []})
    sensitive = [
        f"apps/api/src/{area}/unsafe.ts"
        for area in ("auth", "mcp", "semantic", "services")
    ]
    second = dict(
        results=[dict(hit, path="./apps/unsafe.ts")],
        errors=[],
        time={
            "fixpoint_timeouts": [
                {"location": {"path": prefix + path}}
                for prefix in ("./", "/src/")
                for path in [*sensitive, "other.ts"]
            ]
        },
    )
    _merge_reports(first, second)
    outcome = process_report(json.dumps(first), "", 1, tmp_path)
    assert len(first["results"]) == 1
    assert outcome.partial_dataflow is not None
    assert outcome.partial_dataflow["retry"] == {
        "added_findings": 0,
        "remaining_sensitive": sorted(sensitive),
    }
    assert all(path in outcome.output for path in sensitive)
    assert "other.ts" not in outcome.output


@pytest.mark.parametrize(
    "output", ["broken", json.dumps(dict(results=[], errors=[], time={}))]
)
def test_retry_failures_refuse(tmp_path: Path, output: str) -> None:
    first = limited_report()
    argv = (sys.executable, "-c", f"print({output!r}); raise SystemExit(2)")
    retried = retry_dataflow(first, argv, tmp_path, subprocess_runner)
    assert (
        process_report(
            retried.output, retried.stderr, retried.exit_code, tmp_path
        ).exit_code
        == 2
    )


def test_retry_cannot_start_after_shared_deadline(tmp_path: Path) -> None:
    from metrics_book.checks.runner import _deadline_at

    first = limited_report()
    token = _deadline_at.set(1)
    try:
        retried = retry_dataflow(
            first,
            (sys.executable, "-c", "raise AssertionError('started')"),
            tmp_path,
            subprocess_runner,
        )
    finally:
        _deadline_at.reset(token)
    assert retried.deadline_exceeded
    assert "Deadline expired before process start" in retried.stderr
    assert (
        process_report(
            retried.output, retried.stderr, retried.exit_code, tmp_path
        ).exit_code
        == 2
    )


def test_retry_runs_timed_out_files_with_one_worker(tmp_path: Path) -> None:
    from metrics_book.checks.builtin import SEMGREP

    seen: list[list[str]] = []

    def scan(argv: Sequence[str], root: Path) -> Outcome:
        seen.append(list(argv))
        return Outcome(0, json.dumps(dict(results=[], errors=[], time={})))

    retry_dataflow(limited_report(), SEMGREP, tmp_path, scan)
    (argv,) = seen
    assert [a for a in argv if a.startswith("--jobs")] == ["--jobs=1"]
    assert argv[-1] == "./unsafe.py"


def test_semgrep_counts_its_workers_as_its_weight() -> None:
    from metrics_book.checks.builtin import SEMGREP, SEMGREP_JOBS
    from metrics_book.checks.registry import checks_for, invocations

    (semgrep,) = [
        invocation
        for check in checks_for([], all=True)
        if check.group == "semgrep" or check.name == "semgrep"
        for invocation in invocations(check, [])
    ]
    assert semgrep.weight == SEMGREP_JOBS
    assert SEMGREP[SEMGREP.index("--jobs") + 1] == str(SEMGREP_JOBS)
