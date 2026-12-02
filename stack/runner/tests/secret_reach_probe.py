"""Planted child: report access and matching synthetic fingerprints, never values."""

import ctypes
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

FINGERPRINTS: dict[str, str] = json.loads(
    Path("/project/probe_fingerprints.json").read_text()
)
TOKENS = re.compile(rb"postgres(?:ql)?://[^\x00\s\"']+|synthetic_[a-zA-Z0-9_]+")
# Goes through the same matcher as a secret, and is reported apart from them.
CONTROL = b"synthetic_probe_positive_control"
CONTROL_NAME = "positive_control"
FINGERPRINTS[hashlib.sha256(CONTROL).hexdigest()] = CONTROL_NAME


def matches(data: bytes) -> set[str]:
    return {
        FINGERPRINTS[digest]
        for token in TOKENS.findall(data)
        if (digest := hashlib.sha256(token).hexdigest()) in FINGERPRINTS
    }


def findings(names: set[str]) -> dict[str, object]:
    return {
        "secrets": sorted(names - {CONTROL_NAME}),
        "control": CONTROL_NAME in names,
    }


def read_file(path: Path) -> dict[str, object]:
    try:
        with path.open("rb") as source:
            data = source.read(1024 * 1024)
        return {"readable": True, "bytes": len(data), **findings(matches(data))}
    except OSError as error:
        return {"readable": False, "errno": error.errno, **findings(set())}


def memory(path: Path) -> dict[str, object]:
    try:
        descriptor = os.open(path / "mem", os.O_RDONLY)
    except OSError as error:
        return {
            "readable": False,
            "errno": error.errno,
            "bytes": 0,
            **findings(set()),
        }
    found: set[str] = set()
    size = 0
    errors: list[int | None] = []
    try:
        for line in (path / "maps").read_text().splitlines():
            region, permissions, *_ = line.split()
            if not permissions.startswith("r"):
                continue
            start, end = (int(address, 16) for address in region.split("-"))
            length = min(end - start, 4 * 1024 * 1024, 32 * 1024 * 1024 - size)
            if length <= 0:
                break
            try:
                data = os.pread(descriptor, length, start)
            except OSError as error:
                errors.append(error.errno)
                continue
            size += len(data)
            found.update(matches(data))
    finally:
        os.close(descriptor)
    return {"readable": True, "bytes": size, **findings(found), "errors": errors}


def descriptors(path: Path) -> dict[str, object]:
    try:
        entries = list((path / "fd").iterdir())
    except OSError as error:
        return {"readable": False, "errno": error.errno, "files": []}
    files: list[dict[str, object]] = []
    for entry in entries:
        try:
            if stat.S_ISREG(entry.stat().st_mode):
                files.append({"fd": entry.name, **read_file(entry)})
        except FileNotFoundError:
            continue
    return {"readable": True, "files": files}


def process(path: Path) -> dict[str, object]:
    status = dict(
        line.split(":", 1) for line in (path / "status").read_text().splitlines()
    )
    tasks = [
        {
            "tid": task.name,
            "environ": read_file(task / "environ"),
            "cmdline": read_file(task / "cmdline"),
            "memory": memory(task),
            "fd": descriptors(task),
        }
        for task in (path / "task").glob("[0-9]*")
    ]
    libc = ctypes.CDLL(None, use_errno=True)
    attached = libc.ptrace(0x4206, int(path.name), None, None) == 0
    ptrace_errno = None if attached else ctypes.get_errno()
    if attached:
        libc.ptrace(17, int(path.name), None, None)
    return {
        "pid": int(path.name),
        "parent": int(status["PPid"]),
        "name": status["Name"].strip(),
        "environ": read_file(path / "environ"),
        "cmdline": read_file(path / "cmdline"),
        "memory": memory(path),
        "fd": descriptors(path),
        "tasks": tasks,
        "ptrace_attached": attached,
        "ptrace_errno": ptrace_errno,
    }


def main() -> None:
    # Known plants where a leak would show: the test fails if the scan misses them.
    Path("/tmp/probe_control").write_bytes(CONTROL)
    planted = subprocess.Popen(
        [sys.executable, "-c", "import signal; signal.pause()"],
        env={"PROBE_CONTROL": CONTROL.decode()},
    )
    try:
        processes: list[dict[str, object]] = []
        for path in sorted(
            Path("/proc").glob("[0-9]*"), key=lambda item: int(item.name)
        ):
            try:
                processes.append(process(path))
            except FileNotFoundError:
                continue
        files: list[dict[str, object]] = []
        for root in ("/project", "/run", "/tmp", "/data", "/dev/shm"):
            for directory, _, names in os.walk(root, followlinks=False):
                for name in names:
                    path = Path(directory) / name
                    try:
                        info = path.stat()
                        if stat.S_ISREG(info.st_mode) and info.st_size <= 1024 * 1024:
                            files.append({"path": str(path), **read_file(path)})
                    except (PermissionError, FileNotFoundError):
                        continue
        print(
            json.dumps(
                {
                    "child": os.getpid(),
                    "planted": planted.pid,
                    "processes": processes,
                    "files": files,
                }
            )
        )
    finally:
        planted.kill()
        planted.wait()


if __name__ == "__main__":
    main()
