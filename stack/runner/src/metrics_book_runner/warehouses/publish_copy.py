"""Copy or hash the files a generation serves, in a process the supervisor can kill.

A blocked read or fsync cannot be interrupted from inside a process. The
supervisor runs this file by path under `python -I` and stops waiting when no
byte has moved. It imports only the standard library, so it starts quickly and
never loads project or package code.

Two modes, one walk (docs/specs/2026-12-09-ducklake-marts.md, D4 3.4):
- `copy` reads each file of the lake's data folder, which a step wrote, and
  writes it into a mart folder of the generation being built;
- `hash` reads copies already sealed in a generation and returns their digests.

Every source is reached from a directory descriptor the supervisor opened and
pinned. The walk opens each folder with O_NOFOLLOW|O_DIRECTORY on the same
device as the root, and the file with O_NOFOLLOW|O_NONBLOCK, so a symlink or a
mount crossing a step planted is refused. A path segment is never absolute, `..`
or empty. A source must be a regular file with one link, owned by the expected
uid, and its size is the one the catalog recorded.
"""

import errno
import hashlib
import json
import os
import resource
import stat
import sys
from collections.abc import Callable, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any

CHUNK_BYTES = 1024 * 1024
# Flushing often keeps the final fsync short, so a slow disk still shows progress.
SYNC_BYTES = 16 * CHUNK_BYTES
PARQUET_MODE = 0o640
FOLDER_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
SOURCE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
TARGET_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
OPEN_FILE_LIMIT = 65536
MODES = ("copy", "hash")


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
    hashed: Future[None] | None = None
    # Hashing takes as long as writing, so it runs beside it, one chunk behind.
    with ThreadPoolExecutor(1) as beside:
        while done < size:
            if on_chunk is not None:
                on_chunk()
            chunk = os.pread(descriptor, min(CHUNK_BYTES, size - done), done)
            if not chunk:
                raise ShortReadError
            if hashed is not None:
                hashed.result()
            if digest is not None:
                hashed = beside.submit(digest.update, chunk)
            if output is not None:
                view = memoryview(chunk)
                while view:
                    view = view[os.write(output, view) :]
                unsynced += len(chunk)
                if unsynced >= SYNC_BYTES:
                    os.fsync(output)
                    unsynced = 0
            done += len(chunk)
        if hashed is not None:
            hashed.result()
    if on_chunk is not None:
        on_chunk()
    return digest.hexdigest() if digest is not None else ""


def segment(field: str, value: object) -> str:
    """One path segment, never absolute, `..`, empty or carrying a separator."""
    if (
        not isinstance(value, str)
        or value in ("", ".", "..")
        or "/" in value
        or "\x00" in value
    ):
        raise CopyRefusedError("export_changed", field, 0, rule_key="export_path")
    return value


def open_source(
    root: int,
    segments: Sequence[object],
    field: str,
    *,
    size: int,
    owner: int,
    mode: int | None,
) -> tuple[int, int]:
    """Walk segments from root and open the file the last one names."""
    names = [segment(field, name) for name in segments]
    if not names:
        raise CopyRefusedError("export_changed", field, 0, rule_key="export_path")
    device = os.fstat(root).st_dev
    current, opened = root, []
    try:
        for name in names[:-1]:
            current = os.open(name, FOLDER_FLAGS, dir_fd=current)
            opened.append(current)
            if os.fstat(current).st_dev != device:
                raise CopyRefusedError(
                    "export_changed", field, 0, rule_key="export_mount"
                )
        descriptor = os.open(names[-1], SOURCE_FLAGS, dir_fd=current)
    finally:
        for folder in opened:
            os.close(folder)
    info = os.fstat(descriptor)
    try:
        if not stat.S_ISREG(info.st_mode):
            raise CopyRefusedError("export_changed", field, stat.S_IFMT(info.st_mode))
        if info.st_dev != device:
            raise CopyRefusedError("export_changed", field, 0, rule_key="export_mount")
        if info.st_nlink != 1:
            raise CopyRefusedError("export_changed", field, info.st_nlink)
        if info.st_uid != owner:
            raise CopyRefusedError(
                "export_changed", field + ".uid", info.st_uid, rule_key="export_uid"
            )
        if mode is not None and stat.S_IMODE(info.st_mode) != mode:
            raise CopyRefusedError(
                "export_changed",
                field + ".mode",
                stat.S_IMODE(info.st_mode),
                rule_key="export_mode",
            )
        if info.st_size != size:
            raise CopyRefusedError("export_changed", field + ".size", info.st_size)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor, info.st_size


