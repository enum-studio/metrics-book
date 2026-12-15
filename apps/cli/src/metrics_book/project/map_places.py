"""The places a page's map names: what street detail the map tiles job keeps."""

from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from metrics_book.project.pages import load_pages

MIN_SIDE_DEGREES = 0.01
MAX_SIDE_DEGREES = 5.0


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
