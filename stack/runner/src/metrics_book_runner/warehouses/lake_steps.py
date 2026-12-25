"""The supervisor's side of `lake_prepare`, `lake_restore`, `lake_maintain` and
`lake_count` (spec D3, D6, D15).

Each step runs as the step identity (`lake_step.py`). The supervisor stays at the
other end of one socket and answers its requests: the served generation's catalog,
files of the served generation by (mart, index), a free-space check for a rewrite,
and, for `lake_count`, the marts to count. What that step counted is only compared
(`changed_partitions.py`): none of it reaches SQL. It opens nothing by a path the
step names: an index is looked up in the served generation's `.publication.json`,
which only the supervisor wrote, and each file is opened beneath a descriptor the
supervisor already holds.

Framing, in both directions: a request is one JSON line of at most 1 MiB; a reply
is frames, an 8-byte big-endian length and that many bytes, with 2**64-1 for a
refusal. The reply to `catalog` is one frame, empty when nothing is served; to
`files`, a JSON frame and a bytes frame for each file asked for; to `space`, one
empty frame.
"""

import json
import os
import re
import select
import socket
import stat
import struct
import sys
import threading
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path
from typing import Any

from metrics_book_runner import identity
from metrics_book_runner.artifacts import (
    ArtifactError,
    directory,
    raised_by_caller,
    reraise,
)
from metrics_book_runner.context import LAKE_STEP_PREFIX
from metrics_book_runner.disk_floor import (
    FloorWatch,
    build_floor_bytes,
    refuse_if_below,
)
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseRefusal,
    lake,
    lake_generation,
    lake_step,
)
from metrics_book_runner.warehouses.changed_partitions import (
    MAX_PARTITIONS,
    Layout,
    ServedMart,
)

CHUNK = 1024 * 1024
REFUSED = struct.pack(">Q", 2**64 - 1)
MAX_REQUEST_BYTES = 1024 * 1024
MAX_WANTED = 1000
# The step has this long to ask for its next thing before the channel is idle.
POLL_SECONDS = 0.25
STEP_TIMEOUT_SECONDS = 4 * 3600
PARTITION_ID = re.compile(r"[0-9]{4,10}|__NULL__|__UNPARTITIONED__", re.ASCII)
# The mart, the column it is partitioned by, and the grain.
type Wanted = tuple[str, str, str]


class Served:
    """The served generation, held open for the length of one step."""

    def __init__(
        self, parent: int | None, record: Mapping[str, Any] | None, owner: int
    ) -> None:
        self.parent = parent
        self.record = record
        self.owner = owner

    def catalog(self, limit: int) -> int | None:
        """A descriptor of the generation's sealed catalog copy, or None."""
        if self.parent is None:
            return None
        try:
            descriptor = os.open(
                lake_generation.CATALOG_COPY,
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                dir_fd=self.parent,
            )
        except FileNotFoundError:
            return None
        info = os.fstat(descriptor)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid != self.owner
            or not 0 < info.st_size <= limit
        ):
            os.close(descriptor)
            raise ArtifactError("a sealed catalog is a regular file within its cap")
        return descriptor

    def names(self) -> list[str]:
        """The marts the served generation records, which are the only tables of
        the restored lake a step may keep."""
        if self.record is None:
            return []
        return sorted(self.record["files"])

    def file(self, mart: str, index: int) -> tuple[int, str, int]:
        """A served file's descriptor, its lake path and its size, by position in
        the record: the only way a step names a file."""
        assert self.parent is not None and self.record is not None
        listed = self.record["files"].get(mart)
        if not isinstance(listed, list) or not 0 <= index < len(listed):
            raise ArtifactError("a file is a position in a served mart")
        entry = listed[index]
        folder = os.open(mart, lake_generation.FOLDER_FLAGS, dir_fd=self.parent)
        try:
            descriptor = os.open(
                f"{index}.parquet",
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                dir_fd=folder,
            )
        finally:
            os.close(folder)
        info = os.fstat(descriptor)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != self.owner
            or info.st_size != entry["size"]
        ):
            os.close(descriptor)
            raise ArtifactError("a served file is a regular file of its recorded size")
        return descriptor, str(entry["path"]), int(entry["size"])


