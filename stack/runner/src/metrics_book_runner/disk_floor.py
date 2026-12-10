"""The free-disk floor every build step keeps, checked before and while it runs.

BUILD_DISK_FLOOR_BYTES guards the disks a step writes: the build volume and, when
an operator gives the lake a disk of its own, LAKE_URI's. A load, the dbt build,
lake_maintain and lake_prepare all use it, so there is one setting and one
refusal (docs/specs/2026-12-09-ducklake-marts.md, D14).
"""

import os
import time
from collections.abc import Callable, Sequence
from pathlib import Path

from metrics_book.output import codes
from metrics_book_runner.refusals import StepRefusal

BUILD_DISK_FLOOR = "BUILD_DISK_FLOOR_BYTES"
DEFAULT_BUILD_DISK_FLOOR_BYTES = 2 * 1024**3
# How often a running step's disks are measured, in seconds.
WATCH_INTERVAL_SECONDS = 2.0


class ByteSettingError(Exception):
    """A byte setting that is not a whole number."""


def byte_setting(name: str, default: int) -> int:
    text = os.environ.get(name)
    if not text:
        return default
    if not text.isdigit():
        raise ByteSettingError(f"{name} must be a whole number of bytes")
    return int(text)


def build_floor_bytes() -> int:
    return byte_setting(BUILD_DISK_FLOOR, DEFAULT_BUILD_DISK_FLOOR_BYTES)


def free_bytes(target: int | Path) -> int:
    """Free bytes for an unprivileged user on the disk under a path or an open
    folder."""
    stats = os.statvfs(target)
    return stats.f_bavail * stats.f_frsize


def floor_refusal(free: int, floor: int) -> StepRefusal:
    return StepRefusal(
        codes.BUILD_DISK_FLOOR,
        field=BUILD_DISK_FLOOR,
        value=free,
        rule=f"A build step keeps at least {floor} bytes of each disk it writes free",
        suggestion="Free disk on the host or give the volume more, then "
        f"rerun; an operator can lower {BUILD_DISK_FLOOR} (deploy/vm.md).",
    )


def refuse_if_below(target: int | Path, floor: int) -> None:
    free = free_bytes(target)
    if free < floor:
        raise floor_refusal(free, floor)


def refuse_below_floor(paths: Sequence[Path]) -> None:
    """Refuses when any folder's disk is under BUILD_DISK_FLOOR_BYTES. The same
    disk may appear twice."""
    floor = build_floor_bytes()
    for path in paths:
        refuse_if_below(path, floor)


class FloorWatch:
    """Polled by JobContext.run_watched_step while a step runs: stops it once
    the disk under any watched folder falls below the floor."""

    def __init__(
        self,
        paths: Sequence[Path],
        floor: int,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.paths = tuple(paths)
        self.floor = floor
        self.clock = clock
        self.checked = float("-inf")

    def __call__(self) -> None:
        now = self.clock()
        if now - self.checked < WATCH_INTERVAL_SECONDS:
            return
        self.checked = now
        for path in self.paths:
            refuse_if_below(path, self.floor)
