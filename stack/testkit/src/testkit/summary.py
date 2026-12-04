"""A pytest plugin: a closing summary of files and tests, as Vitest prints one.

pytest's own last line counts reports, and under xdist nothing says how many
files ran. This adds a block before that line:

     Test Files  1 failed | 41 passed (42)
          Tests  2 failed | 1,004 passed | 3 skipped (1,009)
       Start at  13:22:05
       Duration  26.09s

Each test counts once, by its worst phase: a test that passed and then errored
in teardown is an error. A file failed when any of its tests failed or errored,
or it could not be collected; it is skipped when all its tests were. The text
is the same in a terminal and a log; colour shows only on a terminal. Only the
process that reports prints it: the xdist controller, or pytest without xdist.
The live view per file on a terminal is pytest-sugar's.
"""

import time
from datetime import datetime

import pytest

# Worst first: a test's outcome is the worst of its phases' reports.
_OUTCOMES = ("failed", "error", "passed", "xpassed", "xfailed", "skipped")
_started = pytest.StashKey[tuple[datetime, float]]()


def pytest_sessionstart(session: pytest.Session) -> None:
    session.config.stash[_started] = (datetime.now(), time.perf_counter())


@pytest.hookimpl(trylast=True)
def pytest_terminal_summary(
    terminalreporter: pytest.TerminalReporter, config: pytest.Config
) -> None:
    if hasattr(config, "workerinput") or config.get_verbosity() < -1:
        return
    tests: dict[str, str] = {}
    for outcome in reversed(_OUTCOMES):
        for report in terminalreporter.stats.get(outcome, ()):
            nodeid = getattr(report, "nodeid", None)
            if isinstance(nodeid, str):
                tests[nodeid] = outcome
    if not tests:
        return
    by_file: dict[str, set[str]] = {}
    for nodeid, outcome in tests.items():
        by_file.setdefault(nodeid.split("::")[0], set()).add(outcome)
    files = [
        "failed"
        if outcomes & {"failed", "error"}
        else "skipped"
        if outcomes <= {"skipped", "xfailed"}
        else "passed"
        for outcomes in by_file.values()
    ]
    started_at, started = config.stash[_started]
    failing = "failed" in files
    lines = (
        ("Test Files", _counts(files, ("failed", "passed", "skipped"))),
        ("Tests", _counts(list(tests.values()), _OUTCOMES)),
        ("Start at", f"{started_at:%H:%M:%S}"),
        ("Duration", f"{time.perf_counter() - started:.2f}s"),
    )
    terminalreporter.write_line("")
    for label, value in lines:
        terminalreporter.write_line(
            f"{label:>11}  {value}", red=failing, green=not failing
        )


def _counts(outcomes: list[str], order: tuple[str, ...]) -> str:
    parts = [
        f"{count:,} {'errors' if each == 'error' and count > 1 else each}"
        for each in order
        if (count := outcomes.count(each))
    ]
    return f"{' | '.join(parts)} ({len(outcomes):,})"
