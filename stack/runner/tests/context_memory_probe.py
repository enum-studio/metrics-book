"""Measure JobContext steps in a fresh interpreter without importing pytest."""

import ctypes
import json
import os
import subprocess
import sys
from dataclasses import asdict
from pathlib import Path

import psycopg

from metrics_book.project import load_project
from metrics_book_runner import records
from metrics_book_runner.context import JobContext, secret_values
from metrics_book_runner.lock import take_build_lock

MIB = 1024**2
PR_SET_THP_DISABLE = 41  # linux/prctl.h
PRINT = [sys.executable, "-c", "print(1)"]
ALLOCATE = """
import sys
block = bytearray(int(sys.argv[1]))
# Touch every page so the allocation is resident.
for index in range(0, len(block), 4096):
    block[index] = 1
print(sum(range(2_000_000)))
"""


def print_peak_rss() -> int:
    with subprocess.Popen(
        PRINT,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    ) as probe:
        _, status, usage = os.wait4(probe.pid, 0)
        probe.returncode = os.waitstatus_to_exitcode(status)
        assert probe.returncode == 0
        assert probe.stdout is not None and probe.stdout.read() == b"1\n"
    return usage.ru_maxrss * (1024 if sys.platform == "linux" else 1)


def without_huge_pages() -> None:
    """Keep the kernel from growing this process between two measurements.

    A child's peak counts this process's memory at the fork. Where transparent
    huge pages are set to "always", the kernel backs this process with 2 MiB
    pages as it runs, about 30 MiB more by the second step."""
    if sys.platform == "linux":
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(PR_SET_THP_DISABLE, 1, 0, 0, 0) != 0:
            raise OSError(ctypes.get_errno(), "prctl")


def main() -> None:
    without_huge_pages()
    project = load_project(Path(os.environ["PROJECT_ROOT"]))
    sha = os.environ["GIT_SHA"]
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        run_id = records.start_run(
            connection, job="noop", trigger="manual", git_sha=sha
        )
        assert take_build_lock(connection, 0)
        context = JobContext(
            connection=connection,
            run_id=run_id,
            project=project,
            git_sha=sha,
            args={},
            secret_values=secret_values(project, os.environ),
        )
        # Linux accounts for the inherited RSS before exec. Load the warehouse
        # before calibrating so the print-only child has the same launch cost.
        _ = context.warehouse
        baseline = print_peak_rss()
        assert 0 < baseline < 256 * MIB, baseline
        big = context.run_step(
            "allocate",
            "dbt_build",
            [sys.executable, "-c", ALLOCATE, str(baseline + 50 * MIB)],
        )
        small = context.run_step("print", "dbt_build", PRINT)
    print(
        json.dumps(
            {
                "run_id": run_id,
                "baseline": baseline,
                "big": asdict(big),
                "small": asdict(small),
            }
        )
    )


if __name__ == "__main__":
    main()
