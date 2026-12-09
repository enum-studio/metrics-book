"""Run the review's sigclean, two and rb2 faults in an isolated CLI process.

Each fault signals the main thread with signal.raise_signal, never the process
with os.kill. The upgrade blocks signals in the main thread only, so a signal
sent to the process goes to one of the other threads the imports start. Python
runs its handler when the scheduler next wakes that thread; on a busy machine
that comes after the upgrade restored the default handler, and the process dies
of SIGTERM after its check ran.
"""

import errno
import os
import signal
import sys
from functools import partial
from pathlib import Path
from typing import Any

from metrics_book import __version__
from metrics_book.cli import app
from metrics_book.commands import upgrade as command
from metrics_book.upgrade import plan_upgrade

CASE, NUMBER = sys.argv[1], int(sys.argv[2])
command.plan_upgrade = partial(
    plan_upgrade, changelog_text=f"## {__version__} (2026-11-03)\nUpdated core\n"
)


def check(root: Path) -> tuple[int, str]:
    print("CHECK RAN", file=sys.stderr)
    return 0, "{}"


command.real_check = check
original_replace, original_unlink = os.replace, os.unlink
counts = {"replace": 0, "unlink": 0}


def replace(source: str | Path, target: str | Path, **options: Any) -> None:
    upgrade_file = isinstance(source, str) and source.startswith(".mb-upgrade-")
    if upgrade_file:
        counts["replace"] += 1
        if CASE in ("rb2", "rollback_cleanup"):
            if counts["replace"] == NUMBER:
                raise OSError(errno.EIO, "injected install failure")
            if counts["replace"] > NUMBER and CASE == "rb2":
                raise OSError(errno.EIO, "injected rollback failure")
    original_replace(source, target, **options)
    if CASE == "permissions" and upgrade_file and target == "naming.md":
        # Linux treats renaming one hard link over another as a no-op.
        # Install the changed file before the directory refuses its restore.
        Path(".metrics_book/standards").chmod(0o555)
        raise OSError(errno.EIO, "injected install failure")
    if CASE == "two" and counts["replace"] == NUMBER:
        both = {signal.SIGINT, signal.SIGTERM}
        signal.pthread_sigmask(signal.SIG_BLOCK, both)
        signal.raise_signal(signal.SIGINT)
        signal.raise_signal(signal.SIGTERM)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, both)


def unlink(path: str | Path, **options: Any) -> None:
    if isinstance(path, str) and path.startswith(".mb-upgrade-"):
        try:
            os.stat(path, **options, follow_symlinks=False)
        except FileNotFoundError:
            return original_unlink(path, **options)
        counts["unlink"] += 1
        if counts["unlink"] == 1:
            if CASE == "sigclean":
                signal.raise_signal(NUMBER)
            if CASE in ("cleanup", "rollback_cleanup"):
                raise OSError(errno.EIO, "injected cleanup failure")
    original_unlink(path, **options)


os.replace, os.unlink = replace, unlink
if CASE == "preview":
    original_apply = command.apply_upgrade

    def apply(copy: Path, plan: Any) -> Any:
        print(copy, file=sys.stderr, flush=True)
        signal.raise_signal(NUMBER)
        return original_apply(copy, plan)

    command.apply_upgrade = apply
app(args=["upgrade", __version__, "--json"])
