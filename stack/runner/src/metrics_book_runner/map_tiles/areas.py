"""Which tiles a project's places need, as ranges of PMTiles tile ids."""

import hashlib
import json
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import asdict

from pmtiles.tile import zxy_to_tileid

from metrics_book.project.map_places import (
    STREET_ZOOMS,
    WORLD,
    Area,
    Bounds,
    areas_of,
    tile_x,
    tile_y,
)

__all__ = ["STREET_ZOOMS", "WORLD", "Area", "areas_of", "tile_x", "tile_y"]

# Part of every digest: raise it when the same places would be cut, named or
# stored differently, and every deployment fetches its set again.
FORMAT = 1


def _digest(document: object) -> str:
    return hashlib.sha256(json.dumps(document, sort_keys=True).encode()).hexdigest()


def places_digest(places: Iterable[Bounds]) -> str:
    """Names the set these places need. A place's own name changes no tile, so
    renaming one asks for nothing."""
    return _digest([FORMAT, [asdict(place) for place in sorted(set(places))]])


def set_version(build: str, areas: Sequence[Area]) -> str:
    return _digest([FORMAT, build, [asdict(area) for area in areas]])


def _first_id(zoom: int) -> int:
    return ((1 << (2 * zoom)) - 1) // 3


def _rectangle(
    zoom: int, left: int, top: int, right: int, bottom: int
) -> Iterator[tuple[int, int]]:
    """A rectangle's tile ids, as ranges with an open end.

    Ids follow a Hilbert curve, so the tiles below one tile are one run of ids:
    going down from the world and stopping at each tile that lies wholly inside
    costs the rectangle's edge, not its area."""
    pending = [(0, 0, 0)]
    while pending:
        z, x, y = pending.pop()
        size = 1 << (zoom - z)
        west, north = x * size, y * size
        east, south = west + size - 1, north + size - 1
        if west > right or east < left or north > bottom or south < top:
            continue
        if west >= left and east <= right and north >= top and south <= bottom:
            index = zxy_to_tileid(z, x, y) - _first_id(z)
            start = _first_id(zoom) + index * size * size
            yield start, start + size * size
            continue
        pending.extend(
            (z + 1, 2 * x + dx, 2 * y + dy) for dx in (0, 1) for dy in (0, 1)
        )


def tile_ranges(areas: Iterable[Area]) -> list[tuple[int, int]]:
    """The areas' tile ids, sorted, each once."""
    found: list[tuple[int, int]] = []
    for area in areas:
        west, south, east, north = area.bounds
        for zoom in range(area.minzoom, area.maxzoom + 1):
            found.extend(
                _rectangle(
                    zoom,
                    tile_x(west, zoom),
                    tile_y(north, zoom),
                    tile_x(east, zoom),
                    tile_y(south, zoom),
                )
            )
    merged: list[tuple[int, int]] = []
    for start, end in sorted(found):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    return merged
