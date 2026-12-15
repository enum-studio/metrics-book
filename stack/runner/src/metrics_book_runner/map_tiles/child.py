"""Reads a build in a process of its own, which holds no credential.

Everything that touches the host's bytes runs here: the requests, the
directories, the gzip and the vector tiles. `map_tiles/fetch.py` starts it,
checks every message it sends and kills it at the deadline."""

import json
import platform
import resource
import struct
import sys
import time
from datetime import date
from typing import BinaryIO

from pmtiles.tile import tileid_to_zxy

from metrics_book_runner.map_tiles import archive
from metrics_book_runner.map_tiles.names import NAMES_BYTES, Names
from metrics_book_runner.refusals import StepRefusal

# A message is its kind, its length and its body.
HEAD = struct.Struct(">cI")
BUILD, TOTALS, TILE, NAMES, REFUSED = b"B", b"T", b"D", b"N", b"R"
# A tile message is the first tile id, how many ids share the blob, and the blob.
TILE_HEAD = struct.Struct(">QI")
LIMITS = {
    BUILD: 64,
    TOTALS: 256,
    TILE: TILE_HEAD.size + archive.TILE_BYTES,
    NAMES: NAMES_BYTES,
    REFUSED: 1024,
}
# Eight requests of 8 MiB, the directories and a million pieces fit well inside.
ADDRESS_BYTES = 2 * 1024**3
# The largest real tile opens to well under 4 MiB; a browser opens each one.
TILE_PLAIN_BYTES = 16 * 1024**2
NAMES_ZOOM = 12


def limit_memory() -> None:
    # macOS, where only tests run, refuses this limit.
    if platform.system() == "Linux":
        hard = resource.getrlimit(resource.RLIMIT_AS)[1]
        most = (
            ADDRESS_BYTES
            if hard == resource.RLIM_INFINITY
            else min(hard, ADDRESS_BYTES)
        )
        resource.setrlimit(resource.RLIMIT_AS, (most, most))


def send(out: BinaryIO, kind: bytes, *parts: bytes) -> None:
    out.write(HEAD.pack(kind, sum(map(len, parts))))
    for part in parts:
        out.write(part)
    if kind != TILE:
        out.flush()


def send_json(out: BinaryIO, kind: bytes, document: object) -> None:
    send(
        out,
        kind,
        json.dumps(document, ensure_ascii=False, separators=(",", ":")).encode(),
    )


def told_to_go_on(source: BinaryIO) -> bool:
    """The worker answers the build and the totals before more is downloaded."""
    return source.readline() == b"\n"


def read_build(source: BinaryIO, out: BinaryIO) -> None:
    request = json.loads(source.readline())
    deadline = time.monotonic() + request["seconds"]
    with archive.open_client() as client:
        build = archive.newest_build(
            client, date.fromisoformat(request["today"]), deadline
        )
        send_json(out, BUILD, {"build": build.build})
        if not told_to_go_on(source):
            return
        pieces = build.pieces([(start, end) for start, end in request["ranges"]])
        if not pieces:
            raise archive.archive_invalid(
                build.build, "A build holds the world's tiles"
            )
        spans = archive.spans_of(pieces)
        send_json(
            out,
            TOTALS,
            {
                "tiles": sum(piece.tiles for piece in pieces),
                "bytes": sum(piece.tiles * piece.length for piece in pieces),
                "largest": max(piece.length for piece in pieces),
                # Gaps between wanted tiles are read too.
                "download": sum(span.end - span.start for span in spans),
            },
        )
        if not told_to_go_on(source):
            return
        names = Names()
        for piece, data in build.tiles(spans):
            # Every tile is opened once here, so no browser meets one that is
            # broken or opens without end.
            plain = archive.gunzip(data, TILE_PLAIN_BYTES, "tile")
            for tile_id in range(piece.first, piece.first + piece.tiles):
                z, x, y = tileid_to_zxy(tile_id)
                if z == NAMES_ZOOM:
                    names.read(plain, z, x, y)
            send(out, TILE, TILE_HEAD.pack(piece.first, piece.tiles), data)
        send_json(out, NAMES, names.listed())


def main() -> None:
    limit_memory()
    out = sys.stdout.buffer
    try:
        read_build(sys.stdin.buffer, out)
    except StepRefusal as refusal:
        refused = refusal.refused
    except Exception as error:
        # The error's name only: its text can quote what the host sent.
        refused = archive.archive_invalid(
            type(error).__name__, "The build can be read"
        ).refused
    else:
        return
    send_json(
        out,
        REFUSED,
        {"code": refused.code, "value": refused.value, "rule": refused.rule},
    )


if __name__ == "__main__":
    main()
