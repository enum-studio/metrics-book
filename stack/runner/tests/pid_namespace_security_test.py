"""The lane broadcast's guard: kill(-1) only in the container's own PID namespace."""

import os
from pathlib import Path

import pytest

from metrics_book_runner.descendants import INITIAL_PID_NAMESPACE, pid_namespace_is_own

OWN = b"0::/\n"
# How a private cgroup namespace shows a process outside the container.
OUTSIDE = b"0::/../..\n"
NESTED_NAMESPACE = "pid:[4026532916]"


def synthetic_proc(
    root: Path,
    processes: dict[int, bytes],
    *,
    namespace: str = NESTED_NAMESPACE,
    self_pid: int | None = None,
) -> Path:
    """A /proc holding this process and the given ones, each with its cgroup."""
    proc = root / "proc"
    proc.mkdir()
    pid = os.getpid() if self_pid is None else self_pid
    for number, cgroup in {pid: OWN, **processes}.items():
        (proc / str(number)).mkdir()
        (proc / str(number) / "cgroup").write_bytes(cgroup)
    (proc / str(pid) / "ns").mkdir()
    (proc / str(pid) / "ns" / "pid").symlink_to(namespace)
    (proc / "self").symlink_to(str(pid))
    return proc


def test_the_containers_own_namespace_allows_the_broadcast(tmp_path: Path) -> None:
    assert pid_namespace_is_own(synthetic_proc(tmp_path, {1: OWN, 7: OWN}))


def test_the_kernels_first_namespace_refuses(tmp_path: Path) -> None:
    proc = synthetic_proc(tmp_path, {1: OWN}, namespace=INITIAL_PID_NAMESPACE)
    assert not pid_namespace_is_own(proc)


def test_a_nested_daemons_host_namespace_refuses(tmp_path: Path) -> None:
    # Docker in Docker: --pid=host is not the kernel's first namespace, but its
    # init and every other container's processes sit outside this cgroup.
    assert not pid_namespace_is_own(synthetic_proc(tmp_path, {1: OUTSIDE}))


def test_any_process_outside_the_container_refuses(tmp_path: Path) -> None:
    # Another container joined this namespace with --pid=container:<jobs>.
    proc = synthetic_proc(tmp_path, {1: OWN, 7: OWN, 40: b"0::/../other\n"})
    assert not pid_namespace_is_own(proc)


def test_another_namespaces_procfs_refuses(tmp_path: Path) -> None:
    proc = synthetic_proc(tmp_path, {1: OWN}, self_pid=os.getpid() + 1)
    assert not pid_namespace_is_own(proc)


@pytest.mark.parametrize("damage", ["no_init", "empty_cgroup", "unreadable", "no_ns"])
def test_every_failed_read_refuses(tmp_path: Path, damage: str) -> None:
    proc = synthetic_proc(tmp_path, {1: OWN, 7: OWN})
    own = proc / str(os.getpid())
    if damage == "no_init":
        (proc / "1" / "cgroup").unlink()
    elif damage == "empty_cgroup":
        (own / "cgroup").write_bytes(b"")
        (proc / "1" / "cgroup").write_bytes(b"")
        (proc / "7" / "cgroup").write_bytes(b"")
    elif damage == "unreadable":
        # Any error but the process having ended fails closed.
        (proc / "7" / "cgroup").unlink()
        (proc / "7" / "cgroup").mkdir()
    else:
        (own / "ns" / "pid").unlink()
    assert not pid_namespace_is_own(proc)


def test_a_process_that_ended_after_the_listing_is_skipped(tmp_path: Path) -> None:
    proc = synthetic_proc(tmp_path, {1: OWN, 7: OWN})
    (proc / "7" / "cgroup").unlink()
    assert pid_namespace_is_own(proc)
