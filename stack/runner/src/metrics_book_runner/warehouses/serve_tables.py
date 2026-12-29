"""The marts of a generation as DuckDB tables, the file anfra reads.

`MARTS_URI/<run>/.serve/serve.duckdb` holds one table per mart, made once from the
generation's own sealed Parquet, so a query neither binds a schema map nor decodes
Parquet (docs/decisions/serve_storage.md). Publish makes it when the marts are
small. A larger run is served from its views first, and the file is made right
after (jobs/serving_tables.py).
The Parquet stays the source of truth: the file is a copy of it, and the
generation's record carries its size and SHA-256. A generation that is served
again is checked against that record first; one that does not match is never
served, and the run's views over the same Parquet answer instead.

The Parquet is bytes a step wrote, so no uid 1001 process parses it, nor the file
made from it. A uid 1000 child builds the file on the lake's disk, the supervisor
copies and hashes it into the generation, and a second child lists what the copy
holds. The supervisor compares that list with the record it wrote from: exactly
the marts, their columns, types and row counts, and nothing else.
"""

import json
import logging
import os
import selectors
import stat
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

from metrics_book import duckdb_open
from metrics_book.output.codes import BUILD_DISK_FLOOR, PUBLISH_SERVED_TABLES
from metrics_book_runner.descendants import stop_descendants
from metrics_book_runner.disk_floor import (
    BUILD_DISK_FLOOR as FLOOR_SETTING,
)
from metrics_book_runner.disk_floor import (
    FloorWatch,
    build_floor_bytes,
    free_bytes,
)
from metrics_book_runner.identity import (
    CHILD_LOCK,
    DEVNULL,
    PIPE,
    ChildTimeout,
    current_uid,
    launch_child,
)
from metrics_book_runner.warehouses import (
    SERVED_SCHEMA,
    WarehouseRefusal,
    ddl,
    lake,
    lake_generation,
    serve_tables_child,
)
from metrics_book_runner.warehouses.native import refuse_constant, unique_object

FOLDER = ".serve"
FILE = serve_tables_child.FILE
RECORD_KEY = "served_tables"
STATE_KEY = "served_tables_state"
# Both keys again, for a file made after its run was published. The record publish
# sealed stays as it is: syncs hold it open under a grant of their own.
LATER_FILE = ".tables.json"
# A run with this much Parquet or more is published before its tables are written.
# Less takes seconds, which is no reason to serve it twice.
LATER_FROM_BYTES = 256 * 1024 * 1024
CHILD_SCRIPT = Path(serve_tables_child.__file__)
# A table file measured 0.93 to 1.8 times its marts' Parquet; twice leaves room.
ROOM_PER_PARQUET_BYTE = 2
# The least a file takes whatever its marts hold: DuckDB's headers and its blocks.
ROOM_MINIMUM_BYTES = 16 * 1024 * 1024
STALL_SECONDS = 300
# A child that keeps moving still ends: this long, and a second for each megabyte
# of Parquet. Writing tables measured over 15 times as fast.
WORK_SECONDS = 600
PARQUET_BYTES_PER_SECOND = 1024 * 1024
EXIT_SECONDS = 30
# The jobs image's allocator policy: without it DuckDB keeps memory it has freed,
# outside its own limit (docs/decisions/runner.md).
ALLOCATOR = "DUCKDB_JE_MALLOC_CONF"
# How a writer ends that ran out of memory: DuckDB's own limit, or the kernel's,
# which looks like any other death.
WRITTEN_AGAIN = ("OutOfMemoryException", "crashed")
REPLY_MAX_BYTES = 16 * 1024 * 1024


def refused(value: object, rule: str) -> WarehouseRefusal:
    return WarehouseRefusal(
        PUBLISH_SERVED_TABLES,
        field=RECORD_KEY,
        value=value,
        rule=rule,
        suggestion="The served run stays served. Check the jobs "
        "container's memory and disks, then publish again.",
    )


@dataclass(frozen=True)
class Resources:
    """What a child's DuckDB takes: the dbt build's own budget, which is free while
    publish runs. It takes a thread for each CPU the container may use, as far as
    the memory goes round (`serve_tables_child.shares`)."""

    memory_limit: str

    def request(self) -> dict[str, str]:
        return {"memory_limit": self.memory_limit}


