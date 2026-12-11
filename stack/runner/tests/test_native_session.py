"""A native child's deadline covers its work, not its start."""

import os
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager

import pytest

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
