"""Neighbourhood names, read from the tiles' own `places` layer.

The browser's map renderer draws letters from fonts the app ships, so a name
in a script it cannot shape is left out here. A vector tile comes from outside:
every read is bounds-checked, and a tile that breaks the format names nothing."""

import json
import math
from collections.abc import Iterator
from dataclasses import asdict, dataclass

import regex  # type: ignore[import-untyped]  # regex ships no type stubs

from metrics_book_runner.map_tiles.archive import varint

LAYER = b"places"
NAMES = 3_000
NAMES_BYTES = 400_000
NAME_CHARACTERS = 80
# No character takes more than four bytes.
NAME_BYTES = 4 * NAME_CHARACTERS
# A real tile's places layer has a few hundred features and their translations.
TILE_FEATURES = 10_000
TILE_TAGS = 500_000
# Past this many the smallest go; the list sent holds NAMES of them.
NAMES_HELD = 10_000
SAME_PLACE_KM = 2.0
# Arabic, Hebrew, Indic and other scripts need shaping the renderer lacks.
DRAWN = regex.compile(
    r"[\p{Latin}\p{Greek}\p{Cyrillic}\p{Han}\p{Hiragana}\p{Katakana}\p{Hangul}"
    r"\p{Common}\p{Inherited}]+"
)
UNPRINTABLE = regex.compile(r"\p{C}")


@dataclass(frozen=True)
class PlaceName:
    name: str
    lon: float
    lat: float
    rank: int


@dataclass(frozen=True)
class _Found:
    place: PlaceName
    population: int


def _fields(data: bytes) -> Iterator[tuple[int, int | bytes]]:
    """A protobuf message's fields: a number, or the bytes of a longer one."""
    at = 0
    while at < len(data):
        key, at = varint(data, at)
        kind = key & 7
        if kind == 0:
            value, at = varint(data, at)
            yield key >> 3, value
            continue
        if kind == 2:
            length, at = varint(data, at)
        elif kind in (1, 5):
            length = 8 if kind == 1 else 4
        else:
            raise ValueError("wire type")
        if length > len(data) - at:
            raise ValueError("length")
        yield key >> 3, data[at : at + length]
        at += length


def _numbers(data: bytes) -> Iterator[int]:
    at = 0
    while at < len(data):
        value, at = varint(data, at)
        yield value


def _messages(data: bytes, number: int) -> Iterator[bytes]:
    for found, value in _fields(data):
        if found == number and isinstance(value, bytes):
            yield value


def _value(data: bytes) -> str | int | None:
    """A tag's text or whole number; no other kind names a place."""
    for number, value in _fields(data):
        if number == 1 and isinstance(value, bytes):
            # Refused before it is decoded: one value can be the whole tile.
            return value.decode() if len(value) <= NAME_BYTES else None
        if number in (4, 5, 6) and isinstance(value, int):
            return _signed(value) if number == 6 else value
    return None


def drawable(name: object) -> str | None:
    """The name as a label draws it, or None when it cannot."""
    if not isinstance(name, str) or UNPRINTABLE.search(name):
        return None
    name = " ".join(name.split())
    if not 0 < len(name) <= NAME_CHARACTERS or not DRAWN.fullmatch(name):
        return None
    return name


# What Protomaps' basemap calls the places below a town. A locality is a
# settlement of any size: its detail tells, and farms and single houses, which
# are localities too, are left out.
VILLAGES = {"suburb", "borough", "quarter", "village", "hamlet", "locality"}


def _rank(kind: object, detail: object) -> int | None:
    if kind == "macrohood":
        return 1
    if kind == "neighbourhood" or (kind == "locality" and detail in VILLAGES):
        return 1 if detail in ("suburb", "borough", "quarter") else 2
    return None


def _signed(value: int) -> int:
    return (value >> 1) ^ -(value & 1)


def _first_point(geometry: bytes) -> tuple[int, int]:
    numbers = _numbers(geometry)
    command, x, y = next(numbers, 0), next(numbers, None), next(numbers, None)
    if command & 7 != 1 or x is None or y is None:
        raise ValueError("geometry")
    return _signed(x), _signed(y)


