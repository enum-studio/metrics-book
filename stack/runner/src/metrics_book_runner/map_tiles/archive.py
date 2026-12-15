"""Reads a Protomaps daily build over HTTPS, a byte range at a time.

This is the one module of the job that opens a connection, and it reaches one
fixed host (docs/security/threat_model.md), from `child.py`'s process. Nothing a
project or a person writes becomes part of an address, and nothing read here is
trusted: every length is checked before it is asked for or decompressed."""

import threading
import time
import zlib
from bisect import bisect_right
from collections import deque
from collections.abc import Iterable, Iterator, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import date, timedelta
from typing import NamedTuple, NoReturn

import httpx
from pmtiles.tile import (
    Compression,
    HeaderDict,
    MagicNumberNotFound,
    SpecVersionUnsupported,
    TileType,
    deserialize_header,
)

from metrics_book.output import codes
from metrics_book_runner.refusals import StepRefusal

ORIGIN = "https://build.protomaps.com"
# The specification keeps the header and the root directory in the first 16 KiB.
HEAD_BYTES = 16_384
HEADER_BYTES = 127
BUILDS_TRIED = 14
PARALLEL = 8
REQUEST_BYTES = 8 * 1024**2
GAP_BYTES = 256 * 1024
# The largest tile of a real build is under 400 KB; the table refuses more than this.
TILE_BYTES = 1024**2
DIRECTORY_BYTES = 1024**2
DIRECTORIES_BYTES = 128 * 1024**2
DIRECTORY_PLAIN_BYTES = 16 * 1024**2
DIRECTORY_ENTRIES = 250_000
DIRECTORY_DEPTH = 4
ATTEMPTS = 3
TIMEOUT = httpx.Timeout(20, connect=10)


class Piece(NamedTuple):
    """Tiles with consecutive ids that share one stored blob."""

    first: int
    tiles: int
    offset: int
    length: int


class Entry(NamedTuple):
    tile_id: int
    run_length: int
    offset: int
    length: int


@dataclass(frozen=True)
class Span:
    """One request: its bytes in the archive and the pieces it holds."""

    start: int
    end: int
    pieces: tuple[Piece, ...]


def fetch_refused(value: str | int | None, rule: str) -> StepRefusal:
    return StepRefusal(
        codes.MAP_TILES_FETCH_REFUSED,
        field="build.protomaps.com",
        value=value,
        rule=rule,
        suggestion="The set in use stays. Run mbr run map_tiles once the jobs "
        "container reaches build.protomaps.com over HTTPS",
    )


def archive_invalid(value: str | int | None, rule: str) -> StepRefusal:
    return StepRefusal(
        codes.MAP_TILES_ARCHIVE_INVALID,
        field="build.protomaps.com",
        value=value,
        rule=rule,
        suggestion="The set in use stays. Run mbr run map_tiles after the next "
        "daily build",
    )


def _invalid(value: str | int | None, rule: str) -> NoReturn:
    raise archive_invalid(value, rule)


def gunzip(data: bytes, limit: int, what: str) -> bytes:
    """The one gzip member data holds, refused before it passes limit bytes."""
    reader = zlib.decompressobj(wbits=31)
    try:
        plain = reader.decompress(data, limit + 1)
    except zlib.error:
        _invalid(len(data), f"A {what} is gzip")
    if len(plain) > limit:
        _invalid(len(data), f"A {what} opens to at most {limit} bytes")
    if not reader.eof or reader.unused_data:
        _invalid(len(data), f"A {what} is one whole gzip member")
    return plain


def varint(data: bytes, at: int) -> tuple[int, int]:
    """The number at `at` and where the next one starts; ValueError past the end
    or past 64 bits."""
    value = shift = 0
    while shift < 70:
        if at >= len(data):
            break
        byte = data[at]
        at += 1
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, at
        shift += 7
    raise ValueError("varint")


def read_directory(data: bytes) -> list[Entry]:
    """A directory's entries in id order. The pmtiles package reads these too,
    but opens the gzip without a limit."""
    plain = gunzip(data, DIRECTORY_PLAIN_BYTES, "directory")
    columns: list[list[int]] = []
    try:
        count, at = varint(plain, 0)
        # Every entry takes four numbers of a byte or more.
        if not 0 < count <= len(plain) // 4:
            raise ValueError("count")
        if count > DIRECTORY_ENTRIES:
            _invalid(count, f"A directory lists at most {DIRECTORY_ENTRIES} entries")
        for _ in range(4):
            column = []
            for _ in range(count):
                value, at = varint(plain, at)
                column.append(value)
            columns.append(column)
    except ValueError:
        _invalid(len(data), "A directory lists as many entries as it says")
    entries: list[Entry] = []
    tile_id = free_id = free_byte = 0
    for index, (delta, run, length, offset) in enumerate(zip(*columns, strict=True)):
        tile_id += delta
        if index and (not delta or tile_id < free_id):
            _invalid(index, "A directory's entries are in order and never overlap")
        if not length or not (index or offset):
            _invalid(index, "A directory's entry says where its bytes are")
        # Zero means right after the entry before it.
        start = offset - 1 if offset else free_byte
        entries.append(Entry(tile_id, run, start, length))
        free_id, free_byte = tile_id + run, start + length
    return entries


