"""Which tiles a project's places need, as ranges of PMTiles tile ids."""

import hashlib
import json
import math
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import asdict, dataclass

from pmtiles.tile import zxy_to_tileid

from metrics_book.project.map_places import Bounds

# Part of every digest: raise it when the same places would be cut, named or
# stored differently, and every deployment fetches its set again.
FORMAT = 1
# Web Mercator's own edge: a tile grid has nothing beyond it.
MAX_LATITUDE = 85.0511
AROUND_DEGREES = 2.0
STREET_MARGIN = 0.25


@dataclass(frozen=True)
class Area:
    """Every tile of these zooms that meets the bounds is stored."""

    minzoom: int
    maxzoom: int
    bounds: tuple[float, float, float, float]

    def document(self) -> dict[str, object]:
        """As the api sends it."""
        return {**asdict(self), "bounds": list(self.bounds)}


WORLD = Area(0, 5, (-180.0, -MAX_LATITUDE, 180.0, MAX_LATITUDE))
# The zooms places are drawn at in street detail, with names of their own.
STREET_ZOOMS = (11, 15)


def _padded(bounds: Bounds, degrees: float) -> tuple[float, float, float, float]:
    return (
        round(max(-180.0, bounds.west - degrees), 6),
        round(max(-MAX_LATITUDE, bounds.south - degrees), 6),
        round(min(180.0, bounds.east + degrees), 6),
        round(min(MAX_LATITUDE, bounds.north + degrees), 6),
    )


def areas_of(places: Sequence[Bounds]) -> tuple[Area, ...]:
    """The world far out, each place's surroundings closer in and its streets."""
    areas = [WORLD]
    for place in places:
        side = max(place.east - place.west, place.north - place.south)
        areas.append(Area(6, 10, _padded(place, AROUND_DEGREES)))
        areas.append(Area(*STREET_ZOOMS, _padded(place, side * STREET_MARGIN)))
    return tuple(areas)


def _digest(document: object) -> str:
    return hashlib.sha256(json.dumps(document, sort_keys=True).encode()).hexdigest()


def places_digest(places: Iterable[Bounds]) -> str:
    """Names the set these places need. A place's own name changes no tile, so
    renaming one asks for nothing."""
    return _digest([FORMAT, [asdict(place) for place in sorted(set(places))]])


def set_version(build: str, areas: Sequence[Area]) -> str:
    return _digest([FORMAT, build, [asdict(area) for area in areas]])


def _tile_x(longitude: float, zoom: int) -> int:
    n = 1 << zoom
    return min(n - 1, max(0, math.floor((longitude + 180) / 360 * n)))


def _tile_y(latitude: float, zoom: int) -> int:
    n = 1 << zoom
    turn = math.asinh(math.tan(math.radians(latitude)))
    return min(n - 1, max(0, math.floor((1 - turn / math.pi) / 2 * n)))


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
                    _tile_x(west, zoom),
                    _tile_y(north, zoom),
                    _tile_x(east, zoom),
                    _tile_y(south, zoom),
                )
            )
    merged: list[tuple[int, int]] = []
    for start, end in sorted(found):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    return merged