def _in_layer(layer: bytes, z: int, x: int, y: int) -> Iterator[_Found]:
    features: list[bytes] = []
    keys: list[bytes] = []
    values: list[bytes] = []
    extent = 4096
    for number, value in _fields(layer):
        if isinstance(value, bytes):
            if number in (2, 3, 4):
                (features, keys, values)[number - 2].append(value)
                if len(features) > TILE_FEATURES or len(keys) + len(values) > TILE_TAGS:
                    raise ValueError("count")
        elif number == 5:
            extent = value
    if not 0 < extent <= 1 << 16:
        raise ValueError("extent")
    names = [key.decode() for key in keys]
    # Features share values, so each is decoded at most once.
    decoded: dict[int, str | int | None] = {}
    for feature in features:
        parts = dict(_fields(feature))
        tags, geometry = parts.get(2), parts.get(4)
        if parts.get(3) != 1 or not isinstance(tags, bytes):
            continue
        numbers = list(_numbers(tags))
        if len(numbers) % 2 or not isinstance(geometry, bytes):
            raise ValueError("feature")
        said: dict[str, str | int | None] = {}
        for key, at in zip(numbers[::2], numbers[1::2], strict=True):
            if key >= len(names) or at >= len(values):
                raise ValueError("tag")
            if names[key] in ("kind", "kind_detail", "name", "name:en", "population"):
                if at not in decoded:
                    decoded[at] = _value(values[at])
                said[names[key]] = decoded[at]
        rank = _rank(said.get("kind"), said.get("kind_detail"))
        name = drawable(said.get("name:en")) or drawable(said.get("name"))
        if rank is None or name is None:
            continue
        across, down = _first_point(geometry)
        n = 1 << z
        if not (-extent <= across <= 2 * extent and -extent <= down <= 2 * extent):
            raise ValueError("point")
        if not (0 <= across < extent and 0 <= down < extent):
            # In the tile's buffer: the neighbour holds it inside its own edge,
            # and past the world's edge it has no place (longitude 180.00009).
            continue
        lon = (x + across / extent) / n * 360 - 180
        turn = math.pi * (1 - 2 * (y + down / extent) / n)
        people = said.get("population")
        yield _Found(
            PlaceName(
                name,
                round(lon, 5),
                round(math.degrees(math.atan(math.sinh(turn))), 5),
                rank,
            ),
            people if isinstance(people, int) else 0,
        )


class Names:
    """Gathers a set's names tile by tile and gives the list the API sends."""

    def __init__(self) -> None:
        self._found: dict[str, list[_Found]] = {}
        self._held = 0

    def read(self, tile: bytes, z: int, x: int, y: int) -> None:
        try:
            layers = [
                layer
                for layer in _messages(tile, 3)
                if next(_messages(layer, 1), None) == LAYER
            ]
            if len(layers) > 1:
                raise ValueError("layers")  # The format names a layer once.
            found = [each for layer in layers for each in _in_layer(layer, z, x, y)]
        except ValueError:  # UnicodeDecodeError is one too.
            return
        for each in found:
            self._add(each)

    def _add(self, found: _Found) -> None:
        # A label near a tile's edge is in the next tile too.
        same = self._found.setdefault(found.place.name, [])
        for index, other in enumerate(same):
            if _distance_km(found.place, other.place) < SAME_PLACE_KM:
                if found.place.rank < other.place.rank:
                    same[index] = found
                return
        same.append(found)
        self._held += 1
        if self._held > NAMES_HELD:
            self._drop_smallest()

    def _drop_smallest(self) -> None:
        """Keeps what the list would hold now: a place only ever moves up in it,
        so one dropped here could not have been sent."""
        kept = self._largest()[:NAMES]
        self._found, self._held = {}, len(kept)
        for each in kept:
            self._found.setdefault(each.place.name, []).append(each)

    def _largest(self) -> list[_Found]:
        return sorted(
            (each for same in self._found.values() for each in same),
            key=lambda each: (
                each.place.rank,
                -each.population,
                each.place.name,
                each.place.lon,
                each.place.lat,
            ),
        )

    def listed(self) -> list[dict[str, object]]:
        """Larger places first, so the caps drop the smallest."""
        rows: list[dict[str, object]] = []
        size = 2
        for each in self._largest()[:NAMES]:
            row = asdict(each.place)
            # As Postgres prints jsonb: escapes off, a space after each comma.
            size += len(json.dumps(row, ensure_ascii=False).encode()) + 2
            if size > NAMES_BYTES:
                break
            rows.append(row)
        return rows


def _distance_km(one: PlaceName, other: PlaceName) -> float:
    north = (one.lat - other.lat) * 111.32
    east = (one.lon - other.lon) * 111.32 * math.cos(math.radians(one.lat))
    return math.hypot(north, east)
