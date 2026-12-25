"""Reap a step's descendants, including processes that escape its session."""

import os
import platform
import resource
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

# The fixed inode of the kernel's first PID namespace. Outside a container,
# kill(-1) would reach every process this user owns.
INITIAL_PID_NAMESPACE = "pid:[4026531836]"
PROC = Path("/proc")

# Append-only, which is safe from any thread: two first failures at once just
# leave two entries, and the first entry never changes.
_failures: list[str] = []


class DescendantsSurvived(BaseException):
    """Containment failed; the run must fail and the worker must stop.

    A job can lose this exception: a cleanup error replaces it, a thread ends
    with it, a broad except catches it. So creating one records the failure,
    whichever site raises it, and nothing resets the record.
    """

    def __init__(self, message: str) -> None:
        super().__init__(message)
        if not _failures:
            _failures.append(message)


def refuse_after_failure() -> None:
    """Raises the first containment failure again, for the process's whole life."""
    if _failures:
        raise DescendantsSurvived(_failures[0])


def descendant_ids(excluded: set[int], deadline: float | None = None) -> set[int]:
    if platform.system() != "Linux":
        return set()
    runner = os.getpid()
    pending = {runner}
    found: set[int] = set()
    while pending:
        if deadline is not None and time.monotonic() >= deadline:
            raise DescendantsSurvived("step descendants survived the 2-second cleanup")
        pid = pending.pop()
        try:
            # Path.glob swallows errors such as EMFILE, which would lose containment.
            with os.scandir(f"/proc/{pid}/task") as tasks:
                threads = [task.name for task in tasks if task.name.isdecimal()]
            for thread in threads:
                if deadline is not None and time.monotonic() >= deadline:
                    raise DescendantsSurvived(
                        "step descendants survived the 2-second cleanup"
                    )
                try:
                    children = Path(f"/proc/{pid}/task/{thread}/children").read_bytes()
                except (FileNotFoundError, ProcessLookupError):
                    if thread == str(runner):
                        raise
                    if pid == runner:
                        # Its children moved to a thread that may already be read.
                        pending.add(pid)
                    continue
                for child in map(int, children.split()):
                    if child not in excluded and child not in found:
                        found.add(child)
                        pending.add(child)
        except Exception as error:
            # A descendant can end at any moment; the runner's own entries cannot.
            if pid != runner and isinstance(
                error, FileNotFoundError | ProcessLookupError
            ):
                continue
            raise DescendantsSurvived(
                "step descendants could not be inspected"
            ) from error
    return found


def pid_namespace_is_own(proc: Path = PROC) -> bool:
    """Whether kill(-1) here can reach only this container's own processes.

    A shared PID namespace need not be the kernel's first: under Docker in
    Docker, --pid=host is the nested daemon's. So every process the namespace
    holds, its init included, must share this process's cgroup, which no
    process in a capability-free container can leave. Any failed read refuses.
    """
    try:
        if os.readlink(proc / "self/ns/pid") == INITIAL_PID_NAMESPACE:
            return False
        # Another namespace's procfs would list someone else's processes.
        if os.readlink(proc / "self") != str(os.getpid()):
            return False
        own = (proc / "self/cgroup").read_bytes()
        if not own or (proc / "1/cgroup").read_bytes() != own:
            return False
        with os.scandir(proc) as entries:
            pids = [entry.name for entry in entries if entry.name.isdecimal()]
        for pid in pids:
            try:
                if (proc / pid / "cgroup").read_bytes() != own:
                    return False
            except (FileNotFoundError, ProcessLookupError):
                # It ended after the listing.
                continue
    except OSError:
        return False
    return True


Lane = Literal["build", "sync", "actions", "feeds"]
SYNC_UID = 1003
# An action's handler: project code beside the sender, under a user of its own.
HANDLER_UID = 1004
# An action's sender. Not the sync child's user: cleanup kills by user, and a send and
# a sync run at once.
ACTION_UID = 1005
# What fetches the pages of an app's feed, for the feeds worker (feed_fetch.py).
FEED_UID = 1006
# No user is in two lanes, so the cleanup of one never reaches another.
LANE_UIDS = {
    "build": frozenset({1000, 1002}),
    "sync": frozenset({SYNC_UID}),
    "actions": frozenset({HANDLER_UID, ACTION_UID}),
    "feeds": frozenset({FEED_UID}),
}


