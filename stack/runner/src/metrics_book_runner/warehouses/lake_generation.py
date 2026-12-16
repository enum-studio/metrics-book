"""A generation's folder on the marts volume, as publish builds and later reads it.

docs/specs/2026-12-09-ducklake-marts.md, D4 3.4 and 3.5, D5 and D11:

```
MARTS_URI/<run_id>/       2750, the supervisor's
  .lake.ducklake          the catalog at the served snapshot, 0600
  .marts.json             the marts, 0644
  .publication.json       the record: schema and files per mart, 0644
  .empty.parquet          0640; no rows, named beside a mart's only file so
                          DuckDB reads that file on every thread
  <mart>/                 2750, sealed before any file lands in it
  <mart>/<n>.parquet      0640; unchanged files are hardlinks shared with older
                          generations, a sync-read mart's files are copies
  .serve/                 2750
  .serve/serve.duckdb     0640; the marts as DuckDB tables, its size and digest
                          in the record, or in .tables.json when the worker
                          made it after the publish (serve_tables.py)
  .tables.json            0644
```

Nothing here opens a file a step can write. A link source is a file of a sealed
generation the supervisor owns, whose record carries no digest and whose inode has
no extended ACL, so an export copy a sync can read is never linked from.
"""

import errno
import json
import os
import stat
import struct
from collections import Counter
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from metrics_book_runner.artifacts import ArtifactError, directory

FOLDER_MODE = 0o2750
FILE_MODE = 0o640
MARKER_MODE = 0o644
CATALOG_MODE = 0o600
CATALOG_COPY = ".lake.ducklake"
RECORD_FILE = ".publication.json"
MARTS_FILE = ".marts.json"
EMPTY_FILE = ".empty.parquet"
RECORD_BYTES = 64 * 1024 * 1024
FOLDER_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
ACL_ATTRIBUTE = "system.posix_acl_access"


@dataclass(frozen=True)
class Source:
    """A file of a kept generation that a new generation may link."""

    run: str
    mart: str
    file: str


def has_extended_acl(descriptor: int) -> bool:
    """True when the inode names anyone with access, as a sync's read grant does.

    The marts root's default ACL gives uid 1003 no permission on every inode
    created beneath it, so a named entry that grants nothing is not a grant."""
    getter = getattr(os, "getxattr", None)
    if not callable(getter):
        return False
    try:
        value = getter(f"/proc/self/fd/{descriptor}", ACL_ATTRIBUTE)
    except OSError as error:
        if error.errno in (errno.ENODATA, errno.ENOTSUP):
            return False
        raise
    try:
        entries = struct.iter_unpack("<HHI", value[4:])
        return any(
            tag in (2, 8) and permissions != 0 for tag, permissions, _ in entries
        )
    except struct.error:
        return True


def write_file(parent: int, name: str, data: bytes, mode: int) -> None:
    """A new file of the supervisor's, written whole and flushed."""
    descriptor = os.open(
        name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=parent
    )
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(descriptor, view) :]
        os.fchmod(descriptor, mode)
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def read_record(parent: int, owner: int) -> dict[str, Any]:
    """A generation's `.publication.json`, which only the supervisor writes."""
    descriptor = os.open(RECORD_FILE, FILE_FLAGS, dir_fd=parent)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid != owner
            or stat.S_IMODE(info.st_mode) != MARKER_MODE
            or info.st_size > RECORD_BYTES
        ):
            raise ArtifactError("a record is a sealed regular file")
        document = json.loads(stream.read(RECORD_BYTES + 1))
    if not isinstance(document, dict):
        raise ArtifactError("a record is an object")
    return document


def seal_mart_folders(staged: int, names: Iterable[str]) -> dict[str, int]:
    """Each `<mart>/` made private and set to 2750 before any file lands in it."""
    folders: dict[str, int] = {}
    try:
        for name in names:
            os.mkdir(name, 0o700, dir_fd=staged)
            descriptor = os.open(name, FOLDER_FLAGS, dir_fd=staged)
            folders[name] = descriptor
            os.fchmod(descriptor, FOLDER_MODE)
    except BaseException:
        close_all(folders)
        raise
    return folders


def close_all(folders: Mapping[str, int]) -> None:
    for descriptor in folders.values():
        os.close(descriptor)


def record_files(record: Mapping[str, Any]) -> dict[tuple[str, str], list[Any]]:
    """What a record says each (mart, lake path) is, for link lookups."""
    result: dict[tuple[str, str], list[Any]] = {}
    files = record.get("files")
    if not isinstance(files, dict):
        return result
    for mart, items in files.items():
        if not isinstance(items, list):
            continue
        for item in items:
            if isinstance(item, dict) and isinstance(item.get("path"), str):
                result.setdefault((str(mart), item["path"]), []).append(item)
    return result


