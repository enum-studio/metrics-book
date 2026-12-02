import json
import subprocess
import sys
from pathlib import Path

import pytest

from metrics_book.ops.sync import (
    _docker_observation,
    _read_bounded_process,
    parse_local_observation,
)
from metrics_book.output.refusal import RefusalError


@pytest.mark.parametrize(
    ("raw", "value"),
    [
        (b"private payload", {"cause": "invalid_metadata"}),
        (b"\xff", {"cause": "invalid_metadata"}),
        (b"[" * 2000 + b"]" * 2000, {"cause": "invalid_metadata"}),
        (
            b"x" * 4097,
            {"cause": "output_bound", "limit_bytes": 4096, "min_bytes": 4097},
        ),
    ],
)
def test_observer_metadata_refusal_names_only_the_cause(
    raw: bytes, value: dict[str, object]
) -> None:
    with pytest.raises(RefusalError) as caught:
        parse_local_observation(raw)
    refusal = caught.value.refusals[0]
    assert refusal.code == "sync.unavailable"
    assert refusal.field == "host_observer"
    assert isinstance(refusal.value, str)
    assert json.loads(refusal.value) == value
    assert "private payload" not in str(caught.value)


@pytest.mark.parametrize(
    ("script", "value"),
    [
        (
            "import sys; sys.exit(7)",
            {
                "cause": "observer_exit",
                "exit_code": 7,
                "observer_reason": "unrecognized",
            },
        ),
        (
            "import sys; sys.stdout.buffer.write(b'x' * 5000)",
            {"cause": "output_bound", "limit_bytes": 4096, "min_bytes": 4097},
        ),
    ],
)
def test_observer_process_refusal_names_the_failed_bound(
    script: str, value: dict[str, object]
) -> None:
    with subprocess.Popen(
        [sys.executable, "-I", "-c", script],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as process:
        with pytest.raises(RefusalError) as caught:
            _read_bounded_process(process)
        assert process.poll() is not None
    refusal = caught.value.refusals[0]
    assert refusal.code == "sync.unavailable"
    assert refusal.field == "host_observer"
    assert isinstance(refusal.value, str)
    assert json.loads(refusal.value) == value


def test_observer_timeout_reports_seconds_and_reaps_the_process() -> None:
    with subprocess.Popen(
        [sys.executable, "-I", "-c", "import time; time.sleep(60)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as process:
        with pytest.raises(RefusalError) as caught:
            _read_bounded_process(process, timeout=0.05)
        assert process.poll() is not None
    refusal = caught.value.refusals[0]
    assert refusal.code == "sync.unavailable"
    assert refusal.field == "host_observer"
    assert isinstance(refusal.value, str)
    value = json.loads(refusal.value)
    assert value["cause"] == "cli_timeout"
    assert value["timeout_seconds"] == 0.05
    assert value["waited_seconds"] >= 0.05


def test_observer_unavailable_reports_errno_without_exception_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(RefusalError) as caught:
        _docker_observation("example-jobs", "customers")
    refusal = caught.value.refusals[0]
    assert refusal.code == "sync.unavailable"
    assert refusal.field == "host_observer"
    assert isinstance(refusal.value, str)
    assert json.loads(refusal.value) == {"cause": "process_unavailable", "errno": 2}
    assert str(tmp_path) not in str(caught.value)


def test_missing_output_pipe_still_reaps_the_process() -> None:
    with subprocess.Popen(
        [sys.executable, "-I", "-c", "import time; time.sleep(60)"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    ) as process:
        with pytest.raises(RefusalError) as caught:
            _read_bounded_process(process)
        assert process.poll() is not None
        assert process.stderr is not None and process.stderr.closed
    refusal = caught.value.refusals[0]
    assert isinstance(refusal.value, str)
    assert json.loads(refusal.value) == {"cause": "output_unavailable"}


@pytest.mark.parametrize(
    ("value", "meaning"),
    [
        ({"cause": "process_unavailable", "errno": 2}, "PATH"),
        ({"cause": "process_unavailable", "errno": 13}, "Docker"),
        ({"cause": "output_bound"}, "jobs image"),
        ({"cause": "invalid_metadata"}, "jobs image"),
        ({"cause": "output_unavailable"}, "pipe"),
        ({"cause": "output_not_closed"}, "pipe"),
        ({"cause": "cli_timeout", "waited_seconds": 10.123}, "10.123"),
        (
            {"cause": "observer_exit", "observer_reason": "sync_observer_deadline"},
            "eight-second",
        ),
        ({"cause": "observer_exit", "observer_reason": "sync_observer_busy"}, "lane"),
        (
            {
                "cause": "observer_exit",
                "observer_reason": "sync_observer_database_unavailable",
            },
            "database",
        ),
        (
            {
                "cause": "observer_exit",
                "observer_reason": "sync_observer_database_error",
            },
            "database connection",
        ),
        (
            {
                "cause": "observer_exit",
                "observer_reason": "sync_observer_statement_timeout",
            },
            "cancelled",
        ),
        (
            {"cause": "observer_exit", "observer_reason": "sync_observer_core_limit"},
            "The jobs container inherited a hard RLIMIT_CORE of 0; start it with "
            "--ulimit core=1 (Compose: ulimits: core: 1), or raise the hard core "
            "limit above 0 in the container runtime or for this login.",
        ),
        (
            {"cause": "observer_exit", "observer_reason": "sync_observer_containment"},
            "The observer cannot contain its descendants; use a Linux kernel with "
            "CONFIG_PROC_CHILDREN and readable /proc task children, "
            "and allow child subreaper prctl calls.",
        ),
        (
            {"cause": "observer_exit", "observer_reason": "sync_observer_protection"},
            "protection",
        ),
        (
            {"cause": "observer_exit", "observer_reason": "sync_observer_unavailable"},
            "configured sync state",
        ),
        (
            {"cause": "observer_exit", "observer_reason": "sync_observer_output_bound"},
            "output bound",
        ),
        ({"cause": "observer_exit", "observer_reason": "unrecognized"}, "jobs image"),
    ],
)
def test_observer_suggestion_names_the_cause(
    value: dict[str, str | float], meaning: str
) -> None:
    from metrics_book.ops.sync import _observation_failure

    refusal = _observation_failure(dict(value)).refusals[0]
    assert refusal.suggestion is not None
    if value.get("observer_reason") in {
        "sync_observer_core_limit",
        "sync_observer_containment",
    }:
        assert refusal.suggestion == meaning
    else:
        assert meaning in refusal.suggestion
    if value["cause"] == "cli_timeout":
        assert "less loaded" in refusal.suggestion