def texts(value: object, width: int) -> tuple[tuple[str, ...], ...]:
    """A list of rows of `width` texts, or ValueError."""
    if not isinstance(value, list) or not all(
        isinstance(row, list)
        and len(row) == width
        and all(type(item) is str for item in row)
        for row in value
    ):
        raise ValueError("a layout is lists of names")
    return tuple(tuple(row) for row in value)


def counted_mart(request: Mapping[str, Any]) -> ServedMart:
    """What `lake_count` says of one mart, or ValueError for anything else."""
    if set(request) != {"op", "mart", "columns", "partition", "sort", "rows"}:
        raise ValueError("a counted mart has its layout and its rows")
    rows = request["rows"]
    if rows is not None:
        if not isinstance(rows, list) or len(rows) > MAX_PARTITIONS:
            raise ValueError("rows is a bounded list")
        for row in rows:
            if (
                not isinstance(row, list)
                or len(row) != 2
                or type(row[0]) is not str
                or not PARTITION_ID.fullmatch(row[0])
                or type(row[1]) is not int
                or row[1] <= 0
            ):
                raise ValueError("a partition is its id and its rows")
        if len({row[0] for row in rows}) != len(rows):
            raise ValueError("a partition is counted once")
    return ServedMart(
        Layout(
            tuple((name, kind) for name, kind in texts(request["columns"], 2)),
            tuple((name, part) for name, part in texts(request["partition"], 2)),
            # The core sorts by plain columns, upwards, with nulls last. DuckLake
            # quotes a column whose name is also a word of SQL.
            tuple(
                key.strip('"')
                if (direction, nulls) == ("ASC", "NULLS_LAST")
                else f"{key} {direction} {nulls}"
                for key, direction, nulls in texts(request["sort"], 3)
            ),
        ),
        None if rows is None else {name: count for name, count in rows},
    )


class Server(threading.Thread):
    """Answers one step's requests until the step ends."""

    def __init__(
        self,
        channel: socket.socket,
        served: Served,
        *,
        catalog_limit: int,
        folder: Path,
        floor: int,
        wanted: Sequence[Wanted] = (),
    ) -> None:
        super().__init__(daemon=True)
        self.wanted = wanted
        self.counted: dict[str, ServedMart] = {}
        self.channel = channel
        self.served = served
        self.catalog_limit = catalog_limit
        self.folder = folder
        self.floor = floor
        self.stop = threading.Event()
        self.refusal: StepRefusal | None = None
        self.failure: BaseException | None = None
        self.pending = bytearray()
        # Sends block until the step reads or ends: a timeout in the middle of a
        # frame would leave the step waiting for bytes that never come. Only the
        # wait for a request polls, so the server can stop.
        channel.settimeout(None)

    def watch(self) -> None:
        """Called while the step runs: a refusal the server met stops the step."""
        if self.refusal is not None:
            raise self.refusal

    def run(self) -> None:
        try:
            while (line := self.request()) is not None:
                self.answer(line)
        except StepRefusal as error:
            self.refusal = error
            self.refuse()
        except Exception as error:
            # Whatever stops this thread must end the step too.
            self.failure = error
            self.refuse()

    def refuse(self) -> None:
        # Between frames the step reads this as a refusal. In the middle of one it
        # is eight more bytes of data, so the channel then closes both ways and
        # the step, still waiting for the rest, reads the end, refuses and exits.
        # It may already be gone, and then nothing is left to refuse.
        with suppress(OSError):
            self.channel.settimeout(1.0)
            self.channel.sendall(REFUSED)
        with suppress(OSError):
            self.channel.shutdown(socket.SHUT_RDWR)

    def request(self) -> dict[str, Any] | None:
        while b"\n" not in self.pending:
            if self.stop.is_set():
                return None
            if not select.select([self.channel], [], [], POLL_SECONDS)[0]:
                continue
            data = self.channel.recv(65536)
            if not data:
                return None
            self.pending += data
            if len(self.pending) > MAX_REQUEST_BYTES and b"\n" not in self.pending:
                raise ValueError("a request is over 1 MiB")
        line, _, rest = bytes(self.pending).partition(b"\n")
        self.pending = bytearray(rest)
        document = json.loads(line)
        if not isinstance(document, dict) or not isinstance(document.get("op"), str):
            raise ValueError("a request is an object with an op")
        return document

    def frame(self, data: bytes) -> None:
        self.channel.sendall(struct.pack(">Q", len(data)) + data)

    def stream(self, descriptor: int, size: int) -> None:
        self.channel.sendall(struct.pack(">Q", size))
        sent = 0
        while sent < size:
            data = os.read(descriptor, min(CHUNK, size - sent))
            if not data:
                raise ArtifactError("a served file is shorter than recorded")
            self.channel.sendall(data)
            sent += len(data)

    def answer(self, request: Mapping[str, Any]) -> None:
        match request["op"]:
            case "catalog":
                descriptor = self.served.catalog(self.catalog_limit)
                if descriptor is None:
                    self.frame(b"")
                    return
                try:
                    self.stream(descriptor, os.fstat(descriptor).st_size)
                finally:
                    os.close(descriptor)
            case "files":
                wanted = request["wanted"]
                if not isinstance(wanted, list) or len(wanted) > MAX_WANTED:
                    raise ValueError("wanted is a short list")
                for mart, index in wanted:
                    if not isinstance(mart, str) or type(index) is not int:
                        raise ValueError("a file is a mart name and a position")
                    descriptor, path, size = self.served.file(mart, index)
                    try:
                        self.frame(
                            json.dumps(
                                {
                                    "mart": mart,
                                    "index": index,
                                    "path": path,
                                    "size": size,
                                }
                            ).encode()
                        )
                        self.stream(descriptor, size)
                    finally:
                        os.close(descriptor)
            case "marts":
                self.frame(json.dumps(self.served.names()).encode())
            case "space":
                needed = request["needed"]
                if type(needed) is not int or needed < 0:
                    raise ValueError("needed is a byte count")
                refuse_if_below(existing(self.folder), self.floor + needed)
                self.frame(b"")
            case "wanted":
                self.frame(json.dumps(self.wanted).encode())
            case "counted":
                mart = request["mart"]
                if (
                    type(mart) is not str
                    or mart in self.counted
                    or mart not in {name for name, _, _ in self.wanted}
                ):
                    raise ValueError("a mart is counted when it was asked for, once")
                self.counted[mart] = counted_mart(request)
                self.frame(b"")
            case _:
                raise ValueError("an unknown request")