def open_client(transport: httpx.BaseTransport | None = None) -> httpx.Client:
    # No redirects, and no proxy or certificate from the environment.
    return httpx.Client(
        timeout=TIMEOUT,
        follow_redirects=False,
        trust_env=False,
        limits=httpx.Limits(max_connections=PARALLEL),
        transport=transport,
    )


class Archive:
    """One daily build, pinned to the size and version its first answer gave."""

    def __init__(
        self,
        client: httpx.Client,
        build: str,
        deadline: float,
        retry_seconds: float = 1.0,
    ) -> None:
        self.build = build
        self._client = client
        self._deadline = deadline
        self._retry_seconds = retry_seconds
        self._stopped = threading.Event()
        self._size: int | None = None
        self._etag: str | None = None
        head = self._read(0, HEAD_BYTES)
        self._header = self._checked_header(head)
        root = self._header["root_offset"]
        self._root = head[root : root + self._header["root_length"]]

    def _checked_header(self, head: bytes) -> HeaderDict:
        try:
            header = deserialize_header(head[:HEADER_BYTES])
        except (MagicNumberNotFound, SpecVersionUnsupported, ValueError):
            _invalid(self.build, "The build is a PMTiles version 3 archive")
        if (
            header["tile_type"] is not TileType.MVT
            or header["tile_compression"] is not Compression.GZIP
            or header["internal_compression"] is not Compression.GZIP
            or (header["min_zoom"], header["max_zoom"]) != (0, 15)
        ):
            _invalid(self.build, "The build holds gzip vector tiles of zoom 0 to 15")
        assert self._size is not None
        if (
            header["root_offset"] < HEADER_BYTES
            or header["root_offset"] + header["root_length"] > HEAD_BYTES
            or header["leaf_directory_offset"] + header["leaf_directory_length"]
            > self._size
            or header["tile_data_offset"] + header["tile_data_length"] > self._size
        ):
            _invalid(self.build, "The build's parts lie inside it")
        return header

    def _read(self, start: int, length: int) -> bytes:
        for attempt in range(1, ATTEMPTS + 1):
            try:
                body = self._request(start, length)
            except httpx.HTTPError as error:
                if attempt == ATTEMPTS:
                    # The error's name only: its text can name an address.
                    raise fetch_refused(
                        type(error).__name__, "The build's host answers"
                    ) from None
                body = None
            if body is not None:
                return body
            self._stopped.wait(self._retry_seconds * attempt)
        raise fetch_refused("busy", "The build's host answers")

    def _request(self, start: int, length: int) -> bytes | None:
        """The bytes, or None when the host asks to come back later."""
        last = start + length - 1
        with self._client.stream(
            "GET",
            f"{ORIGIN}/{self.build}.pmtiles",
            headers={"Range": f"bytes={start}-{last}", "Accept-Encoding": "identity"},
        ) as response:
            if response.status_code == 429 or response.status_code >= 500:
                return None
            if response.status_code == 404 and self._size is None:
                raise BuildMissing
            if response.status_code != 206:
                raise fetch_refused(
                    response.status_code, "A range request is answered with 206"
                )
            sent = response.headers.get("content-range", "")
            size = sent.removeprefix(f"bytes {start}-{last}/")
            if size == sent or not size.isascii() or not size.isdigit():
                raise fetch_refused(start, "The answer is the range that was asked")
            if response.headers.get("content-encoding", "identity") != "identity":
                raise fetch_refused(start, "The answer is the archive's own bytes")
            version = (int(size), response.headers.get("etag"))
            if self._size is None:
                self._size, self._etag = version
            if version != (self._size, self._etag):
                raise fetch_refused(self.build, "The build stays the same while read")
            body = bytearray()
            for chunk in response.iter_raw():
                body += chunk
                if len(body) > length:
                    break
                if self._stopped.is_set() or time.monotonic() > self._deadline:
                    raise fetch_refused(start, "The fetch ends within its deadline")
            if len(body) != length:
                raise fetch_refused(
                    len(body), f"The answer is the {length} bytes that were asked"
                )
            return bytes(body)

    def _in_order(self, requests: Iterable[tuple[int, int]]) -> Iterator[bytes]:
        """Each range's bytes in the order given, a few requests ahead."""
        waiting: deque[Future[bytes]] = deque()
        pool = ThreadPoolExecutor(PARALLEL, thread_name_prefix="map_tiles")
        try:
            for start, length in requests:
                waiting.append(pool.submit(self._read, start, length))
                if len(waiting) == PARALLEL:
                    yield waiting.popleft().result()
            while waiting:
                yield waiting.popleft().result()
        except BaseException:
            self._stopped.set()
            raise
        finally:
            pool.shutdown(cancel_futures=True)

    def pieces(self, ranges: Sequence[tuple[int, int]]) -> list[Piece]:
        """What the archive holds of these tile ids, from its directories alone."""
        starts = [start for start, _ in ranges]

        def wanted(first: int, end: int) -> Iterator[tuple[int, int]]:
            index = max(0, bisect_right(starts, first) - 1)
            while index < len(ranges) and ranges[index][0] < end:
                low, high = max(first, ranges[index][0]), min(end, ranges[index][1])
                if low < high:
                    yield low, high
                index += 1

        found: list[Piece] = []
        leaves = self._header["leaf_directory_offset"]
        # A directory answers for the ids its pointer spans and no other.
        level = [(0, 1 << 62, self._root)]
        read = 0
        for _ in range(DIRECTORY_DEPTH):
            pointers: list[tuple[int, int, Entry]] = []
            for first, end, data in level:
                entries = read_directory(data)
                if entries[0].tile_id < first or entries[-1].tile_id >= end:
                    _invalid(entries[0].tile_id, "A directory holds its own tile ids")
                for index, entry in enumerate(entries):
                    if entry.run_length:
                        stop = entry.tile_id + entry.run_length
                        if (
                            stop > end
                            or entry.offset + entry.length
                            > self._header["tile_data_length"]
                        ):
                            _invalid(entry.tile_id, "A tile lies inside the build")
                        found.extend(
                            Piece(low, high - low, entry.offset, entry.length)
                            for low, high in wanted(entry.tile_id, stop)
                        )
                        continue
                    last = index + 1 == len(entries)
                    stop = end if last else entries[index + 1].tile_id
                    if any(wanted(entry.tile_id, stop)):
                        pointers.append((entry.tile_id, stop, entry))
            if not pointers:
                return found
            for _, _, entry in pointers:
                read += entry.length
                if (
                    entry.length > DIRECTORY_BYTES
                    or read > DIRECTORIES_BYTES
                    or entry.offset + entry.length
                    > self._header["leaf_directory_length"]
                ):
                    _invalid(entry.length, "A directory is small and in the build")
            # Read and opened one level at a time; a level is capped above.
            blobs = self._in_order(
                (leaves + entry.offset, entry.length) for _, _, entry in pointers
            )
            level = [
                (first, stop, data)
                for (first, stop, _), data in zip(pointers, blobs, strict=True)
            ]
        _invalid(DIRECTORY_DEPTH, "The build's directories are a few levels deep")

    def tiles(self, spans: Sequence[Span]) -> Iterator[tuple[Piece, bytes]]:
        """Each piece with its blob, whole requests at a time."""
        base = self._header["tile_data_offset"]
        bodies = self._in_order((base + s.start, s.end - s.start) for s in spans)
        for span, body in zip(spans, bodies, strict=True):
            for piece in span.pieces:
                at = piece.offset - span.start
                yield piece, body[at : at + piece.length]


