"""Shared test services a run borrows, and stopping the ones it started.

A suite borrows a shared service and never stops it, because other suites in
the same run use it at the same time (spec 2026-11-17-test-architecture, D3).
`mb check` owns the run: it notes which services were down when it began and
stops those when it ends. Each `mb check` of a checkout leaves a lease with its
process id, and a run leaves a service it started running while another live
run of the same checkout holds a lease.
"""

import os
import subprocess
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

API_TEST_STACK = "api-test-stack"
LEASES = Path(".metrics_book/state/check-runs")
_DATABASE_SCRIPT = ("pnpm", "--dir", "apps/api", "exec", "tsx", "test/database.ts")


@dataclass(frozen=True)
class Service:
    script: Path
    running: tuple[str, ...]
    stop: tuple[str, ...]


SERVICES = {
    API_TEST_STACK: Service(
        script=Path("apps/api/test/database.ts"),
        running=(*_DATABASE_SCRIPT, "running"),
        stop=(*_DATABASE_SCRIPT, "down"),
    )
}


@dataclass
class Borrowed:
    """What happened to each service the run borrowed, for the result document."""

    services: dict[str, str]


@contextmanager
def borrowed(names: Iterable[str], root: Path) -> Iterator[Borrowed]:
    """Holds a lease for the run and stops, on exit, the services it found down.

    Each service ends as "was running", "stopped", "left running" (another run
    holds a lease) or "stop failed: <exit code>". A checkout without the
    service's script, such as a project repository, has no such service.
    """
    present = sorted(
        name for name in set(names) if (root / SERVICES[name].script).is_file()
    )
    if not present:
        yield Borrowed({})
        return
    lease = root / LEASES / str(os.getpid())
    lease.parent.mkdir(parents=True, exist_ok=True)
    lease.touch()
    outcome = Borrowed(
        {
            name: "was running" if _succeeds(SERVICES[name].running, root) else "down"
            for name in present
        }
    )
    try:
        yield outcome
    finally:
        lease.unlink(missing_ok=True)
        others = _live_leases(root / LEASES)
        for name, state in outcome.services.items():
            if state != "down":
                continue
            if others:
                outcome.services[name] = "left running"
                continue
            stop = subprocess.run(
                SERVICES[name].stop,
                cwd=root,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                check=False,
            )
            outcome.services[name] = (
                "stopped" if stop.returncode == 0 else f"stop failed: {stop.returncode}"
            )


def _succeeds(argv: tuple[str, ...], root: Path) -> bool:
    return (
        subprocess.run(
            argv, cwd=root, stdin=subprocess.DEVNULL, capture_output=True, check=False
        ).returncode
        == 0
    )


def _live_leases(folder: Path) -> list[int]:
    """The process ids of other runs that still hold a lease; stale ones go."""
    live = []
    # A lease is named for its run's process id; any other file is not a lease.
    for lease in (path for path in folder.iterdir() if path.name.isdecimal()):
        pid = int(lease.name)
        if process_alive(pid):
            live.append(pid)
        else:
            lease.unlink(missing_ok=True)
    return live


def process_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        # Signal 0 to another user's process is refused, which proves it exists.
        return True
    return True
