"""Read the catalog a step wrote, without trusting it (spec D4, 3.1 to 3.3).

The supervisor walks to the lake's folder through descriptors that refuse a
link, opens the catalog beneath it and copies the bytes into an inode of its
own. A parser at uid 1000 reads the copy with plain DuckDB and returns the raw
`ducklake_*` rows as data (`lake_catalog_child.py`). The supervisor then
validates every field by allowlist (`lake.py`). No uid 1001 process opens the
catalog with DuckDB.
"""

import json
import os
import selectors
import stat
import sys
import time
from collections.abc import Collection, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from metrics_book_runner import identity
from metrics_book_runner.artifacts import (
    ArtifactError,
    directory,
    raised_by_caller,
    reraise,
)
from metrics_book_runner.descendants import stop_descendants
from metrics_book_runner.disk_floor import build_floor_bytes, refuse_if_below
from metrics_book_runner.identity import (
    CHILD_LOCK,
    DEVNULL,
    PIPE,
    ChildProcess,
    launch_child,
)
from metrics_book_runner.warehouses import lake, lake_catalog_child
from metrics_book_runner.warehouses.native import (
    MAX_BYTES as LINE_MAX_BYTES,
)
from metrics_book_runner.warehouses.native import (
    refuse_constant,
    unique_object,
)

CHILD_SCRIPT = Path(lake_catalog_child.__file__)
WAL_FILE = lake.CATALOG_FILE + ".wal"
COPY_MODE = 0o600
CHUNK_BYTES = 1024 * 1024
# What the worker holds of the parser's reply, whatever the catalog cap allows.
# Parsed rows take 8 to 22 times their size on the wire, so the bytes, the rows
# and a row's width are bounded together: a reply of empty rows still stays under
# a gigabyte of the jobs container's memory.
REPLY_MAX_BYTES = 64 * 1024 * 1024
REPLY_MAX_ROWS = 500_000
ROW_MAX_WIDTH = 9
# The parser answers within this many seconds of the last byte moved either way.
STALL_SECONDS = 300
OPEN_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def step_uid() -> int:
    """The identity steps write the lake as; one user outside the container."""
    return 1000 if identity.is_worker() else identity.current_uid()


@contextmanager
def open_folder(settings: lake.LakeSettings) -> Iterator[int]:
    """The lake's folder, reached without following a link, and its owner checked."""
    # What the caller raises inside its with passes through unchanged.
    caller: BaseException | None = None
    try:
        with directory(settings.folder) as descriptor:
            info = os.fstat(descriptor)
            if info.st_uid != step_uid():
                raise lake.lake_refused(
                    "lake.folder.uid", info.st_uid, "The lake's folder is a step's."
                )
            try:
                yield descriptor
            except BaseException as error:
                caller = error
                raise
    except ArtifactError as error:
        if raised_by_caller(error, caller):
            reraise(error if caller is None else caller)
        raise lake.lake_refused(
            "lake.folder",
            str(settings.folder),
            "The lake's folder is a real folder, reached without a link.",
        ) from None


def refuse_wal(folder: int) -> None:
    try:
        os.stat(WAL_FILE, dir_fd=folder, follow_symlinks=False)
    except FileNotFoundError:
        return
    raise lake.lake_refused(
        "catalog.wal", WAL_FILE, "The catalog is closed, with no write-ahead log."
    )


