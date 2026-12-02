"""Run in anfra's process namespace: prints, as JSON, how anfra holds a file and
what a second process may still do with it. DuckDB locks its whole file with
fcntl, for writing when read-write and for reading when read-only; lockf()
takes the same locks, so it is refused exactly when a second DuckDB would be."""

import fcntl
import json
import os
import sys

path = sys.argv[1]
holders = []
# Not this process: listing its own fds opens one that is closed before it is read.
for pid in set(filter(str.isdigit, os.listdir("/proc"))) - {str(os.getpid())}:
    for fd in os.listdir(f"/proc/{pid}/fd"):
        if os.readlink(f"/proc/{pid}/fd/{fd}") == path:
            with open(f"/proc/{pid}/fdinfo/{fd}") as fdinfo:
                flags = int(fdinfo.read().split("flags:")[1].split()[0], 8)
            with open(f"/proc/{pid}/comm") as comm:
                process = comm.read().strip()
            access = flags & os.O_ACCMODE
            holders.append({"process": process, "read_write": access == os.O_RDWR})

inode = os.stat(path).st_ino
with open("/proc/locks") as proc_locks:
    # A line reads "1: POSIX  ADVISORY  WRITE 35 00:2b:1234 0 EOF".
    locks = [
        line.split()[3] for line in proc_locks if line.split()[5].endswith(f":{inode}")
    ]

second_process = {}
opened = os.open(path, os.O_RDWR)
for name, mode in (("read_lock", fcntl.LOCK_SH), ("write_lock", fcntl.LOCK_EX)):
    try:
        fcntl.lockf(opened, mode | fcntl.LOCK_NB)
    except OSError as error:
        second_process[name] = f"refused: {error.strerror}"
    else:
        second_process[name] = "granted"
        fcntl.lockf(opened, fcntl.LOCK_UN)
os.close(opened)

answer = {"holders": holders, "locks": locks, "second_process": second_process}
print(json.dumps(answer))
