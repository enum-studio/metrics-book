"""A native child's deadline covers its work, not its start, and however a read
in several children ends, it ends as itself and leaves no child."""

import os
import signal
import subprocess
import sys
import threading
import time
from collections import defaultdict
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from queue import Queue
from types import SimpleNamespace

import duckdb
import pytest

from metrics_book_runner import descendants, identity
from metrics_book_runner.cli import Stopped, stop
from metrics_book_runner.warehouses import native

# Started slowly, as on a loaded host, then answers one request at once.
SLOW_START = """
import sys, time
time.sleep(float(sys.argv[1]))
print('{"ready":true}', flush=True)
for line in sys.stdin:
    print('{"result":"answered"}', flush=True)
"""


@contextmanager
def child(script: str, *argv: str) -> Iterator[native.NativeSession]:
    process = subprocess.Popen(
        [sys.executable, "-I", "-c", script, *argv],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    )
    assert process.stdin is not None and process.stdout is not None
    os.set_blocking(process.stdin.fileno(), False)
    os.set_blocking(process.stdout.fileno(), False)
    try:
        yield native.NativeSession(process, time.monotonic() + 30)
    finally:
        process.kill()
        process.wait()
        process.stdin.close()
        process.stdout.close()


def test_a_slow_start_leaves_the_whole_deadline_to_the_work() -> None:
    with child(SLOW_START, "1") as session:
        # A deadline counted from the spawn would be gone before the child starts.
        session.ready(0.5)
        assert session.call("sources", []) == "answered"


def test_a_child_that_never_starts_is_refused_at_the_jobs_deadline() -> None:
    with child(SLOW_START, "60") as session:
        session.deadline = time.monotonic() + 0.3
        with pytest.raises(native.WarehouseRefusalError) as refused:
            session.ready(30)
        assert '"warehouse_child_timeout"' in str(refused.value)


def test_a_child_whose_first_line_is_not_ready_is_refused() -> None:
    with child("print('{\"result\":1}', flush=True); import time; time.sleep(5)") as (
        session
    ):
        with pytest.raises(native.WarehouseRefusalError) as refused:
            session.ready(1)
        assert '"warehouse_child_malformed"' in str(refused.value)


# Answers as it is asked to, and otherwise keeps running without an answer.
ASKED = """
import json, sys, time
print('{"ready":true}', flush=True)
for line in sys.stdin:
    asked = json.loads(line)[0]
    if asked == 'fail':
        print('{"error":["catalog","a table"]}', flush=True)
    elif asked == 'garbage':
        print('garbage', flush=True)
    time.sleep(3600)
"""


class Children:
    """The children side_by_side started, in the order that breaks a cleanup
    which shares reaping with the reader threads, on a loaded machine as on a
    quiet one: a child has ended for good before its reader learns of it, and the
    reader is done with it before the cleanup waits for it."""

    def __init__(self) -> None:
        self.pids: list[int] = []
        self.pipes: dict[int, int] = {}
        self.seen: defaultdict[int, threading.Event] = defaultdict(threading.Event)

    def hold(self, child: native.NativeSession) -> None:
        seen = self.seen[child.process.pid]
        try:
            child.call("hold")
        finally:
            seen.set()

    def ended(self, pipe: int) -> None:
        if pipe in self.pipes:
            with suppress(ChildProcessError):
                os.waitid(os.P_PID, self.pipes[pipe], os.WEXITED | os.WNOWAIT)

    def reaped(self) -> bool:
        for pid in self.pids:
            try:
                os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                continue
            return False
        return True