@dataclass(frozen=True)
class ServedTables:
    """A generation's table file that matched its record, alone in its folder, and
    the inode that did."""

    run: str
    path: Path
    inode: tuple[int, int, int, int, int]

    def unchanged(self) -> bool:
        with suppress(OSError):
            return alone(self.path) and inode_state(self.path) == self.inode
        return False


def inode_state(path: Path) -> tuple[int, int, int, int, int]:
    info = path.lstat()
    return (
        info.st_dev,
        info.st_ino,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns,
    )


def sealed_state(record: Mapping[str, Any]) -> tuple[int, ...] | None:
    """The table file's inode state as publish sealed it. None for a run published
    before the record held one."""
    state = record.get(STATE_KEY)
    if not isinstance(state, list) or [type(item) for item in state] != [int] * 5:
        return None
    return tuple(state)


def alone(path: Path) -> bool:
    """Whether the worker's own folder holds this file and nothing else. DuckDB
    replays `<file>.wal` when it opens a file, read-only too, and the digest covers
    the file alone: a log beside it would run as SQL in anfra."""
    folder = path.parent.lstat()
    return (
        stat.S_ISDIR(folder.st_mode)
        and folder.st_uid == current_uid()
        and not folder.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
        and os.listdir(path.parent) == [path.name]
    )


def path_of(marts: Path, run: str) -> Path:
    return marts / run / FOLDER / FILE


def recorded(record: Mapping[str, Any]) -> tuple[int, str] | None:
    """The size and digest a record gives its table file. None for a generation
    published before there was one, and for one whose record says anything else."""
    entry = record.get(RECORD_KEY)
    if not isinstance(entry, dict) or set(entry) != {"size", "sha256"}:
        return None
    size, digest = entry["size"], entry["sha256"]
    if type(size) is not int or size <= 0 or not isinstance(digest, str):
        return None
    return size, digest


def later(marts: Mapping[str, lake.LakeMart]) -> bool:
    """Whether a run is too large for publish to write its tables."""
    size = sum(item.size for mart in marts.values() for item in mart.files)
    return size >= LATER_FROM_BYTES


def empty_parquet() -> bytes:
    """A Parquet file of no rows (`lake.view_sql`). A schema map names its columns,
    so its own do not matter."""
    with tempfile.TemporaryDirectory() as folder, duckdb_open.connect() as connection:
        path = Path(folder) / lake_generation.EMPTY_FILE
        connection.sql("select 1 as nothing where false").write_parquet(str(path))
        return path.read_bytes()


def refuse_without_room(
    marts: Mapping[str, lake.LakeMart], scratch: Path, store: Path
) -> None:
    """The build writes the file on the lake's disk and the copy on the marts'
    disk, and each disk keeps the build floor. On one disk both must fit."""
    parquet = sum(item.size for mart in marts.values() for item in mart.files)
    room = max(parquet * ROOM_PER_PARQUET_BYTE, ROOM_MINIMUM_BYTES)
    floor = build_floor_bytes()
    shared = scratch.stat().st_dev == store.stat().st_dev
    for path in (store,) if shared else (scratch, store):
        free = free_bytes(path)
        needed = floor + room * (2 if shared else 1)
        if free < needed:
            raise WarehouseRefusal(
                BUILD_DISK_FLOOR,
                field=FLOOR_SETTING,
                value=free,
                rule=f"Publish writes its {parquet} bytes of marts again as DuckDB "
                f"tables: the disk needs {needed} bytes free, {floor} of them "
                "the floor that stays free.",
                suggestion="Free disk on the host or give the volume more, then "
                "publish again. The served run stays served.",
            )


def refuse_without_room_for_copy(size: int, store: Path) -> None:
    """The estimate above is for a usual file. The step chose what its Parquet
    unpacks to, so the copy is checked again against the size it came to."""
    floor, free = build_floor_bytes(), free_bytes(store)
    if free < floor + size:
        raise WarehouseRefusal(
            BUILD_DISK_FLOOR,
            field=FLOOR_SETTING,
            value=free,
            rule=f"The marts came to {size} bytes of DuckDB tables: their disk needs "
            f"{floor + size} bytes free, {floor} of them the floor that stays free.",
            suggestion="Free disk on the host or give the volume more, then "
            "publish again. The served run stays served.",
        )


