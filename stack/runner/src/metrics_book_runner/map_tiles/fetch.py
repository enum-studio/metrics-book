"""Holds the child that reads a build, and trusts nothing it says.

The worker keeps the database and this one deadline. The child answers over a
pipe: the build it found, the totals, the tiles, then the names. Whatever ends
the worker's side, the child and everything it started are killed."""

import json
import os
import re
import selectors
import sys
import time
from bisect import bisect_right
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from datetime import date
from itertools import accumulate
from typing import Any, NoReturn

from metrics_book.output import codes
from metrics_book_runner.descendants import stop_descendants
from metrics_book_runner.identity import (
    CHILD_LOCK,
    DEVNULL,
    PIPE,
    ChildProcess,
    ChildTimeout,
    launch_child,
)
from metrics_book_runner.map_tiles import archive
from metrics_book_runner.map_tiles.child import (
    BUILD,
    HEAD,
    LIMITS,
    NAMES,
    REFUSED,
    TILE,
    TILE_HEAD,
    TOTALS,
)
from metrics_book_runner.map_tiles.names import NAME_CHARACTERS, drawable
from metrics_book_runner.map_tiles.names import NAMES as NAMES_MOST
from metrics_book_runner.refusals import StepRefusal

COMMAND = (sys.executable, "-I", "-m", "metrics_book_runner.map_tiles.child")
READ_BYTES = 64 * 1024
REFUSALS = {
    codes.MAP_TILES_FETCH_REFUSED: archive.fetch_refused,
    codes.MAP_TILES_ARCHIVE_INVALID: archive.archive_invalid,
}
# The step that records a refused total keeps it in a bigint.
LARGEST = 2**63 - 1
PLAIN_TEXT = re.compile(r"[ -~]{1,200}")


@dataclass(frozen=True)
class Totals:
    tiles: int
    bytes: int
    largest: int
    download: int


def _broken(value: str | int | None) -> NoReturn:
    raise archive.archive_invalid(value, "The build's reader answers in its own form")


def _document(body: bytes) -> Any:
    def refuse(text: str) -> NoReturn:
        raise ValueError(text)

    try:
        return json.loads(body, parse_constant=refuse)
    except (ValueError, RecursionError):
        _broken("json")


class _Wanted:
    """The tile ids that were asked for, each taken once."""

    def __init__(self, ranges: Sequence[tuple[int, int]]) -> None:
        self._ranges = ranges
        self._starts = [start for start, _ in ranges]
        self._before = [0, *accumulate(end - start for start, end in ranges)]
        self._taken = bytearray(self._before[-1])

    def take(self, first: int, tiles: int) -> bool:
        index = bisect_right(self._starts, first) - 1
        if index < 0 or tiles < 1 or first + tiles > self._ranges[index][1]:
            return False
        at = self._before[index] + first - self._starts[index]
        if any(self._taken[at : at + tiles]):
            return False
        self._taken[at : at + tiles] = b"\x01" * tiles
        return True


