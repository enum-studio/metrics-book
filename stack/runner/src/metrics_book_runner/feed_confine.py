"""Take from the process that fetches a feed what it does not need to do that.

It needs sockets, threads for the name lookup and files to read, so the filter of an
action's handler does not fit. This one lets every call through but those that start
another process or program, signal one, or change one from outside, and those that leave
memory, a folder or a link behind. So the worker ends all of it by ending one process.
"""

import ctypes
import errno
import os
import platform
import resource
from typing import Final

from metrics_book.handlers.confine import (
    ConfinementError,
    Program,
    install_filter,
)

# x86_64 and aarch64 numbers. aarch64 does without some of the older calls.
_REFUSED: Final[dict[str, tuple[int | None, int | None]]] = {
    "fork": (57, None),
    "vfork": (58, None),
    "execve": (59, 221),
    "execveat": (322, 281),
    "kill": (62, 129),
    "tkill": (200, 130),
    "tgkill": (234, 131),
    "rt_sigqueueinfo": (129, 138),
    "rt_tgsigqueueinfo": (297, 240),
    "pidfd_send_signal": (424, 424),
    "ptrace": (101, 117),
    "process_vm_readv": (310, 270),
    "process_vm_writev": (311, 271),
    "prlimit64": (302, 261),
    # Kernel memory that outlives the process.
    "shmget": (29, 194),
    "semget": (64, 190),
    "msgget": (68, 186),
    "mq_open": (240, 180),
    "mkdir": (83, None),
    "mkdirat": (258, 34),
    "symlink": (88, None),
    "symlinkat": (266, 36),
    "link": (86, None),
    "linkat": (265, 37),
    "mknod": (133, None),
    "mknodat": (259, 33),
    # Its queue would do the calls above without asking this filter.
    "io_uring_setup": (425, 425),
    "io_uring_enter": (426, 426),
    "io_uring_register": (427, 427),
}
_CLONE: Final = (56, 220)
_CLONE3: Final = 435
_THREAD: Final = 0x00010000  # CLONE_THREAD, in the flags, its first argument
# The audit names of the two machines, and which column above is theirs.
_MACHINES: Final = {"x86_64": (0xC000003E, 0), "aarch64": (0xC00000B7, 1)}

_LOAD, _EQUAL, _AT_LEAST, _HAS, _RETURN = 0x20, 0x15, 0x35, 0x45, 0x06
_ALLOW, _KILL = 0x7FFF0000, 0x80000000
_REFUSE = 0x00050000 | errno.EPERM
# The C library then starts a thread by clone, whose flags a filter can read.
_NO_SUCH_CALL = 0x00050000 | 38
# x86_64 takes a second set of numbers with this bit.
_OTHER_NUMBERS: Final = 0x40000000

MEMORY_BYTES: Final = 1024 * 1024 * 1024


def filter_program(machine: str) -> Program:
    if machine not in _MACHINES:
        raise ConfinementError(f"no filter for {machine}")
    architecture, column = _MACHINES[machine]
    program: Program = [
        (_LOAD, 0, 0, 4),
        (_EQUAL, 1, 0, architecture),
        (_RETURN, 0, 0, _KILL),
        (_LOAD, 0, 0, 0),
        (_AT_LEAST, 0, 1, _OTHER_NUMBERS),
        (_RETURN, 0, 0, _KILL),
        (_EQUAL, 0, 1, _CLONE3),
        (_RETURN, 0, 0, _NO_SUCH_CALL),
    ]
    for numbers in _REFUSED.values():
        if (number := numbers[column]) is not None:
            program += [(_EQUAL, 0, 1, number), (_RETURN, 0, 0, _REFUSE)]
    return [
        *program,
        (_EQUAL, 0, 3, _CLONE[column]),
        (_LOAD, 0, 0, 16),
        (_HAS, 1, 0, _THREAD),
        (_RETURN, 0, 0, _REFUSE),
        (_RETURN, 0, 0, _ALLOW),
    ]


def confine() -> None:
    """Called once, before the app's address is known."""
    for kind, most in (
        (resource.RLIMIT_FSIZE, 0),
        (resource.RLIMIT_AS, MEMORY_BYTES),
    ):
        hard = resource.getrlimit(kind)[1]
        limit = most if hard == resource.RLIM_INFINITY else min(most, hard)
        resource.setrlimit(kind, (limit, limit))
    libc = install_filter(filter_program(platform.machine()))
    # Asked, not assumed. Signal 0 to itself worked a moment ago.
    ctypes.set_errno(0)
    if libc.kill(os.getpid(), 0) != -1 or ctypes.get_errno() != errno.EPERM:
        raise ConfinementError("the filter does not hold")