def existing(path: Path) -> Path:
    """The folder whose disk a path will be written on, however much of it exists."""
    while not path.exists():
        path = path.parent
    return path


def snapshot_of(marts: Path, run: str, owner: int) -> int | None:
    """A generation's served snapshot, or None for one without a record."""
    try:
        with directory((marts / run).absolute()) as parent:
            record = lake_generation.read_record(parent, owner)
    except (ArtifactError, OSError, ValueError):
        return None
    snapshot = record.get("snapshot")
    return snapshot if type(snapshot) is int else None


def missing(marts: Path, run: str) -> bool:
    """Whether a run's folder is absent, and not merely unreadable."""
    try:
        os.lstat(marts / run)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    return False


FRESH_MARTS_SUGGESTION = (
    "The anfra config volume names served runs the marts volume holds none of, "
    "as when build and marts move to fresh volumes and anfra config keeps its old "
    "one. Give anfra config a fresh volume too, together with build and marts, and "
    "run the chain again: it starts from an empty lake. Or mount the marts volume "
    "that holds the runs."
)


def unreadable(rule: str, value: object) -> WarehouseRefusal:
    return lake.lake_refused("served_generation", value, rule)


@contextmanager
def served_generation(
    marts: Path, run: str | None, owner: int, kept_runs: Sequence[str] = ()
) -> Iterator[Served]:
    """The generation a build starts from, pinned. A build starts from an empty
    lake only when nothing is served, or when what is served was published before
    the lake (no record, or one without a snapshot) or was empty. A generation
    that should hold a lake and cannot be read refuses: an empty lake in its place
    would drop every row an incremental mart no longer has a source for (D15).
    What the caller raises inside its with passes through as the caller raised
    it, never as the pinned folder's error."""
    caller: BaseException | None = None
    try:
        with ExitStack() as stack:
            served = Served(None, None, owner)
            if run is not None:
                served = pinned(stack, marts, run, owner, kept_runs)
            try:
                yield served
            except BaseException as error:
                caller = error
                raise
    except ArtifactError as error:
        if caller is not None and raised_by_caller(error, caller):
            reraise(caller)
        raise


