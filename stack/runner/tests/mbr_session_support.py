"""Find and stop the mbr sessions a test started, on the host only.

psutil is a host test dependency, so the probes that import runner_support
inside the jobs image must not import this module."""

import os
from collections.abc import Sequence

import psutil
from runner_support import wait_until


def original_console(pid: int, started: float) -> bool:
    try:
        return psutil.Process(pid).create_time() == started
    except psutil.NoSuchProcess:
        # Its original session members can outlive the console.
        return True


def mbr_session_processes(
    sessions: Sequence[tuple[int, float]],
) -> list[psutil.Process]:
    starts = dict(sessions)
    owned = []
    for process in psutil.process_iter():
        try:
            session = os.getsid(process.pid)
            started = starts.get(session)
            if (
                started is not None
                and original_console(session, started)
                and process.create_time() >= started
                and process.status() != psutil.STATUS_ZOMBIE
            ):
                owned.append(process)
        except (ProcessLookupError, PermissionError, psutil.NoSuchProcess):
            continue
    return owned


def clean_mbr_sessions(sessions: Sequence[tuple[int, float]]) -> None:
    if not sessions:
        return
    owned = set(mbr_session_processes(sessions))
    for process in list(owned):
        try:
            owned.update(process.children(recursive=True))
        except psutil.NoSuchProcess:
            continue
    indirect = []
    for process in owned:
        try:
            if process.ppid() != os.getpid():
                indirect.append(process)
            process.kill()
        except psutil.NoSuchProcess:
            continue
    # Leave direct Popen children for their owners to reap with the right status.
    _, alive = psutil.wait_procs(indirect, timeout=5)
    assert not alive, "test-owned runner processes survived cleanup"
    wait_until(lambda: not mbr_session_processes(sessions), timeout_seconds=5)