class Reader:
    """The messages of one child, each bounded and checked as it arrives."""

    def __init__(
        self,
        process: ChildProcess,
        selector: selectors.BaseSelector,
        today: date,
        ranges: Sequence[tuple[int, int]],
        deadline: float,
    ) -> None:
        assert process.stdin is not None and process.stdout is not None
        self._process = process
        self._selector = selector
        self._stdin, self._stdout = process.stdin, process.stdout
        self._deadline = deadline
        self._today = today
        self._ranges = ranges
        self._held = bytearray()
        self._unsent = bytearray()
        for stream in (self._stdin, self._stdout):
            os.set_blocking(stream.fileno(), False)
        selector.register(self._stdout, selectors.EVENT_READ)
        request = {
            "today": today.isoformat(),
            "seconds": self._remaining(),
            "ranges": ranges,
        }
        self._send(json.dumps(request).encode() + b"\n")

    def build(self) -> str:
        said = _document(self._receive(BUILD))
        if not isinstance(said, dict) or said.keys() != {"build"}:
            _broken("build")
        if said["build"] not in archive.recent_builds(self._today):
            _broken("build")
        return str(said["build"])

    def totals(self) -> Totals:
        """What the places need of this build, before a tile is downloaded."""
        self._send(b"\n")
        said = _document(self._receive(TOTALS))
        if (
            not isinstance(said, dict)
            or said.keys() != Totals.__dataclass_fields__.keys()
            or any(
                type(size) is not int or not 1 <= size <= LARGEST
                for size in said.values()
            )
        ):
            _broken("totals")
        found = Totals(**said)
        if found.tiles > sum(end - start for start, end in self._ranges):
            _broken(found.tiles)
        return found

    def tiles(self, totals: Totals) -> Iterator[tuple[range, bytes]]:
        """Tile ids with the gzip they share: as many as the totals said."""
        self._send(b"\n")
        wanted = _Wanted(self._ranges)
        tiles, size = totals.tiles, totals.bytes
        while tiles:
            body = self._receive(TILE)
            if len(body) <= TILE_HEAD.size:
                _broken("tile")
            first, count = TILE_HEAD.unpack_from(body)
            data = body[TILE_HEAD.size :]
            tiles -= count
            size -= count * len(data)
            if tiles < 0 or size < 0 or not data.startswith(b"\x1f\x8b"):
                _broken("tile")
            if not wanted.take(first, count):
                _broken("tile id")
            yield range(first, first + count), data
        if size:
            _broken("bytes")

    def names(self) -> list[dict[str, object]]:
        """The names, once the child has ended well and said nothing after them."""
        rows = _document(self._receive(NAMES))
        if not isinstance(rows, list) or len(rows) > NAMES_MOST:
            _broken("names")
        if not all(map(_is_name, rows)):
            _broken("names")
        if self._fill(1):
            _broken("more")
        with suppress(ChildTimeout):
            self._process.wait(timeout=max(0, self._remaining()))
        if self._process.returncode != 0:
            _broken(self._process.returncode)
        return rows

    def _remaining(self) -> float:
        return self._deadline - time.monotonic()

    def _send(self, data: bytes) -> None:
        if not self._unsent:
            self._selector.register(self._stdin, selectors.EVENT_WRITE)
        self._unsent += data

    def _receive(self, kind: bytes) -> bytes:
        got, size = HEAD.unpack(self._take(HEAD.size))
        if got not in (kind, REFUSED) or not 0 < size <= LIMITS[got]:
            _broken("message")
        body = self._take(size)
        if got == REFUSED:
            raise self._refusal(_document(body))
        return body

    def _refusal(self, said: Any) -> StepRefusal:
        if not isinstance(said, dict) or said.keys() != {"code", "value", "rule"}:
            _broken("refusal")
        code, value, rule = said["code"], said["value"], said["rule"]
        if (
            not isinstance(code, str)
            or code not in REFUSALS
            or not isinstance(rule, str)
            or not PLAIN_TEXT.fullmatch(rule)
            or not (
                value is None
                or type(value) is int
                or (isinstance(value, str) and PLAIN_TEXT.fullmatch(value))
            )
        ):
            _broken("refusal")
        return REFUSALS[code](value, rule)

    def _take(self, size: int) -> bytes:
        if not self._fill(size):
            with suppress(ChildTimeout):
                self._process.wait(timeout=min(1, max(0, self._remaining())))
            raise archive.archive_invalid(
                self._process.returncode, "The build's reader answers to the end"
            )
        taken = bytes(self._held[:size])
        del self._held[:size]
        return taken

    def _fill(self, size: int) -> bool:
        """Whether the child sent size more bytes before it closed the pipe."""
        while True:
            remaining = self._remaining()
            if remaining <= 0:
                raise archive.fetch_refused(
                    "deadline", "The fetch ends within its deadline"
                )
            if len(self._held) >= size:
                return True
            for key, _ in self._selector.select(min(remaining, 1)):
                if key.fileobj is self._stdin:
                    self._write()
                    continue
                data = os.read(self._stdout.fileno(), READ_BYTES)
                if not data:
                    return False
                self._held += data

    def _write(self) -> None:
        try:
            sent = os.write(self._stdin.fileno(), self._unsent[:READ_BYTES])
        except BrokenPipeError:
            # The child is gone: what it last said tells why.
            sent = len(self._unsent)
        del self._unsent[:sent]
        if not self._unsent:
            self._selector.unregister(self._stdin)


def _is_name(row: object) -> bool:
    if not isinstance(row, dict) or row.keys() != {"name", "lon", "lat", "rank"}:
        return False
    name, lon, lat, rank = row["name"], row["lon"], row["lat"], row["rank"]
    return (
        isinstance(name, str)
        and len(name) <= NAME_CHARACTERS
        and drawable(name) == name
        and type(lon) in (int, float)
        and -180 <= lon <= 180
        and type(lat) in (int, float)
        and -90 <= lat <= 90
        and type(rank) is int
        and rank in (1, 2)
    )


@contextmanager
def reading(
    today: date, ranges: Sequence[tuple[int, int]], deadline: float
) -> Iterator[Reader]:
    with CHILD_LOCK:
        process, existing = launch_child(
            COMMAND, {"PATH": os.defpath}, stdin=PIPE, stderr=DEVNULL
        )
        assert process.stdin is not None and process.stdout is not None
        try:
            with selectors.DefaultSelector() as selector:
                yield Reader(process, selector, today, ranges, deadline)
        finally:
            try:
                result = stop_descendants(
                    existing, process.pid, process.returncode is not None
                )
                if result is not None:
                    process.returncode = result[0]
            finally:
                for stream in (process.stdin, process.stdout):
                    stream.close()
