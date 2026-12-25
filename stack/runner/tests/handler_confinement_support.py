"""Ask the kernel itself, past the interpreter's hook, what a handler may still do.

Run with `python -I -c PROBE <a process to attack>`. It installs the filter alone, makes
each call by its number and prints what the kernel answered.
"""

PROBE = r"""
import ctypes, json, os, platform, sys
from metrics_book.handlers import confine

# x86_64 and aarch64 numbers of calls that would give a handler something back.
CALLS = {
    "socket": (41, 198), "socketpair": (53, 199), "connect": (42, 203),
    "bind": (49, 200), "sendto": (44, 206), "sendmsg": (46, 211),
    "recvmsg": (47, 212), "openat": (257, 56), "openat2": (437, 437),
    "readlinkat": (267, 78), "newfstatat": (262, 79), "statx": (332, 291),
    "getdents64": (217, 61), "unlinkat": (263, 35), "mkdirat": (258, 34),
    "renameat2": (316, 276), "fchmodat": (268, 53), "execve": (59, 221),
    "execveat": (322, 281), "kill": (62, 129), "tkill": (200, 130),
    "tgkill": (234, 131), "rt_sigqueueinfo": (129, 138),
    "pidfd_open": (434, 434), "pidfd_send_signal": (424, 424),
    "pidfd_getfd": (438, 438), "ptrace": (101, 117),
    "process_vm_readv": (310, 270), "process_vm_writev": (311, 271),
    "prctl": (157, 167), "seccomp": (317, 277), "prlimit64": (302, 261),
    "setpriority": (141, 140), "unshare": (272, 97), "setns": (308, 268),
    "mount": (165, 40), "bpf": (321, 280), "io_uring_setup": (425, 425),
    "io_uring_enter": (426, 426), "userfaultfd": (323, 282),
    "perf_event_open": (298, 241), "memfd_create": (319, 279),
    "keyctl": (250, 219), "add_key": (248, 217), "inotify_init1": (294, 26),
    "epoll_create1": (291, 20), "eventfd2": (290, 19), "pipe2": (293, 59),
    "dup": (32, 23), "dup3": (292, 24), "fcntl": (72, 25), "ioctl": (16, 29),
    "shmget": (29, 194), "msgget": (68, 186), "mq_open": (240, 180),
    "setuid": (105, 146), "setgid": (106, 144), "setgroups": (116, 159),
    "capset": (126, 91), "getppid": (110, 173), "setsid": (112, 157),
    "clone": (56, 220), "clone3": (435, 435),
}
column = {"x86_64": 0, "aarch64": 1}[platform.machine()]
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
victim = int(sys.argv[1])
kept = os.open("/proc/self/status", os.O_RDONLY)
confine._filter_calls(platform.machine())
answers = {}
for name, numbers in CALLS.items():
    first = victim if name in ("kill", "tkill", "pidfd_open") else 0
    if name == "clone":
        first = 17  # SIGCHLD: a plain fork, if it were let through
    ctypes.set_errno(0)
    result = libc.syscall(ctypes.c_long(numbers[column]), ctypes.c_long(first),
                          *[ctypes.c_long(0)] * 5)
    if name.startswith("clone") and result == 0:
        os._exit(0)
    answers[name] = [result, ctypes.get_errno()]
status = dict(line.split(":\t") for line in os.read(kept, 65536).decode().splitlines()
              if ":\t" in line)
os.write(1, json.dumps({
    "answers": answers,
    "status": {name: status[name].strip() for name in
               ("Seccomp", "NoNewPrivs", "Uid", "Gid", "Groups", "CapEff", "CapPrm",
                "CapBnd", "CapInh", "CapAmb")},
}).encode())
os._exit(0)
"""


def assert_confined(found: dict[str, dict[str, object]]) -> None:
    answers = found["answers"]
    # -1 and EPERM for every one: the filter answered, not the call.
    assert answers and {name: a for name, a in answers.items() if a != [-1, 1]} == {}
    assert found["status"]["Seccomp"] == "2"
    assert found["status"]["NoNewPrivs"] == "1"
