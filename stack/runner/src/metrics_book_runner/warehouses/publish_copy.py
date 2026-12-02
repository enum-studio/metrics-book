"""Copy or hash every served mart, in a process the supervisor can kill.

A blocked read or fsync cannot be interrupted from inside a process. The
supervisor runs this file by path under `python -I` and stops waiting when no
byte has moved. It imports only the standard library, so it starts quickly and
never loads project or package code.
"""

import errno
import hashlib
import json
import os
import stat
import sys
from collections.abc import Callable
from typing import Any

CHUNK_BYTES = 1024 * 1024
# Flushing often keeps the final fsync short, so a slow disk still shows progress.
SYNC_BYTES = 16 * CHUNK_BYTES
PARQUET_MODE = 0o640
SOURCE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
TARGET_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW


class ShortReadError(Exception):
    pass


class CopyRefusedError(Exception):
    def __init__(
        self, code: str, field: str, value: int, *, rule_key: str | None = None
    ) -> None:
        super().__init__(code)
        self.code, self.field, self.value = code, field, value
        self.rule_key = rule_key or code


def hash_file(
    descriptor: int,
    size: int,
    *,
    output: int | None = None,
    on_chunk: Callable[[], None] | None = None,
    fingerprint: bool = True,
) -> str:
    """Copy the first size bytes to output when given; optionally return SHA256."""
    digest, done, unsynced = hashlib.sha256() if fingerprint else None, 0, 0
    while done < size:
        if on_chunk is not None:
            on_chunk()
        chunk = os.pread(descriptor, min(CHUNK_BYTES, size - done), done)
        if not chunk:
            raise ShortReadError
        if output is not None:
            view = memoryview(chunk)
            while view:
                view = view[os.write(output, view) :]
            unsynced += len(chunk)
            if unsynced >= SYNC_BYTES:
                os.fsync(output)
                unsynced = 0
        if digest is not None:
            digest.update(chunk)
        done += len(chunk)
    if on_chunk is not None:
        on_chunk()
    return digest.hexdigest() if digest is not None else ""


def open_source(name: str, parent: int, *, republish: bool) -> tuple[int, int]:
    field = name + ".parquet"
    descriptor = os.open(field, SOURCE_FLAGS, dir_fd=parent)
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode):
        raise CopyRefusedError("export_changed", field, stat.S_IFMT(info.st_mode))
    if info.st_nlink != 1:
        raise CopyRefusedError("export_changed", field, info.st_nlink)
    if republish and info.st_uid != os.geteuid():
        raise CopyRefusedError(
            "export_changed", field + ".uid", info.st_uid, rule_key="export_uid"
        )
    if republish and stat.S_IMODE(info.st_mode) != PARQUET_MODE:
        raise CopyRefusedError(
            "export_changed",
            field + ".mode",
            stat.S_IMODE(info.st_mode),
            rule_key="export_mode",
        )
    return descriptor, info.st_size


def capture(request: dict[str, Any], progress: Callable[[], None]) -> object:
    names, parent, staged = request["names"], request["parent"], request["staged"]
    limit, margin = request["max_bytes"], request["margin_bytes"]
    # The logical size counts: a sparse source becomes real blocks in its copy.
    sources = {
        name: open_source(name, parent, republish=staged is None) for name in names
    }
    total = sum(size for _, size in sources.values())
    if total > limit:
        raise CopyRefusedError("export_bounds", "export_bytes", total)
    if staged is not None:
        volume = os.fstatvfs(staged)
        free = volume.f_bavail * volume.f_frsize
        if free < total + margin:
            raise CopyRefusedError("export_disk_space", "free_bytes", free)
    fingerprints = {}
    for name, (source, size) in sources.items():
        fingerprint = name not in request.get("unhashed", ())
        try:
            if staged is None:
                digest = (
                    hash_file(source, size, on_chunk=progress) if fingerprint else ""
                )
            else:
                target = os.open(
                    name + ".parquet", TARGET_FLAGS, PARQUET_MODE, dir_fd=staged
                )
                try:
                    digest = hash_file(
                        source,
                        size,
                        output=target,
                        on_chunk=progress,
                        fingerprint=fingerprint,
                    )
                    os.fchmod(target, PARQUET_MODE)
                    os.fsync(target)
                finally:
                    os.close(target)
        except ShortReadError:
            raise CopyRefusedError("export_changed", name + ".parquet", size) from None
        fingerprints[name] = {"size": size, "sha256": digest}
        progress()
    return fingerprints


def answer(request: str, progress: Callable[[], None]) -> dict[str, object]:
    try:
        return {"files": capture(json.loads(request), progress)}
    except CopyRefusedError as error:
        return {
            "code": error.code,
            "field": error.field,
            "value": error.value,
            "rule_key": error.rule_key,
        }
    except OSError as error:
        full = error.errno in (errno.ENOSPC, errno.EDQUOT)
        return {
            "code": "export_disk_full" if full else "export_copy_failed",
            "field": error.filename if isinstance(error.filename, str) else "marts",
            "value": error.errno or 0,
        }


def main() -> None:
    def progress() -> None:
        os.write(1, b".")

    result = answer(sys.argv[1], progress)
    os.write(1, b"\n" + json.dumps(result).encode() + b"\n")


if __name__ == "__main__":
    main()
