"""A pytest plugin: TERM ends the session as Ctrl-C does, so junit keeps what ran.

mb check sends TERM at a check's deadline or when the run is stopped, and KILL
only after a grace. Without this plugin, TERM kills pytest before it writes its
junit report, and every test that already passed is lost. Only the process
that writes junit (the xdist controller, or pytest without xdist) handles TERM;
xdist workers end on it as before. The tests still running then are printed
as test_interrupted findings, with the seconds each had run as `value`, which
mb check keeps with the check's result.
The core's root conftest loads it. mb check imports every module here,
including from an installed wheel without pytest, so pytest is imported for
type checking only.
"""

import json
import signal
import threading
import time
from types import FrameType
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import pytest

# xdist reports each worker's test start and finish to the controller too.
_running: dict[str, tuple[tuple[str, int | None, str], float]] = {}
_terminated = threading.Event()


def pytest_configure(config: "pytest.Config") -> None:
    if (
        config.option.xmlpath
        and not hasattr(config, "workerinput")
        and threading.current_thread() is threading.main_thread()
    ):
        signal.signal(signal.SIGTERM, finish_on_term)


def pytest_runtest_logstart(nodeid: str, location: tuple[str, int | None, str]) -> None:
    _running[nodeid] = (location, time.monotonic())


def pytest_runtest_logfinish(
    nodeid: str, location: tuple[str, int | None, str]
) -> None:
    _running.pop(nodeid, None)


def pytest_runtest_logreport(report: "pytest.TestReport") -> None:
    # xdist reports a crashed worker's test with phase "???" and no logfinish,
    # which pytest's own type for the phase leaves out.
    if str(report.when) not in ("setup", "call", "teardown"):
        _running.pop(report.nodeid, None)


def finish_on_term(signum: int, frame: FrameType | None) -> None:
    # A second TERM, such as a supervisor's beside mb check's, must not cut
    # the report short; KILL after the grace still ends a stuck session.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    _terminated.set()
    raise KeyboardInterrupt


def pytest_keyboard_interrupt() -> None:
    # Printed here, not in the handler, which may interrupt a write to stdout.
    # pytest calls this before session finish hooks, which may fail after a stop.
    if not _terminated.is_set():
        return
    stopped = time.monotonic()
    for nodeid, ((path, line, _), started) in list(_running.items()):
        finding = dict(
            file=path,
            line=line + 1 if line is not None else 0,
            what=nodeid,
            code="test_interrupted",
            value=round(stopped - started, 1),
            rule="Each test finishes before its check is stopped",
            suggestion="Make this test faster, or find what it waits for",
        )
        print("\n" + json.dumps(finding), flush=True)
