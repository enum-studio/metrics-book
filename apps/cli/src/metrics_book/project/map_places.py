"""The places a page's map names: what street detail the map tiles job keeps."""

import math
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass
from itertools import pairwise
from pathlib import Path
from typing import Any

from metrics_book.project.pages import load_pages

MIN_SIDE_DEGREES = 0.01
MAX_SIDE_DEGREES = 5.0
# Ids and offsets are held in memory until the download is planned.
MAX_TILES = 1_000_000
# Web Mercator's own edge: a tile grid has nothing beyond it.
MAX_LATITUDE = 85.0511
AROUND_DEGREES = 2.0
STREET_MARGIN = 0.25
# The zooms places are drawn at in street detail, with names of their own.
STREET_ZOOMS = (11, 15)


@dataclass(frozen=True, order=True)
class Bounds:
    """Degrees, west below east and south below north."""

    west: float
    south: float
    east: float
    north: float

    @classmethod
    def read(cls, entry: Mapping[str, Any]) -> "Bounds":
        return cls(*(float(entry[k]) for k in ("west", "south", "east", "north")))


@dataclass(frozen=True)
class PlaceProblem:
    """What JSON schema cannot say about a place: field is below places."""

    index: int
    field: tuple[str, ...]
    value: object
    rule: str
    suggestion: str


def place_problems(places: Iterable[Mapping[str, Any]]) -> Iterator[PlaceProblem]:
    seen: set[str] = set()
    for index, place in enumerate(places):
        name = place["name"]
        if name in seen:
            yield PlaceProblem(
                index,
                ("name",),
                name,
                "A map names each place once",
                f"Rename the place or remove the second {name}",
            )
        seen.add(name)
        bounds = Bounds.read(place["bounds"])
        for low, high, start, end in (
            ("west", "east", bounds.west, bounds.east),
            ("south", "north", bounds.south, bounds.north),
        ):
            side = round(end - start, 9)
            # Written so a NaN, which no comparison holds for, is refused too.
            if start < end and MIN_SIDE_DEGREES <= side <= MAX_SIDE_DEGREES:
                continue
            if start >= end:
                yield PlaceProblem(
                    index,
                    ("bounds", low),
                    start,
                    f"A place's {low} is less than its {high}",
                    f"Swap them: {low}: {end:g}, {high}: {start:g}",
                )
                continue
            yield PlaceProblem(
                index,
                ("bounds", high),
                end,
                f"A place is {MIN_SIDE_DEGREES:g} to {MAX_SIDE_DEGREES:g} degrees "
                f"from {low} to {high}; this one is {side:g}",
                "Draw the bounds around one city or region, such as "
                "{west: -9.25, south: 38.68, east: -9.08, north: 38.80} for Lisbon",
            )


def project_places(root: Path) -> tuple[Bounds, ...]:
    """The bounds of every place the project's maps name, once each, sorted.

    Raises ProjectError for a page outside the format and ValueError for a
    place mb check refuses."""
    found: set[Bounds] = set()
    for page in load_pages(root):
        for section in page.document["sections"]:
            for block in section["blocks"]:
                inputs = block.get("map")
                places = inputs.get("places") if isinstance(inputs, dict) else None
                if not places:
                    continue
                for problem in place_problems(places):
                    raise ValueError(
                        f"pages/{page.path}.yml places.{problem.index}."
                        f"{'.'.join(problem.field)}: {problem.rule}"
                    )
                found.update(Bounds.read(place["bounds"]) for place in places)
    return tuple(sorted(found))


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


def _padded(bounds: Bounds, degrees: float) -> tuple[float, float, float, float]:
    return (
        round(max(-180.0, bounds.west - degrees), 6),
        round(max(-MAX_LATITUDE, bounds.south - degrees), 6),
        round(min(180.0, bounds.east + degrees), 6),
        round(min(MAX_LATITUDE, bounds.north + degrees), 6),
    )


def areas_of(places: Sequence[Bounds]) -> tuple[Area, ...]:
    """The world far out, each place's surroundings closer in and its streets.
    The map tiles job cuts exactly these."""
    areas = [WORLD]
    for place in places:
        side = max(place.east - place.west, place.north - place.south)
        areas.append(Area(6, 10, _padded(place, AROUND_DEGREES)))
        areas.append(Area(*STREET_ZOOMS, _padded(place, side * STREET_MARGIN)))
    return tuple(areas)


def tile_x(longitude: float, zoom: int) -> int:
    n = 1 << zoom
    return min(n - 1, max(0, math.floor((longitude + 180) / 360 * n)))


def tile_y(latitude: float, zoom: int) -> int:
    n = 1 << zoom
    turn = math.asinh(math.tan(math.radians(latitude)))
    return min(n - 1, max(0, math.floor((1 - turn / math.pi) / 2 * n)))


def tile_count(areas: Iterable[Area]) -> int:
    """How many tiles the areas hold together, each counted once: the job's
    tile ranges add up to the same number, and refuse a set over MAX_TILES."""
    rectangles: dict[int, list[tuple[int, int, int, int]]] = {}
    for area in areas:
        west, south, east, north = area.bounds
        for zoom in range(area.minzoom, area.maxzoom + 1):
            rectangles.setdefault(zoom, []).append(
                (
                    tile_x(west, zoom),
                    tile_y(north, zoom),
                    tile_x(east, zoom),
                    tile_y(south, zoom),
                )
            )
    total = 0
    for found in rectangles.values():
        edges = sorted(
            {edge for left, _, right, _ in found for edge in (left, right + 1)}
        )
        for start, end in pairwise(edges):
            rows = sorted(
                (top, bottom)
                for left, top, right, bottom in found
                if left <= start and end <= right + 1
            )
            reached = -1
            for top, bottom in rows:
                first = max(top, reached + 1)
                if bottom >= first:
                    total += (end - start) * (bottom - first + 1)
                    reached = bottom
    return total


def too_many_tiles(places: Sequence[Bounds]) -> tuple[int, str] | None:
    """The tiles these places need and a way to fit, when they need over
    MAX_TILES; None when they fit."""
    ordered = sorted(places)
    needed = tile_count(areas_of(ordered))
    if needed <= MAX_TILES:
        return None
    fitting = 0
    while (
        fitting < len(ordered)
        and tile_count(areas_of(ordered[: fitting + 1])) <= MAX_TILES
    ):
        fitting += 1
    if fitting:
        return needed, (
            f"Name at most {fitting} of these places in the project, or draw "
            "smaller bounds around them"
        )
    # Not even the first fits: halve its sides about its centre until it does.
    first, side = ordered[0], MAX_SIDE_DEGREES
    while side > MIN_SIDE_DEGREES:
        side = round(side / 2, 4)
        middle = ((first.west + first.east) / 2, (first.south + first.north) / 2)
        alone = Bounds(
            middle[0] - side / 2,
            middle[1] - side / 2,
            middle[0] + side / 2,
            middle[1] + side / 2,
        )
        if tile_count(areas_of([alone])) <= MAX_TILES:
            break
    return needed, f"Draw each place at most {side:g} degrees from side to side"