class BuildMissing(Exception):  # noqa: N818 - an answer, not a failure
    """No build was published for that day."""


def recent_builds(today: date) -> list[str]:
    """The builds that may be read, the newest first."""
    return [
        f"{today - timedelta(days=days):%Y%m%d}" for days in range(1, BUILDS_TRIED + 1)
    ]


def newest_build(
    client: httpx.Client, today: date, deadline: float, retry_seconds: float = 1.0
) -> Archive:
    for build in recent_builds(today):
        try:
            return Archive(client, build, deadline, retry_seconds)
        except BuildMissing:
            continue
    raise fetch_refused(
        BUILDS_TRIED, f"One of the last {BUILDS_TRIED} days has a build"
    )


def spans_of(pieces: Iterable[Piece]) -> list[Span]:
    """Neighbouring blobs as one request, over gaps cheaper than another one."""
    spans: list[Span] = []
    held: list[Piece] = []
    start = end = 0
    for piece in sorted(pieces, key=lambda each: (each.offset, each.length)):
        stop = piece.offset + piece.length
        if held and (
            piece.offset - end > GAP_BYTES or max(stop, end) - start > REQUEST_BYTES
        ):
            spans.append(Span(start, end, tuple(held)))
            held = []
        if not held:
            start = end = piece.offset
        held.append(piece)
        end = max(end, stop)
    if held:
        spans.append(Span(start, end, tuple(held)))
    return spans