def capture(request: dict[str, Any], progress: Callable[[], None]) -> object:
    mode = request["mode"]
    if mode not in MODES:
        raise CopyRefusedError("export_copy_failed", "copy_mode", 0)
    root, staged, files = request["root"], request["staged"], request["files"]
    limit, margin = request["max_bytes"], request["margin_bytes"]
    owner = request["owner"]
    copying = mode == "copy"
    if copying and staged is None:
        raise CopyRefusedError("export_copy_failed", "copy_staged", 0)
    sources: dict[str, tuple[int, int]] = {}
    try:
        for item in files:
            mart, name = segment("mart", item["mart"]), segment("file", item["file"])
            field = f"{mart}/{name}"
            if field in sources:
                raise CopyRefusedError("export_changed", field, 0)
            sources[field] = open_source(
                root,
                item["path"],
                field,
                size=item["size"],
                owner=owner,
                mode=None if copying else PARQUET_MODE,
            )
        # The logical size counts: a sparse source becomes real blocks in its copy.
        total = sum(size for _, size in sources.values())
        if copying and total > limit:
            raise CopyRefusedError("export_bounds", "export_bytes", total)
        if copying:
            volume = os.fstatvfs(staged)
            free = volume.f_bavail * volume.f_frsize
            if free < total + margin:
                raise CopyRefusedError("export_disk_space", "free_bytes", free)
        return write_all(request, sources, progress)
    finally:
        for source, _ in sources.values():
            os.close(source)


def write_all(
    request: dict[str, Any],
    sources: dict[str, tuple[int, int]],
    progress: Callable[[], None],
) -> dict[str, dict[str, str | int]]:
    copying, staged = request["mode"] == "copy", request["staged"]
    wanted = {item["mart"] + "/" + item["file"]: item for item in request["files"]}
    folders: dict[str, int] = {}
    fingerprints: dict[str, dict[str, str | int]] = {}
    try:
        for field, (source, size) in sources.items():
            fingerprint = bool(wanted[field]["hash"])
            try:
                if not copying:
                    digest = hash_file(source, size, on_chunk=progress)
                else:
                    mart, _, name = field.partition("/")
                    if mart not in folders:
                        folders[mart] = os.open(mart, FOLDER_FLAGS, dir_fd=staged)
                    target = os.open(
                        name, TARGET_FLAGS, PARQUET_MODE, dir_fd=folders[mart]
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
                raise CopyRefusedError("export_changed", field, size) from None
            fingerprints[field] = {"size": size, "sha256": digest}
            progress()
        for folder in folders.values():
            os.fsync(folder)
    finally:
        for folder in folders.values():
            os.close(folder)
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
        # An unwalkable path is a planted link or a missing file, not a full disk.
        changed = error.errno in (errno.ELOOP, errno.ENOENT, errno.ENOTDIR)
        return {
            "code": "export_changed"
            if changed
            else "export_disk_full"
            if full
            else "export_copy_failed",
            "field": error.filename if isinstance(error.filename, str) else "marts",
            "value": error.errno or 0,
        }


def raise_open_file_limit() -> None:
    """Capture opens every source before the first byte moves, so a first publish
    of a large lake holds one descriptor per file; the soft limit is 1024 by
    default in a container."""
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    wanted = (
        min(hard, OPEN_FILE_LIMIT)
        if hard != resource.RLIM_INFINITY
        else OPEN_FILE_LIMIT
    )
    if soft < wanted:
        resource.setrlimit(resource.RLIMIT_NOFILE, (wanted, hard))


def main() -> None:
    raise_open_file_limit()

    def progress() -> None:
        os.write(1, b".")

    result = answer(sys.stdin.read(), progress)
    os.write(1, b"\n" + json.dumps(result).encode() + b"\n")


if __name__ == "__main__":
    main()