@pytest.fixture
def children(monkeypatch: pytest.MonkeyPatch) -> Children:
    started = Children()

    def launch(
        argv: Sequence[str], environment: dict[str, str], *, stdin: int, stderr: int
    ) -> tuple[identity.ChildProcess, set[int]]:
        process, existing = identity.launch_child(
            [sys.executable, "-I", "-c", ASKED],
            environment,
            stdin=stdin,
            stderr=stderr,
        )
        assert process.stdin is not None and process.stdout is not None
        started.pids.append(process.pid)
        for pipe in (process.stdin, process.stdout):
            started.pipes[pipe.fileno()] = process.pid
        return process, existing

    read, write, reap = os.read, os.write, os.wait4

    def read_pipe(pipe: int, size: int) -> bytes:
        data = read(pipe, size)
        if not data:
            started.ended(pipe)
        return data

    def write_pipe(pipe: int, data: bytes) -> int:
        try:
            return write(pipe, data)
        except BrokenPipeError:
            started.ended(pipe)
            raise

    def wait4(pid: int, options: int) -> object:
        if pid in started.seen:
            assert started.seen[pid].wait(60)
        return reap(pid, options)

    # The cleanup's two seconds count its own passes, not the machine's load.
    passed = 0.0

    def sleep(seconds: float) -> None:
        nonlocal passed
        passed += seconds
        time.sleep(seconds)

    monkeypatch.setattr(native, "launch_child", launch)
    monkeypatch.setattr(os, "read", read_pipe)
    monkeypatch.setattr(os, "write", write_pipe)
    monkeypatch.setattr(os, "wait4", wait4)
    monkeypatch.setattr(
        descendants, "time", SimpleNamespace(monotonic=lambda: passed, sleep=sleep)
    )
    monkeypatch.setattr(descendants, "_failures", [])
    return started


@contextmanager
def stopped_by(signum: signal.Signals) -> Iterator[None]:
    previous = signal.signal(signum, stop)
    try:
        yield
    finally:
        signal.signal(signum, previous)


@pytest.mark.parametrize("count", [1, 3])
@pytest.mark.parametrize("signum", [signal.SIGTERM, signal.SIGINT])
def test_a_stop_during_a_read_ends_as_the_stop(
    children: Children, count: int, signum: signal.Signals
) -> None:
    reading = threading.Barrier(
        count, action=lambda: os.kill(os.getpid(), signum), timeout=120
    )

    def work(child: native.NativeSession) -> None:
        reading.wait()
        children.hold(child)

    with stopped_by(signum), pytest.raises(Stopped):
        native.side_by_side([], count, work, timeout=30)
    assert len(children.pids) == count and children.reaped()
    descendants.refuse_after_failure()


def test_an_unexpected_error_beside_a_read_ends_as_that_error(
    children: Children,
) -> None:
    reading = threading.Barrier(2, timeout=120)

    def work(child: native.NativeSession) -> None:
        reading.wait()
        if child.process.pid == children.pids[0]:
            child.call("fail")
        children.hold(child)

    with pytest.raises(duckdb.CatalogException):
        native.side_by_side([], 2, work, timeout=30)
    assert len(children.pids) == 2 and children.reaped()
    descendants.refuse_after_failure()


def ends(pid: int) -> bool:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
                return True
        except ChildProcessError:
            return True
        time.sleep(0.01)
    return False


def test_a_refused_child_ends_while_the_others_read_on(children: Children) -> None:
    roles = ["garbage", "read on"]
    refused: Queue[int] = Queue()
    ended: list[bool] = []

    def work(child: native.NativeSession) -> None:
        if roles.pop() == "garbage":
            refused.put(child.process.pid)
            child.call("garbage")
        ended.append(ends(refused.get(timeout=120)))

    assert native.side_by_side([], 2, work, timeout=600) == 1
    assert ended == [True] and children.reaped()


@pytest.mark.parametrize(
    ("end", "code"), [("sys.exit(7)", 7), ("os.kill(os.getpid(), 9)", -9)]
)
def test_an_exit_code_is_read_without_reaping_the_child(end: str, code: int) -> None:
    process = subprocess.Popen([sys.executable, "-I", "-c", f"import os, sys; {end}"])
    os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT)
    assert native.exit_code(process) == code
    assert os.waitpid(process.pid, 0)[0] == process.pid
    assert native.exit_code(process) is None
    process.returncode = code