def link_sources(
    marts: Path, runs: Sequence[str], owner: int
) -> dict[tuple[str, str, int], Source]:
    """The files of kept generations a new one may hardlink, newest first.

    A record without a digest names a file no sync reads, so its inode carries no
    export ACL. A generation whose record or folder is not what publish wrote is
    skipped: it is not a source, and nothing about it refuses the publish."""
    found: dict[tuple[str, str, int], Source] = {}
    for run in reversed(runs):
        try:
            with directory((marts / run).absolute()) as parent:
                info = os.fstat(parent)
                if info.st_uid != owner or stat.S_IMODE(info.st_mode) != FOLDER_MODE:
                    continue
                record = read_record(parent, owner)
        except (OSError, ArtifactError, ValueError, RecursionError):
            continue
        for (mart, path), items in record_files(record).items():
            for item in items:
                if item.get("sha256") == "" and type(item.get("size")) is int:
                    found.setdefault(
                        (mart, path, item["size"]), Source(run, mart, str(item["file"]))
                    )
    return found


def link_file(
    marts: Path,
    source: Source,
    target: int,
    name: str,
    *,
    size: int,
    owner: int,
) -> bool:
    """Hardlinks a sealed file into the new mart folder; false when it is not one."""
    try:
        with directory((marts / source.run / source.mart).absolute()) as folder:
            info = os.fstat(folder)
            if info.st_uid != owner or stat.S_IMODE(info.st_mode) != FOLDER_MODE:
                return False
            descriptor = os.open(source.file, FILE_FLAGS, dir_fd=folder)
            try:
                found = os.fstat(descriptor)
                if (
                    not stat.S_ISREG(found.st_mode)
                    or found.st_uid != owner
                    or stat.S_IMODE(found.st_mode) != FILE_MODE
                    or found.st_size != size
                    or has_extended_acl(descriptor)
                ):
                    return False
                os.link(
                    source.file,
                    name,
                    src_dir_fd=folder,
                    dst_dir_fd=target,
                    follow_symlinks=False,
                )
            finally:
                os.close(descriptor)
    except (OSError, ArtifactError):
        return False
    return True


def name_counts(
    marts: Path, runs: Iterable[str], owner: int
) -> Counter[tuple[str, str]]:
    """How many generation folders name each (mart, lake path): the most links a
    shared file may have (D11). Every folder counts, kept, leased or in grace."""
    counts: Counter[tuple[str, str]] = Counter()
    for run in runs:
        try:
            with directory((marts / run).absolute()) as parent:
                record = read_record(parent, owner)
        except (OSError, ArtifactError, ValueError, RecursionError):
            continue
        counts.update(record_files(record).keys())
    return counts


def has_empty_file(generation: Path, owner: int) -> bool:
    """Whether a generation's empty file is the one publish sealed. A run published
    before this file was kept has none."""
    try:
        with directory(generation.absolute()) as parent:
            info = os.stat(EMPTY_FILE, dir_fd=parent, follow_symlinks=False)
    except (OSError, ArtifactError):
        return False
    return (
        stat.S_ISREG(info.st_mode)
        and info.st_uid == owner
        and info.st_nlink == 1
        and stat.S_IMODE(info.st_mode) == FILE_MODE
    )


def check_generation(
    marts: Path,
    run: str,
    names: Collection[str],
    record: Mapping[str, Any],
    owner: int,
    counts: Mapping[tuple[str, str], int],
) -> bool:
    """True when every folder and file of a generation is what publish sealed:
    supervisor-owned, the modes of D5, copies with one link and shared files with
    no more links than folders that name them. Rollback and prune rely on it."""
    try:
        with directory((marts / run).absolute()) as parent:
            top = os.fstat(parent)
            if top.st_uid != owner or stat.S_IMODE(top.st_mode) != FOLDER_MODE:
                return False
            for name, mode in (
                (MARTS_FILE, MARKER_MODE),
                (RECORD_FILE, MARKER_MODE),
                (CATALOG_COPY, CATALOG_MODE),
            ):
                info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if (
                    not stat.S_ISREG(info.st_mode)
                    or info.st_uid != owner
                    or info.st_nlink != 1
                    or stat.S_IMODE(info.st_mode) != mode
                ):
                    return False
            files = record.get("files")
            if not isinstance(files, dict):
                return False
            for mart in names:
                folder = os.stat(mart, dir_fd=parent, follow_symlinks=False)
                if (
                    not stat.S_ISDIR(folder.st_mode)
                    or folder.st_uid != owner
                    or stat.S_IMODE(folder.st_mode) != FOLDER_MODE
                ):
                    return False
                for item in files.get(mart, []):
                    info = os.stat(
                        f"{mart}/{item['file']}", dir_fd=parent, follow_symlinks=False
                    )
                    copy = item["sha256"] != ""
                    bound = 1 if copy else counts.get((mart, item["path"]), 0)
                    if (
                        not stat.S_ISREG(info.st_mode)
                        or info.st_uid != owner
                        or stat.S_IMODE(info.st_mode) != FILE_MODE
                        or info.st_size != item["size"]
                        or not 1 <= info.st_nlink <= max(bound, 1)
                    ):
                        return False
    except (OSError, ArtifactError, KeyError, TypeError):
        return False
    return True
