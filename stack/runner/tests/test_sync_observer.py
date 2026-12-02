import subprocess
import sys

import psycopg
import pytest

from metrics_book_runner.protection import (
    CoreLimitError,
    ProcessProtectionError,
    SubreaperError,
)
from metrics_book_runner.sync_observer import (
    OBSERVER_REASONS,
    ObserverDeadlineError,
    _deadline,
    _failure_reason,
)
from metrics_book_runner.sync_preview import SyncRefusedError


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        (TimeoutError("private payload"), "sync_observer_deadline"),
        (ObserverDeadlineError(), "sync_observer_deadline"),
        (SyncRefusedError("sync.busy"), "sync_observer_busy"),
        (SyncRefusedError("sync.unavailable"), "sync_observer_unavailable"),
        (SyncRefusedError("sync.limit_exceeded"), "sync_observer_unavailable"),
        (
            psycopg.errors.QueryCanceled("private payload"),
            "sync_observer_statement_timeout",
        ),
        (
            psycopg.OperationalError("private payload"),
            "sync_observer_database_unavailable",
        ),
        (psycopg.Error("private payload"), "sync_observer_database_error"),
        (CoreLimitError("private payload"), "sync_observer_core_limit"),
        (SubreaperError("private payload"), "sync_observer_containment"),
        (ProcessProtectionError("private payload"), "sync_observer_protection"),
        (ValueError("private payload"), "sync_observer_unavailable"),
        (RuntimeError("private payload"), "sync_observer_unavailable"),
    ],
)
def test_observer_reason_never_contains_exception_values(
    error: Exception, reason: str
) -> None:
    assert _failure_reason(error) == reason
    assert _failure_reason(error) in OBSERVER_REASONS


def test_observer_deadline_has_a_fixed_reason() -> None:
    with pytest.raises(ObserverDeadlineError) as caught:
        _deadline(0, None)
    assert _failure_reason(caught.value) == "sync_observer_deadline"


def test_observer_refusal_emits_only_a_fixed_stderr_token() -> None:
    result = subprocess.run(
        [sys.executable, "-I", "-m", "metrics_book_runner.sync_observer", "../private"],
        capture_output=True,
        check=False,
        timeout=15,
    )
    assert result.returncode == 1
    assert result.stdout == b""
    error = result.stderr
    if sys.platform != "linux":
        error = error.removeprefix(
            b"mbr: prctl unavailable; process memory is not protected\n"
        )
    assert error in {
        b"sync observer refused: sync_observer_unavailable\n",
        b"sync observer refused: sync_observer_protection\n",
    }


def test_observer_reason_sets_are_pinned_on_both_sides() -> None:
    from metrics_book.ops.sync import OBSERVER_REASON_SUGGESTIONS
    from metrics_book.ops.sync import OBSERVER_REASONS as CLI_REASONS
    from metrics_book_runner.sync_observer import OBSERVER_REASONS as RUNNER_REASONS

    assert isinstance(CLI_REASONS, frozenset)
    assert isinstance(RUNNER_REASONS, frozenset)
    assert OBSERVER_REASON_SUGGESTIONS.keys() == CLI_REASONS | {"unrecognized"}
    assert (
        CLI_REASONS
        == RUNNER_REASONS
        == frozenset(
            {
                "sync_observer_deadline",
                "sync_observer_statement_timeout",
                "sync_observer_database_unavailable",
                "sync_observer_database_error",
                "sync_observer_core_limit",
                "sync_observer_containment",
                "sync_observer_protection",
                "sync_observer_unavailable",
                "sync_observer_output_bound",
                "sync_observer_busy",
            }
        )
    )


def test_observer_disarms_the_alarm_before_formatting_an_exception() -> None:
    script = """
import signal, sys
from metrics_book_runner import sync_observer as observer
checked = []
previous = signal.getsignal(signal.SIGALRM)
def profile(frame, event, arg):
    if event == 'call' and frame.f_code is observer._failure_reason.__code__:
        assert signal.getitimer(signal.ITIMER_REAL)[0] == 0
        checked.append(True)
sys.setprofile(profile)
try:
    result = observer.main(['../private'])
finally:
    sys.setprofile(None)
assert result == 1 and checked == [True]
assert signal.getsignal(signal.SIGALRM) == previous
"""
    result = subprocess.run(
        [sys.executable, "-I", "-c", script],
        capture_output=True,
        check=False,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == b""
    assert b"Traceback" not in result.stderr