def open_catalog(folder: int, settings: lake.LakeSettings) -> tuple[int, int]:
    """The catalog beneath the pinned folder: a regular file of the step, one link."""
    refuse_wal(folder)
    try:
        descriptor = os.open(lake.CATALOG_FILE, OPEN_FLAGS, dir_fd=folder)
    except OSError as error:
        raise lake.lake_refused(
            "catalog.path",
            error.errno or 0,
            "The lake has its catalog as a file, not a link.",
        ) from None
    info = os.fstat(descriptor)
    refusal = None
    if not stat.S_ISREG(info.st_mode):
        refusal = ("catalog.type", stat.S_IFMT(info.st_mode), "A regular file.")
    elif info.st_uid != step_uid():
        refusal = ("catalog.uid", info.st_uid, "Written by the step identity.")
    elif info.st_nlink != 1:
        refusal = ("catalog.nlink", info.st_nlink, "One link.")
    elif not 0 < info.st_size <= settings.catalog_max_bytes:
        refusal = (
            "catalog.size",
            info.st_size,
            f"{lake.CATALOG_MAX_SETTING} is {settings.catalog_max_bytes} bytes; "
            "raise it in the host's environment or shrink the lake.",
        )
    if refusal is not None:
        os.close(descriptor)
        raise lake.lake_refused(*refusal)
    return descriptor, info.st_size


def copy_catalog(source: int, size: int, target: int) -> None:
    """Frozen bytes in the supervisor's inode: the parser and the sealed copy both
    read these, never the file a step can still write."""
    done = 0
    while done < size:
        chunk = os.pread(source, min(CHUNK_BYTES, size - done), done)
        if not chunk:
            raise lake.lake_refused(
                "catalog.size", done, "The catalog did not change while copied."
            )
        view = memoryview(chunk)
        while view:
            view = view[os.write(target, view) :]
        done += len(chunk)
    os.fsync(target)


def converse(
    process: ChildProcess,
    source: int,
    size: int,
    reply_cap: int,
) -> dict[str, Any]:
    # The rows live in the worker's memory as Python objects, several times their
    # size on the wire, so the reply has a bound of its own under the catalog's.
    reply_cap = min(reply_cap, REPLY_MAX_BYTES)
    assert process.stdin is not None and process.stdout is not None
    stdin, stdout = process.stdin.fileno(), process.stdout.fileno()
    os.set_blocking(stdin, False)
    os.set_blocking(stdout, False)
    catalog: dict[str, Any] = {}
    pending = bytearray()
    sent, received, moved = 0, 0, time.monotonic()
    outgoing = memoryview(b"")
    snapshot: int | None = None
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        selector.register(process.stdin, selectors.EVENT_WRITE)
        while True:
            if time.monotonic() - moved > STALL_SECONDS:
                raise lake.lake_refused(
                    "catalog.parse", "stalled", "The parser keeps moving bytes."
                )
            for key, _ in selector.select(1):
                if key.fileobj is process.stdin:
                    if not outgoing:
                        if sent >= size:
                            selector.unregister(process.stdin)
                            process.stdin.close()
                            continue
                        outgoing = memoryview(
                            os.pread(source, min(CHUNK_BYTES, size - sent), sent)
                        )
                        if not outgoing:
                            raise lake.lake_refused(
                                "catalog.size", sent, "The copy is whole."
                            )
                        sent += len(outgoing)
                    try:
                        outgoing = outgoing[os.write(stdin, outgoing) :]
                        moved = time.monotonic()
                    except BrokenPipeError:
                        # The parser answered early (an error line); read it.
                        selector.unregister(process.stdin)
                        process.stdin.close()
                else:
                    data = os.read(stdout, 65536)
                    if not data:
                        return finish(process, catalog, snapshot)
                    moved = time.monotonic()
                    received += len(data)
                    if received > reply_cap:
                        raise lake.lake_refused(
                            "catalog.reply",
                            received,
                            f"The catalog's rows fit {lake.CATALOG_MAX_SETTING}.",
                        )
                    pending.extend(data)
                    snapshot = take_lines(pending, catalog, snapshot)
                    if len(pending) > LINE_MAX_BYTES:
                        raise lake.lake_refused(
                            "catalog.parse", len(pending), "One line is bounded."
                        )