@dataclass(frozen=True)
class LaneCleanup:
    failed_lane: Lane
    quiescent: bool
    survivors: tuple[int, ...]
    error: str | None = None
    reaped: tuple[tuple[int, int], ...] = ()


def process_status(pid: int | str = "self") -> dict[bytes, bytes]:
    # Names are arbitrary bytes. Only the kernel's newline separates fields.
    return dict(
        line.split(b":", 1)
        for line in Path(f"/proc/{pid}/status").read_bytes().split(b"\n")
        if b":" in line
    )


def process_uid(pid: int) -> int | None:
    try:
        return int(process_status(pid)[b"Uid"].split()[0])
    except (FileNotFoundError, ProcessLookupError):
        return None


def kill_lane_process(pid: int, lane: Lane) -> None:
    # Bind the signal to the inspected task even if its numeric PID is recycled.
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise OSError("lane cleanup requires Linux pidfds")
    try:
        descriptor = os.pidfd_open(pid)
    except ProcessLookupError:
        return
    try:
        if process_uid(pid) in LANE_UIDS[lane]:
            try:
                signal.pidfd_send_signal(descriptor, signal.SIGKILL)
            except ProcessLookupError:
                return
    finally:
        os.close(descriptor)


def lane_processes(lane: Lane) -> set[int]:
    return {
        int(path.name)
        for path in Path("/proc").iterdir()
        if path.name.isdecimal() and process_uid(int(path.name)) in LANE_UIDS[lane]
    }


def _counter(proc: Path, source: str) -> int | None:
    if source == "ns_last_pid":
        return int((proc / "sys/kernel/ns_last_pid").read_text())
    for line in (proc / "stat").read_text().splitlines():
        if line.startswith("processes "):
            return int(line.split()[1])
    return None


def pids_taken(proc: Path = PROC, source: str | None = None) -> tuple[str, int] | None:
    """A count that moves whenever a process or thread is created, with its
    source: this PID namespace's last pid, or, on a kernel built without it,
    the host's forks since boot. Given a source, only that one is read, so two
    readings never compare different counters. None when none can be read."""
    for name in (source,) if source else ("ns_last_pid", "forks"):
        try:
            value = _counter(proc, name)
        except (OSError, ValueError, IndexError):
            continue
        if value is not None:
            return name, value
    return None


# Enough for a scan to land between two forks of a busy container; a lane that
# never allows one counts as busy, and the caller asks again.
QUIET_SCANS = 20


def lane_quiet(lane: Lane, proc: Path = PROC) -> bool:
    """Whether the lane has no process, from scans no new process overlapped.

    One scan can miss a process that forks and exits in a loop: the listing
    names the parent, the parent exits before its uid is read, and the child
    was born after the listing. Every new process takes a pid, so empty scans
    count only when no pid was taken while they ran. Two scans, because the
    kernel takes a child's pid a moment before /proc lists it: a child the
    first scan missed that way is listed by the second, since its parent could
    exit only once it was. A lane process found means busy at once.
    """
    for _ in range(QUIET_SCANS):
        before = pids_taken(proc)
        if lane_processes(lane) or lane_processes(lane):
            return False
        if before is not None and pids_taken(proc, before[0]) == before:
            return True
    return False