def pinned(
    stack: ExitStack, marts: Path, run: str, owner: int, kept_runs: Sequence[str]
) -> Served:
    """The served generation, its folder held open on stack."""
    try:
        parent = stack.enter_context(directory((marts / run).absolute()))
    except (ArtifactError, OSError) as error:
        if missing(marts, run) and not any(
            not missing(marts, kept) for kept in kept_runs if kept != run
        ):
            # A marts volume that holds none of the runs anfra config names
            # is a fresh one: nothing on it can be lost by starting empty.
            raise lake.lake_refused(
                "served_generation",
                run,
                "The served generation is on the marts volume.",
                FRESH_MARTS_SUGGESTION,
            ) from None
        raise unreadable("The served generation is a folder.", str(error)) from None
    try:
        record = lake_generation.read_record(parent, owner)
    except FileNotFoundError:
        return Served(None, None, owner)
    except (ArtifactError, OSError, ValueError) as error:
        raise unreadable(
            "The served generation's record is a sealed regular file.",
            str(error),
        ) from None
    if not isinstance(record.get("files"), dict):
        if "snapshot" in record or "schema" in record:
            raise unreadable("The served generation's record lists its files.", "files")
        return Served(None, None, owner)
    if type(record.get("snapshot")) is int:
        try:
            os.close(
                os.open(
                    lake_generation.CATALOG_COPY,
                    os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                    dir_fd=parent,
                )
            )
        except OSError as error:
            raise unreadable(
                "The served generation holds the catalog its record names.",
                lake_generation.CATALOG_COPY,
            ) from error
    return Served(parent, record, owner)


def run_lake_step(
    operation: str,
    *,
    run_step: Callable[..., object],
    settings: lake.LakeSettings,
    build_path: Path,
    marts: Path,
    current: str | None,
    kept_runs: Sequence[str],
    memory_limit: str,
    threads: int,
    watch_paths: Sequence[Path] = (),
    wanted: Sequence[Wanted] = (),
) -> Mapping[str, ServedMart]:
    """Runs one operation with the supervisor serving its channel. Returns what
    `count` said of each wanted mart, and nothing for the others."""
    owner = identity.current_uid()
    floor = build_floor_bytes()
    kept = sorted(
        {
            snapshot
            for run in kept_runs
            if (snapshot := snapshot_of(marts, run, owner)) is not None
        }
    )
    extension = lake.extension_directory()
    paths = [existing(settings.folder), existing(build_path.parent), *watch_paths]
    supervisor, child = socket.socketpair()
    with ExitStack() as stack:
        served = stack.enter_context(
            served_generation(marts, current, owner, kept_runs)
        )
        server = Server(
            supervisor,
            served,
            catalog_limit=settings.catalog_max_bytes,
            folder=settings.folder,
            floor=floor,
            wanted=wanted,
        )
        floor_watch = FloorWatch(paths, floor)

        def watch() -> None:
            server.watch()
            floor_watch()

        argument = (
            json.dumps(kept) if operation in ("prepare", "restore") else str(floor)
        )
        try:
            server.start()
            run_step(
                f"{LAKE_STEP_PREFIX}{operation}",
                "dbt_build",
                [
                    sys.executable,
                    "-I",
                    str(Path(lake_step.__file__).resolve()),
                    operation,
                    str(settings.folder),
                    str(child.fileno()),
                    extension,
                    memory_limit,
                    str(threads),
                    argument,
                ],
                {},
                timeout_seconds=STEP_TIMEOUT_SECONDS,
                watch=watch,
                pass_fds=(child.fileno(),),
            )
        except Exception:
            # The step may end before the next watch poll sees the refusal the
            # server met (a disk floor, say): that, not "the channel closed", is
            # what the run reports.
            if server.refusal is not None:
                raise server.refusal from None
            raise
        finally:
            server.stop.set()
            child.close()
            # Wakes a send that another process still holding the step's end of
            # the channel would leave blocked for good.
            with suppress(OSError):
                supervisor.shutdown(socket.SHUT_RDWR)
            server.join(timeout=10)
            supervisor.close()
        if server.refusal is not None:
            raise server.refusal
        if server.failure is not None:
            # A step that ended well after the supervisor stopped answering it
            # did not get what it asked for.
            raise lake.lake_refused(
                "channel", str(server.failure), "The supervisor answered every request."
            )
        if missed := {name for name, _, _ in wanted} - server.counted.keys():
            raise lake.lake_refused(
                "count",
                ", ".join(sorted(missed)),
                "The step counts each mart asked for.",
            )
        return server.counted
