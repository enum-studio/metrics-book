"""Take a handler's process every right it does not need, before it runs a line.

On Linux the kernel does it: a seccomp filter lets through the calls an interpreter
needs to compute, to read and write what is already open, and to end. Every other call
answers "not permitted": a socket, a file, a process, a signal, another process's
memory. A process without rights may install one, and cannot remove it. No container
setting is needed or changed.

Elsewhere, on a developer's own machine, only the interpreter's audit hook refuses
them. That shows an author what will happen; it does not hold against hostile code.
"""

import ctypes
import errno
import platform
import resource
import sys

# x86_64 and aarch64 numbers. No clone, so no thread and no process either.
_ALLOWED = {
    "read": (0, 63),
    "write": (1, 64),
    "readv": (19, 65),
    "writev": (20, 66),
    "close": (3, 57),
    "fstat": (5, 80),
    "lseek": (8, 62),
    "mmap": (9, 222),
    "mprotect": (10, 226),
    "munmap": (11, 215),
    "brk": (12, 214),
    "mremap": (25, 216),
    "madvise": (28, 233),
    "rt_sigaction": (13, 134),
    "rt_sigprocmask": (14, 135),
    "rt_sigreturn": (15, 139),
    "sigaltstack": (131, 132),
    "futex": (202, 98),
    "sched_yield": (24, 124),
    "restart_syscall": (219, 128),
    "nanosleep": (35, 101),
    "clock_nanosleep": (230, 115),
    "clock_gettime": (228, 113),
    "clock_getres": (229, 114),
    "gettimeofday": (96, 169),
    "getpid": (39, 172),
    "getrandom": (318, 278),
    "exit": (60, 93),
    "exit_group": (231, 94),
}
# The audit names of the two machines, and which column above is theirs.
_MACHINES = {"x86_64": (0xC000003E, 0), "aarch64": (0xC00000B7, 1)}

_LOAD, _EQUAL, _RETURN = 0x20, 0x15, 0x06
_ALLOW, _REFUSE, _KILL = 0x7FFF0000, 0x00050001, 0x80000000  # refuse with EPERM
_SET_DUMPABLE, _SET_SECCOMP, _SET_NO_NEW_PRIVS = 4, 22, 38
_FILTER_MODE = 2

MEMORY_BYTES = 512 * 1024 * 1024


class ConfinementError(Exception):
    """A right could not be taken away, so the handler must not run."""


class _Instruction(ctypes.Structure):
    _fields_ = [
        ("code", ctypes.c_ushort),
        ("if_true", ctypes.c_ubyte),
        ("if_false", ctypes.c_ubyte),
        ("value", ctypes.c_uint32),
    ]


class _Program(ctypes.Structure):
    _fields_ = [
        ("length", ctypes.c_ushort),
        ("instructions", ctypes.POINTER(_Instruction)),
    ]


# One instruction of a filter: its code, the jump if true and if false, and a value.
Program = list[tuple[int, int, int, int]]


def filter_program(machine: str) -> Program:
    if machine not in _MACHINES:
        raise ConfinementError(f"no filter for {machine}")
    architecture, column = _MACHINES[machine]
    program = [
        (_LOAD, 0, 0, 4),
        (_EQUAL, 1, 0, architecture),
        (_RETURN, 0, 0, _KILL),
        (_LOAD, 0, 0, 0),
    ]
    for numbers in _ALLOWED.values():
        program += [(_EQUAL, 0, 1, numbers[column]), (_RETURN, 0, 0, _ALLOW)]
    return [*program, (_RETURN, 0, 0, _REFUSE)]


def _limit(kind: int, most: int) -> None:
    hard = resource.getrlimit(kind)[1]
    if hard != resource.RLIM_INFINITY:
        most = min(most, hard)
    resource.setrlimit(kind, (most, most))


def _refuse_event(event: str, _: tuple[object, ...]) -> None:
    if event in ("open", "import") or event.startswith(
        ("os.", "socket.", "subprocess.", "ctypes.", "shutil.", "signal.")
    ):
        raise PermissionError(
            "A handler has no file, network, process or module of its own. "
            "It reaches a service with call(...)"
        )


def confine() -> None:
    """Called once, after every module the handler may use is loaded."""
    linux = platform.system() == "Linux"
    _limit(resource.RLIMIT_NOFILE, 3)
    _limit(resource.RLIMIT_FSIZE, 0)
    _limit(resource.RLIMIT_NPROC, 0)
    if linux:
        # macOS refuses this one.
        _limit(resource.RLIMIT_AS, MEMORY_BYTES)
        _filter_calls(platform.machine())
    # Last: it would refuse the lines above.
    sys.addaudithook(_refuse_event)


def install_filter(program: Program) -> ctypes.CDLL:
    """The filter on this process for good; the C library, to ask whether it holds."""
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [ctypes.c_int, *[ctypes.c_ulong] * 4]
    instructions = (_Instruction * len(program))(
        *(_Instruction(*each) for each in program)
    )
    filters = _Program(len(program), instructions)
    if (
        libc.prctl(_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
        or libc.prctl(_SET_DUMPABLE, 0, 0, 0, 0)
        or libc.prctl(_SET_SECCOMP, _FILTER_MODE, ctypes.addressof(filters), 0, 0)
    ):
        raise ConfinementError("the filter was refused")
    return libc


def _filter_calls(machine: str) -> None:
    libc = install_filter(filter_program(machine))
    # Asked, not assumed: a socket and a file, each of which worked a moment ago.
    attempts: tuple[tuple[str, tuple[object, ...]], ...] = (
        ("socket", (1, 1, 0)),
        ("open", (b"/", 0)),
    )
    for name, arguments in attempts:
        ctypes.set_errno(0)
        if libc[name](*arguments) != -1 or ctypes.get_errno() != errno.EPERM:
            raise ConfinementError("the filter does not hold")
