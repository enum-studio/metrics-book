"""A small Protomaps build and the host that serves it, with no network."""

import gzip
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

import httpx
from pmtiles.tile import (
    Compression,
    Entry,
    TileType,
    serialize_directory,
    serialize_header,
    zxy_to_tileid,
)
from pmtiles.writer import build_roots_leaves

from metrics_book.project.map_places import Bounds
from metrics_book_runner.map_tiles import areas

LISBON = Bounds(-9.15, 38.70, -9.13, 38.72)


def number(value: int) -> bytes:
    out = bytearray()
    while value > 0x7F:
        out.append(value & 0x7F | 0x80)
        value >>= 7
    return bytes([*out, value])


def field(key: int, value: int | bytes) -> bytes:
    if isinstance(value, int):
        return number(key << 3) + number(value)
    return number(key << 3 | 2) + number(len(value)) + value


def places_tile(
    *places: Mapping[str, str | int],
    layer: bytes = b"places",
    at: int = 2048,
    across: int | None = None,
) -> bytes:
    """A vector tile whose features are points with these tags."""
    keys: list[str] = []
    values: list[bytes] = []
    features = b""
    for index, tags in enumerate(places):
        packed = b""
        for key, value in tags.items():
            if key not in keys:
                keys.append(key)
            values.append(
                field(1, value.encode()) if isinstance(value, str) else field(4, value)
            )
            packed += number(keys.index(key)) + number(len(values) - 1)
        x = at + index if across is None else across
        point = number(9) + number((x << 1) ^ (x >> 63)) + number(2 * at)
        features += field(2, field(2, packed) + field(3, 1) + field(4, point))
    body = field(1, layer) + features
    body += b"".join(field(3, key.encode()) for key in keys)
    body += b"".join(field(4, value) for value in values)
    return field(3, body + field(5, 4096) + field(15, 2))


def zipped(plain: bytes) -> bytes:
    return gzip.compress(plain, mtime=0)


OCEAN = zipped(places_tile(layer=b"water"))


def tiles_of(place: Bounds = LISBON) -> dict[int, bytes]:
    """Every tile the place asks for: the same sea everywhere, and at zoom 12
    a tile that names Alfama."""
    found = {
        tile_id: OCEAN
        for start, end in areas.tile_ranges(areas.areas_of((place,)))
        for tile_id in range(start, end)
    }
    west, north = areas.tile_x(place.west, 12), areas.tile_y(place.north, 12)
    found[zxy_to_tileid(12, west, north)] = zipped(
        places_tile(
            {"kind": "neighbourhood", "kind_detail": "suburb", "name": "Alfama"}
        )
    )
    return found


def build_of(
    tiles: Mapping[int, bytes],
    *,
    leaf_size: int = 64,
    directory: Callable[[list[Entry]], None] = lambda entries: None,
    **header: object,
) -> bytes:
    """An archive as the pmtiles package writes one, always with leaves."""
    blobs: dict[bytes, int] = {}
    data = b""
    entries: list[Entry] = []
    for tile_id in sorted(tiles):
        blob = tiles[tile_id]
        if blob not in blobs:
            blobs[blob] = len(data)
            data += blob
        last = entries[-1] if entries else None
        if (
            last
            and last.offset == blobs[blob]
            and tile_id == last.tile_id + last.run_length
        ):
            last.run_length += 1
        else:
            entries.append(Entry(tile_id, blobs[blob], len(blob), 1))
    directory(entries)
    root, leaves, _ = build_roots_leaves(entries, leaf_size)
    assert len(root) < 16_000 and serialize_directory(entries)
    leaf_start = 16_384
    fields = {
        "root_offset": 127,
        "root_length": len(root),
        "metadata_offset": 127 + len(root),
        "metadata_length": 0,
        "leaf_directory_offset": leaf_start,
        "leaf_directory_length": len(leaves),
        "tile_data_offset": leaf_start + len(leaves),
        "tile_data_length": len(data),
        "clustered": True,
        "internal_compression": Compression.GZIP,
        "tile_compression": Compression.GZIP,
        "tile_type": TileType.MVT,
        "min_zoom": 0,
        "max_zoom": 15,
        **header,
    }
    head = serialize_header(fields) + root
    return head.ljust(leaf_start, b"\0") + leaves + data


@dataclass(frozen=True)
class Answer:
    status: int
    headers: dict[str, str]
    body: bytes


class Host:
    """build.protomaps.com, holding one build; `change` edits an answer."""

    def __init__(self, build: bytes, day: str) -> None:
        self.build = build
        self.day = day
        self.asked: list[tuple[int, int]] = []
        self.paths: list[str] = []
        self.change: Callable[[Answer], Answer] = lambda answer: answer

    def __call__(self, request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        assert (request.url.scheme, request.url.host) == (
            "https",
            "build.protomaps.com",
        )
        self.paths.append(request.url.path)
        if request.url.path != f"/{self.day}.pmtiles":
            return httpx.Response(404)
        first, last = map(int, request.headers["range"][len("bytes=") :].split("-"))
        self.asked.append((first, last + 1 - first))
        size = {"content-range": f"bytes {first}-{last}/{len(self.build)}"}
        answer = self.change(
            Answer(206, {**size, "etag": '"one"'}, self.build[first : last + 1])
        )
        return httpx.Response(
            answer.status,
            headers=answer.headers,
            stream=httpx.ByteStream(answer.body),
        )


PROBE = Path(__file__).with_name("map_tiles_child_probe.py")


class Served:
    """A build in a folder, and the child that reads it from there."""

    def __init__(self, folder: Path, build: bytes, day: str) -> None:
        self.folder = folder
        self.command = (sys.executable, "-I", str(PROBE), str(folder), day)
        self.change("")
        self.hold(build)

    def hold(self, build: bytes) -> None:
        (self.folder / "build").write_bytes(build)

    def change(self, name: str) -> None:
        (self.folder / "change").write_text(name)

    def asked(self) -> int:
        """How many ranges were read, over every run."""
        log = self.folder / "asked"
        return len(log.read_text().splitlines()) if log.exists() else 0