def take_lines(
    pending: bytearray, catalog: dict[str, Any], snapshot: int | None
) -> int | None:
    while (newline := pending.find(b"\n")) >= 0:
        line = bytes(pending[:newline])
        del pending[: newline + 1]
        if len(line) > LINE_MAX_BYTES:
            raise lake.lake_refused("catalog.parse", len(line), "One line is bounded.")
        try:
            message = json.loads(
                line, object_pairs_hook=unique_object, parse_constant=refuse_constant
            )
        except (ValueError, RecursionError):
            raise lake.lake_refused(
                "catalog.parse", "malformed", "The parser speaks JSON lines."
            ) from None
        if not isinstance(message, dict):
            raise lake.lake_refused("catalog.parse", "malformed", "A JSON object.")
        if set(message) == {"key", "rows"}:
            rows = message["rows"]
            if (
                not isinstance(message["key"], str)
                or message["key"] not in lake_catalog_child.KEYS
                or not isinstance(rows, list)
            ):
                raise lake.lake_refused("catalog.parse", "malformed", "A page of rows.")
            if any(
                not isinstance(row, list) or len(row) > ROW_MAX_WIDTH for row in rows
            ):
                raise lake.lake_refused(
                    "catalog.parse", "malformed", "A row is a short list."
                )
            catalog.setdefault(message["key"], []).extend(rows)
            if sum(len(held) for held in catalog.values()) > REPLY_MAX_ROWS:
                raise lake.lake_refused(
                    "catalog.reply",
                    REPLY_MAX_ROWS,
                    "A catalog has no more rows than the supervisor holds.",
                )
        elif set(message) == {"error"}:
            raise lake.lake_refused(
                "catalog.parse",
                str(message["error"])[:32],
                "The catalog is a DuckDB file of DuckLake's tables.",
            )
        elif set(message) == {"done"} and type(message["done"]) is int:
            snapshot = message["done"]
        else:
            raise lake.lake_refused("catalog.parse", "malformed", "A known message.")
    return snapshot


def finish(
    process: ChildProcess, catalog: dict[str, Any], snapshot: int | None
) -> dict[str, Any]:
    try:
        status = process.wait(timeout=30)
    except identity.ChildTimeout:
        raise lake.lake_refused(
            "catalog.parse", "timeout", "The parser ends when it is done."
        ) from None
    if status != 0 or snapshot is None:
        raise lake.lake_refused(
            "catalog.parse",
            status,
            "The parser answers with every table and its snapshot.",
        )
    catalog["snapshot"] = snapshot
    return catalog


def parse(source: int, size: int, settings: lake.LakeSettings) -> dict[str, Any]:
    """Run the uid 1000 parser over the frozen copy and return its raw rows."""
    # The parser writes a private copy of the catalog beside the lake: it keeps
    # the floor, and the room for that copy, free (D4 3.2, D14).
    refuse_if_below(settings.folder, build_floor_bytes() + size)
    with CHILD_LOCK:
        process, existing = launch_child(
            [
                sys.executable,
                "-I",
                str(CHILD_SCRIPT),
                str(settings.folder),
                str(settings.catalog_max_bytes),
            ],
            {"PATH": os.defpath},
            stdin=PIPE,
            stderr=DEVNULL,
        )
        try:
            return converse(process, source, size, settings.catalog_max_bytes)
        finally:
            try:
                result = stop_descendants(
                    existing, process.pid, process.returncode is not None
                )
                if result is not None:
                    process.returncode = result[0]
            finally:
                for stream in (process.stdin, process.stdout):
                    if stream is not None and not stream.closed:
                        stream.close()


def read_catalog(
    settings: lake.LakeSettings,
    marts: Collection[str],
    copy: int,
) -> tuple[int, dict[str, lake.LakeMart]]:
    """The catalog's latest snapshot and its validated marts.

    `copy` is an open, empty file of the supervisor's that receives the frozen
    catalog bytes; it is the generation's `.lake.ducklake`."""
    with open_folder(settings) as folder:
        source, size = open_catalog(folder, settings)
        try:
            copy_catalog(source, size, copy)
        finally:
            os.close(source)
    raw = parse(copy, size, settings)
    return raw["snapshot"], lake.validate_catalog(raw, marts, settings)