def stop_other_processes(*, lane: Lane = "build", handler: bool = True) -> LaneCleanup:
    """Stop one lane, retaining its locks whenever quiescence is unproved.

    UID 1002 belongs to build cleanup for Phase 8 previews. Each uid gets its
    own unprivileged reaper; a supervisor never broadcasts across credentials.
    The caller owns lane restart policy and must keep the peer lanes alive.
    `handler`: false for a send without a handler, which saves the reaper of that
    uid. It never had a process then, and finding one still counts as a survivor.
    """
    from metrics_book_runner.identity import lane_command

    if (
        platform.system() != "Linux"
        or lane not in LANE_UIDS
        or not pid_namespace_is_own()
    ):
        return LaneCleanup(lane, False, (), "lane_cleanup_namespace")
    reaped: list[tuple[int, int]] = []

    def reap_lane() -> set[int]:
        for pid in lane_processes(lane):
            try:
                waited, status = os.waitpid(pid, os.WNOHANG)
                if waited:
                    reaped.append((waited, os.waitstatus_to_exitcode(status)))
            except ChildProcessError:
                # A live intermediate parent or PID 1 still owns this process.
                continue
        return lane_processes(lane)

    error = None
    try:
        # Target descendants before the atomic kernel broadcast catches escapes.
        for pid in descendant_ids(set(), time.monotonic() + 2):
            kill_lane_process(pid, lane)
    except (Exception, DescendantsSurvived):
        error = "lane_targeted_cleanup_failed"
    for uid in sorted(LANE_UIDS[lane] - (set() if handler else {HANDLER_UID})):
        try:
            # Adopted zombies must not consume the PID slots the reaper needs.
            reap_lane()
        except Exception:
            return LaneCleanup(lane, False, (), "lane_inspection_failed")
        try:
            result = subprocess.run(
                lane_command(
                    uid,
                    [
                        sys.executable,
                        "-I",
                        "-m",
                        "metrics_book_runner.lane_reaper",
                        str(uid),
                    ],
                ),
                env={"PATH": os.defpath},
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2,
                check=False,
            )
            if result.returncode:
                error = "lane_reaper_failed"
        except Exception:
            error = "lane_reaper_failed"
    deadline = time.monotonic() + 2
    while True:
        try:
            survivors = reap_lane()
        except Exception:
            return LaneCleanup(lane, False, (), "lane_inspection_failed")
        if not survivors or time.monotonic() >= deadline:
            quiet = not survivors and error is None
            pids = tuple(sorted(survivors))
            return LaneCleanup(lane, quiet, pids, error, tuple(reaped))
        time.sleep(0.01)


def wait_for_exited_group(
    main_pid: int, main_finished: bool, deadline: float, refused: PermissionError
) -> tuple[int, resource.struct_rusage] | None:
    """Wait for a group that macOS would not signal until it is empty, or refuse.

    macOS answers PermissionError when it could signal no member of the group.
    The usual cause is a main process that has exited but is not waited for yet.
    A live member nobody may signal gets the same answer, and so does an exited
    member whose parent has not waited for it; descendant_ids sees nothing
    outside Linux. So this waits for the main process and asks again: only an
    empty group answers ProcessLookupError.
    """
    main_result = None
    try:
        while True:
            if not main_finished:
                waited, status, usage = os.wait4(main_pid, os.WNOHANG)
                if waited:
                    main_finished = True
                    main_result = (os.waitstatus_to_exitcode(status), usage)
            try:
                os.killpg(main_pid, signal.SIGKILL)
            except ProcessLookupError:
                return main_result
            except PermissionError:
                pass
            if time.monotonic() >= deadline:
                break
            time.sleep(0.01)
    except Exception as error:
        raise DescendantsSurvived("step process group could not be stopped") from error
    raise DescendantsSurvived("step process group could not be stopped") from refused


def stop_descendants(
    excluded: set[int],
    main_pid: int,
    main_finished: bool,
    *,
    timeout: float = 2,
    lane: Lane = "build",
) -> tuple[int, resource.struct_rusage] | None:
    """Kill and reap new descendants until none remain, or refuse further work.

    The entrypoint makes Linux runners subreapers, so double-forked orphans
    become their children. Existing children and their subtrees are excluded.
    """
    deadline = time.monotonic() + timeout
    main_result = None
    try:
        if platform.system() != "Linux":
            os.killpg(main_pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError as error:
        main_result = wait_for_exited_group(main_pid, main_finished, deadline, error)
        main_finished = main_finished or main_result is not None
    except Exception as error:
        raise DescendantsSurvived("step process group could not be stopped") from error
    while True:
        remaining = descendant_ids(excluded, deadline)
        if platform.system() == "Linux":
            try:
                remaining = {
                    pid for pid in remaining if process_uid(pid) in LANE_UIDS[lane]
                }
            except Exception as error:
                raise DescendantsSurvived(
                    "step descendant identity could not be inspected"
                ) from error
        if not main_finished:
            remaining.add(main_pid)
        if not remaining:
            return main_result
        for pid in remaining:
            try:
                if platform.system() == "Linux":
                    kill_lane_process(pid, lane)
                else:
                    os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except Exception as error:
                raise DescendantsSurvived(
                    "step descendant could not be stopped"
                ) from error
            try:
                waited, status, usage = os.wait4(pid, os.WNOHANG)
            except ChildProcessError:
                # An intermediate parent still owns it; the next pass adopts it.
                continue
            if waited and pid == main_pid:
                main_finished = True
                main_result = (os.waitstatus_to_exitcode(status), usage)
        if time.monotonic() >= deadline:
            raise DescendantsSurvived("step descendants survived the 2-second cleanup")
        time.sleep(0.01)