def table_statements(marts: Mapping[str, lake.LakeMart]) -> dict[str, str]:
    """The statement DuckDB gives each table the record describes."""
    with duckdb_open.connect() as connection:
        ddl.create_schema(connection, SERVED_SCHEMA)
        for name, mart in marts.items():
            columns = [(column.name, column.type) for column in mart.columns]
            ddl.create_empty_table(connection, SERVED_SCHEMA, name, columns)
        return dict(
            connection.execute(
                "select schema_name || '.' || table_name, sql from duckdb_tables()"
            ).fetchall()
        )


def parquet_files(generation: Path, mart: lake.LakeMart) -> list[Path]:
    return [
        generation / mart.name / f"{index}.parquet" for index in range(len(mart.files))
    ]


def relation(name: str) -> str:
    return f'"{ddl.identifier(SERVED_SCHEMA)}"."{ddl.identifier(name)}"'


def work_seconds(marts: Mapping[str, lake.LakeMart]) -> float:
    parquet = sum(item.size for mart in marts.values() for item in mart.files)
    return WORK_SECONDS + parquet / PARQUET_BYTES_PER_SECOND


def converse(
    request: Mapping[str, Any], watch: Callable[[], None], seconds: float
) -> dict[str, Any]:
    """Runs one child at the step's identity and returns its last message. It stops
    a child that moves nothing for STALL_SECONDS, one still working after `seconds`,
    and one that takes a disk below the floor."""
    with CHILD_LOCK:
        process, existing = launch_child(
            [sys.executable, "-I", str(CHILD_SCRIPT)],
            {
                "PATH": os.defpath,
                **{k: v for k, v in os.environ.items() if k == ALLOCATOR},
            },
            stdin=PIPE,
            stderr=DEVNULL,
        )
        assert process.stdin is not None and process.stdout is not None
        try:
            stdin, payload = process.stdin, json.dumps(request, allow_nan=False)

            def send() -> None:
                with suppress(OSError), stdin:
                    stdin.write(payload.encode())

            # From a thread, so a child that never reads is stopped on time too.
            threading.Thread(target=send, daemon=True).start()
            answer = last_line(process.stdout.fileno(), watch, seconds)
            try:
                process.wait(timeout=EXIT_SECONDS)
            except ChildTimeout:
                raise refused("timeout", "The table writer ends when done.") from None
        finally:
            try:
                result = stop_descendants(
                    existing, process.pid, process.returncode is not None
                )
                if result is not None:
                    process.returncode = result[0]
            finally:
                process.stdout.close()
    if not answer:
        raise refused("crashed", "The table writer answers when it is done.")
    try:
        message = json.loads(
            answer, object_pairs_hook=unique_object, parse_constant=refuse_constant
        )
    except (ValueError, RecursionError):
        message = None
    if not isinstance(message, dict):
        raise refused("malformed", "The table writer speaks JSON lines.")
    if "error" in message:
        raise refused(str(message["error"])[:64], "Every mart is written as a table.")
    if set(message) == {"bytes"}:
        # Its last progress, so it ended before its answer.
        raise refused("crashed", "The table writer answers when it is done.")
    return message


def last_line(descriptor: int, watch: Callable[[], None], seconds: float) -> bytes:
    pending, answer, received = bytearray(), b"", 0
    started = moved = time.monotonic()
    with selectors.DefaultSelector() as selector:
        selector.register(descriptor, selectors.EVENT_READ)
        while True:
            watch()
            if time.monotonic() - moved > STALL_SECONDS:
                raise refused("stalled", "The table writer keeps moving bytes.")
            if time.monotonic() - started > seconds:
                raise refused(
                    "deadline",
                    "The table writer ends within the time the size of the marts' "
                    "Parquet gives it, a second attempt included.",
                )
            if not selector.select(1):
                continue
            data = os.read(descriptor, 65536)
            if not data:
                return answer
            moved = time.monotonic()
            received += len(data)
            if received > REPLY_MAX_BYTES:
                raise refused(received, "The table writer's answer is bounded.")
            pending.extend(data)
            *lines, rest = bytes(pending).split(b"\n")
            pending = bytearray(rest)
            answer = lines[-1] if lines else answer


def clear_leftovers(folder: Path) -> None:
    """Removes the working folders a killed writer or catalog parser left under the
    lake's folder. It runs before any check of the build floor: such a folder can
    hold every mart, and one that keeps the disk under the floor would refuse every
    build before a step could clear it. The caller holds the build lock."""
    # A folder the worker cannot list is the child's to try.
    with suppress(PermissionError):
        try:
            names = os.listdir(folder)
        except FileNotFoundError:
            return
        if not any(name.startswith(serve_tables_child.LEFTOVERS) for name in names):
            return
    try:
        answer = converse(
            {"operation": "clean", "folder": str(folder)}, lambda: None, WORK_SECONDS
        )
        kept = None if answer.get("cleaned") is True else "some remain"
    except WarehouseRefusal as error:
        kept = str(error.value)
    except OSError as error:
        kept = type(error).__name__
    if kept is not None:
        logging.getLogger(__name__).warning(
            "lake_leftovers_kept: a killed step's folders are still under the lake's "
            "folder (%s)",
            kept,
        )


@contextmanager
def built(
    marts: Mapping[str, lake.LakeMart],
    generation: Path,
    scratch: Path,
    resources: Resources,
    watch: Callable[[], None] = lambda: None,
) -> Iterator[tuple[str, int]]:
    """The table file of a generation, as a name and size under the lake's folder for
    the supervisor to copy. The folder is gone when this ends. `watch` is called
    while the child works, and stops it by raising."""
    work = f"{serve_tables_child.PREFIX}{uuid4()}"
    folders = [f"{generation}/", f"{scratch / work}/"]
    allowed = ", ".join(ddl.string_literal(folder) for folder in folders)
    empty = generation / lake_generation.EMPTY_FILE
    whole = lake_generation.has_empty_file(generation, current_uid())
    with duckdb_open.connect() as connection:
        # The largest first, so the last table is not the one all others wait for.
        tables = [
            f"create table {relation(mart.name)} as "
            + lake.view_sql(
                connection,
                mart,
                parquet_files(generation, mart),
                empty=empty if whole else None,
            )
            for mart in sorted(
                marts.values(),
                key=lambda mart: sum(item.size for item in mart.files),
                reverse=True,
            )
        ]
    floor = FloorWatch((scratch, generation), build_floor_bytes())

    def watched() -> None:
        floor()
        watch()

    try:
        request = {
            "operation": "build",
            "folder": str(scratch),
            "work": work,
            **resources.request(),
            "setup": [
                f"set allowed_directories = [{allowed}]",
                "set enable_external_access = false",
                "set lock_configuration = true",
            ],
            "schema": f'create schema "{ddl.identifier(SERVED_SCHEMA)}"',
            "tables": tables,
        }
        started, seconds = time.monotonic(), work_seconds(marts)
        try:
            message = converse({**request, "alone": False}, watched, seconds)
        except WarehouseRefusal as error:
            if error.value not in WRITTEN_AGAIN:
                raise
            logging.getLogger(__name__).warning(
                "served_tables_written_again (%s): the writer ran out of memory or "
                "died; now one table on one thread",
                error.value,
            )
            left = seconds - (time.monotonic() - started)
            message = converse({**request, "alone": True}, watched, left)
        size = message.get("built")
        if type(size) is not int or size <= 0:
            raise refused("malformed", "The table writer names its file's size.")
        yield work, size
    finally:
        # A failed publish keeps no second copy of the marts on the build disk.
        clear_leftovers(scratch)


def refuse_other_contents(
    marts: Mapping[str, lake.LakeMart],
    file: Path,
    resources: Resources,
) -> None:
    """Refuses a file that holds anything but the marts, as a second child reads it."""
    message = converse(
        {
            "operation": "list",
            "file": str(file),
            **resources.request(),
            "counts": {
                f"{SERVED_SCHEMA}.{name}": "select system.main.count_star() "
                f"from {relation(name)}"
                for name in marts
            },
        },
        lambda: None,
        work_seconds(marts),
    )
    if set(message) != {"others", "tables", "rows"}:
        raise refused("malformed", "The reader names what the file holds.")
    if message["others"] != [["schema", SERVED_SCHEMA]]:
        raise refused(
            message["others"], f"The file has tables of {SERVED_SCHEMA} and no more."
        )
    tables = table_statements(marts)
    if message["tables"] != tables:
        found = message["tables"] if isinstance(message["tables"], dict) else {}
        changed = [
            name for name in {*tables, *found} if tables.get(name) != found.get(name)
        ]
        raise refused(sorted(changed), "The file has the marts' recorded columns.")
    for name, mart in marts.items():
        counts = [item.rows for item in mart.files if item.rows is not None]
        rows = message["rows"].get(f"{SERVED_SCHEMA}.{name}")
        if len(counts) == len(mart.files) and rows != sum(counts):
            raise refused(
                {"mart": name, "rows": rows}, "A table has its mart's recorded rows."
            )
