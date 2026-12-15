"""What the map tiles job trusts of a build it downloads: nothing.

No test here reaches the network: the host is a local transport, and the build
is written with the pmtiles package, which the job's own reader must agree with."""

import gzip
import io
import json
import math
import time
from collections.abc import Callable
from dataclasses import replace
from datetime import date
from itertools import pairwise
from pathlib import Path
from unittest.mock import Mock

import httpx
import psycopg
import pytest
from map_tiles_support import (
    LISBON,
    OCEAN,
    Answer,
    Host,
    build_of,
    field,
    number,
    places_tile,
    tiles_of,
    zipped,
)
from pmtiles.tile import Compression, Entry, TileType, tileid_to_zxy, zxy_to_tileid

from metrics_book.project import map_places
from metrics_book.project.map_places import Bounds
from metrics_book_runner.jobs import map_tiles
from metrics_book_runner.map_tiles import archive, areas, child, fetch
from metrics_book_runner.map_tiles import names as name_reader
from metrics_book_runner.map_tiles.names import Names
from metrics_book_runner.refusals import StepRefusal

TODAY = date(2026, 12, 15)
DAY = "20261214"


def opened(host: Host) -> archive.Archive:
    client = archive.open_client(httpx.MockTransport(host))
    return archive.newest_build(client, TODAY, time.monotonic() + 60, 0)


def read(host: Host, place: Bounds = LISBON) -> dict[int, bytes]:
    build = opened(host)
    pieces = build.pieces(areas.tile_ranges(areas.areas_of((place,))))
    return {
        tile_id: data
        for piece, data in build.tiles(archive.spans_of(pieces))
        for tile_id in range(piece.first, piece.first + piece.tiles)
    }


def refused(call: Callable[[], object]) -> StepRefusal:
    with pytest.raises(StepRefusal) as caught:
        call()
    return caught.value


def test_ranges_are_exactly_the_tiles_that_meet_the_areas() -> None:
    wanted = areas.areas_of((LISBON, Bounds(179.0, -17.0, 180.0, -16.5)))
    expected = set()
    for area in wanted:
        west, south, east, north = area.bounds
        for z in range(area.minzoom, area.maxzoom + 1):
            n = 1 << z
            for x in range(n) if z < 9 else range(areas.tile_x(west, z), n):
                left, right = x / n * 360 - 180, (x + 1) / n * 360 - 180
                if right <= west or left > east:
                    continue
                for y in range(n):
                    top, bottom = (
                        math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * edge / n))))
                        for edge in (y, y + 1)
                    )
                    if top > south and bottom < north:
                        expected.add(zxy_to_tileid(z, x, y))
    ranges = areas.tile_ranges(wanted)
    assert all(a[1] < b[0] for a, b in pairwise(ranges))
    assert {i for start, end in ranges for i in range(start, end)} == expected
    assert [area.document()["minzoom"] for area in wanted] == [0, 6, 11, 6, 11]


@pytest.mark.parametrize(
    "places",
    [
        (LISBON,),
        (Bounds(-9.25, 38.68, -9.08, 38.80), Bounds(-9.2, 38.7, -9.0, 38.9)),
        (Bounds(10, 57.5, 15, 62.5),),
        (Bounds(175, -2, 179.99, 3), Bounds(-179.99, -3, -176, 1)),
        (Bounds(0, 84, 4, 85), Bounds(2, -85, 6, -84), Bounds(100, 20, 103, 23)),
    ],
)
def test_mb_check_counts_the_tiles_the_job_would_ask_for(
    places: tuple[Bounds, ...],
) -> None:
    wanted = areas.areas_of(places)
    ranges = areas.tile_ranges(wanted)
    assert map_places.tile_count(wanted) == sum(end - start for start, end in ranges)
    assert map_places.MAX_TILES == map_tiles.MAX_TILES


def test_a_digest_follows_the_bounds_and_a_version_the_build() -> None:
    other = Bounds(-8.70, 41.12, -8.55, 41.19)
    assert areas.places_digest([LISBON, other]) == areas.places_digest([other, LISBON])
    assert areas.places_digest([LISBON]) != areas.places_digest([other])
    wanted = areas.areas_of((LISBON,))
    assert areas.set_version(DAY, wanted) != areas.set_version("20261213", wanted)
    assert len(areas.set_version(DAY, wanted)) == 64


def test_reads_exactly_the_wanted_tiles_of_the_newest_build() -> None:
    wanted = tiles_of()
    beside = zxy_to_tileid(15, 1, 1)
    host = Host(build_of({**wanted, beside: zipped(b"not asked for")}), "20261212")
    assert read(host) == wanted
    # Yesterday first, then back a day at a time; no other address is built.
    assert host.paths[:3] == [
        "/20261214.pmtiles",
        "/20261213.pmtiles",
        "/20261212.pmtiles",
    ]
    assert set(host.paths[3:]) == {"/20261212.pmtiles"}


def test_no_build_in_two_weeks_is_refused() -> None:
    host = Host(b"", "20261130")
    assert refused(lambda: opened(host)).code == "map_tiles.fetch_refused"
    assert len(host.paths) == 14


def test_neighbouring_tiles_are_one_request_up_to_a_gap_and_a_size() -> None:
    gap, most = archive.GAP_BYTES, archive.REQUEST_BYTES
    pieces = [
        archive.Piece(1, 1, 0, 10),
        archive.Piece(5, 1, 10 + gap, 10),
        archive.Piece(7, 3, 0, 10),
        archive.Piece(9, 1, 21 + 2 * gap, 10),
    ]
    first, second = archive.spans_of(reversed(pieces))
    assert (first.start, first.end, len(first.pieces)) == (0, 20 + gap, 3)
    assert (second.start, second.end) == (21 + 2 * gap, 31 + 2 * gap)
    full = [archive.Piece(n, 1, n * 2**20, 2**20) for n in range(20)]
    spans = archive.spans_of(full)
    assert [span.end - span.start for span in spans] == [most, most, 4 * 2**20]


@pytest.mark.parametrize(
    "change",
    [
        lambda answer: replace(answer, status=200),
        lambda answer: replace(
            answer, status=302, headers={"location": "https://example.com/x"}
        ),
        lambda answer: replace(answer, status=404),
        lambda answer: replace(answer, body=answer.body[:-1]),
        lambda answer: replace(answer, body=answer.body + b"x"),
        lambda answer: replace(
            answer, headers={**answer.headers, "content-range": "bytes 0-9/10"}
        ),
        lambda answer: replace(answer, headers={"etag": '"one"'}),
        lambda answer: replace(answer, headers={**answer.headers, "etag": '"two"'}),
        lambda answer: replace(
            answer, headers={**answer.headers, "content-encoding": "br"}
        ),
        lambda answer: replace(answer, status=503),
    ],
    ids=[
        "whole-file",
        "redirect",
        "gone",
        "short",
        "long",
        "other-range",
        "no-range",
        "other-build",
        "encoded",
        "busy",
    ],
)
def test_an_answer_that_is_not_the_asked_range_is_refused(
    change: Callable[[Answer], Answer],
) -> None:
    host = Host(build_of(tiles_of()), DAY)
    build = opened(host)
    host.change = change
    refusal = refused(lambda: build.pieces([(0, 1)]))
    assert refusal.code == "map_tiles.fetch_refused"
    # Host itself fails a request to any other address.
    assert set(host.paths) == {f"/{DAY}.pmtiles"}


def test_a_dropped_connection_is_tried_again_and_then_refused() -> None:
    host = Host(build_of(tiles_of()), DAY)
    build = opened(host)
    failures = 2

    def drop(answer: Answer) -> Answer:
        nonlocal failures
        failures -= 1
        if failures >= 0:
            raise httpx.ConnectError("private address 192.0.2.1")
        return answer

    host.change = drop
    assert build.pieces([(0, 1)])
    failures = 100
    refusal = refused(lambda: build.pieces([(0, 1)]))
    assert refusal.code == "map_tiles.fetch_refused"
    assert "192.0.2.1" not in str(refusal)


def test_a_fetch_past_its_deadline_stops() -> None:
    client = archive.open_client(httpx.MockTransport(Host(build_of(tiles_of()), DAY)))
    refusal = refused(lambda: archive.newest_build(client, TODAY, time.monotonic() - 1))
    assert "deadline" in str(refusal)


def test_the_client_follows_no_redirect_and_no_environment() -> None:
    client = archive.open_client()
    assert not client.follow_redirects
    assert not client.trust_env
    assert archive.ORIGIN == "https://build.protomaps.com"


@pytest.mark.parametrize(
    "header",
    [
        {"tile_type": TileType.PNG},
        {"tile_compression": Compression.BROTLI},
        {"internal_compression": Compression.ZSTD},
        {"max_zoom": 14},
        {"root_length": 16_384},
        {"tile_data_length": 2**40},
        {"leaf_directory_length": 2**40},
    ],
)
def test_a_header_of_another_kind_is_refused(header: dict[str, object]) -> None:
    host = Host(build_of(tiles_of(), **header), DAY)
    assert refused(lambda: opened(host)).code == "map_tiles.archive_invalid"


@pytest.mark.parametrize("head", [b"<html>" * 3000, b"PMTiles\x02" + b"\0" * 16_400])
def test_what_is_not_a_version_3_archive_is_refused(head: bytes) -> None:
    host = Host(head, DAY)
    assert refused(lambda: opened(host)).code == "map_tiles.archive_invalid"


def _directory(*numbers: int) -> bytes:
    return gzip.compress(b"".join(number(n) for n in numbers))


@pytest.mark.parametrize(
    "data",
    [
        b"not gzip",
        _directory(0),
        _directory(2**40, 1, 1, 1),
        _directory(1, 5, 1, 0, 1),
        _directory(1, 5, 1, 9, 0),
        _directory(2, 5, 0, 1, 1, 9, 9, 1, 0),
        _directory(2, 5, 1, 2, 1, 9, 9, 1, 0),
        gzip.compress(b"\x01" + b"\xff" * 40),
        gzip.compress(b"\x00" * (archive.DIRECTORY_PLAIN_BYTES + 1)),
        _directory(1, 5, 1, 9, 1)[:-4],
        _directory(1, 5, 1, 9, 1) + b"more",
    ],
    ids=[
        "not-gzip",
        "empty",
        "counts-more",
        "no-bytes",
        "nowhere",
        "same-id",
        "overlap",
        "endless-number",
        "bomb",
        "cut",
        "trailing",
    ],
)
def test_a_corrupt_directory_is_refused(data: bytes) -> None:
    assert (
        refused(lambda: archive.read_directory(data)).code
        == "map_tiles.archive_invalid"
    )


def test_a_directory_cannot_place_a_tile_outside_the_build() -> None:
    def outside(entries: list[Entry]) -> None:
        entries[-1].offset = 2**50

    host = Host(build_of(tiles_of(), directory=outside), DAY)
    assert refused(lambda: read(host)).code == "map_tiles.archive_invalid"


def test_limits_are_checked_before_a_tile_is_downloaded() -> None:
    host = Host(build_of(tiles_of()), DAY)
    ranges = areas.tile_ranges(areas.areas_of((LISBON,)))
    client = archive.open_client
    sent = io.BytesIO()
    request = {"today": TODAY.isoformat(), "seconds": 60, "ranges": ranges}
    # One line to go on: to the totals, and not to the tiles after them.
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(archive, "open_client", lambda: client(httpx.MockTransport(host)))
        child.read_build(io.BytesIO(json.dumps(request).encode() + b"\n\n"), sent)
    # What was read ends where the tiles begin.
    data_at = opened(host)._header["tile_data_offset"]
    assert all(start + length <= data_at for start, length in host.asked[1:])
    size = sum(len(data) for data in tiles_of().values())
    messages = messages_of(sent.getvalue())
    assert [kind for kind, _ in messages] == [child.BUILD, child.TOTALS]
    totals = fetch.Totals(**json.loads(messages[1][1]))
    assert (totals.tiles, totals.bytes) == (len(tiles_of()), size)
    assert totals.largest == max(map(len, tiles_of().values()))

    refusal = refused(lambda: map_tiles._refuse_large(totals, size - 1))
    assert (refusal.code, refusal.refused.value) == ("map_tiles.too_large", size)
    assert "MAP_TILES_MAX_BYTES" in refusal.refused.suggestion
    map_tiles._refuse_large(totals, size)
    large = replace(totals, largest=archive.TILE_BYTES + 1)
    assert refused(lambda: map_tiles._refuse_large(large, 2**40)).refused.field == (
        "tile"
    )
    scattered = replace(totals, download=2 * size + 1)
    assert refused(lambda: map_tiles._refuse_large(scattered, size)).refused.field == (
        "download"
    )


def messages_of(sent: bytes) -> list[tuple[bytes, bytes]]:
    found = []
    while sent:
        kind, size = child.HEAD.unpack_from(sent)
        body = sent[child.HEAD.size :][:size]
        sent = sent[child.HEAD.size + size :]
        found.append((kind, body))
    return found


def test_a_directory_full_of_pointers_is_read_in_one_pass() -> None:
    count = archive.DIRECTORY_ENTRIES
    ids = b"\x00" + b"\x01" * (count - 1)
    full = number(count) + ids + b"\x00" * count + b"\x01" * count + b"\x01" * count
    build = opened(Host(build_of(tiles_of()), DAY))
    build._root = gzip.compress(full)
    start = time.monotonic()
    # Every pointer leads to a byte that is no directory; the first is refused.
    refusal = refused(lambda: build.pieces([(count - 1, count)]))
    assert refusal.code == "map_tiles.archive_invalid"
    # Copying the rest of the list for each pointer takes minutes.
    assert time.monotonic() - start < 20
    over = number(count + 1) + b"\x01" * 4 * (count + 1)
    refusal = refused(lambda: archive.read_directory(gzip.compress(over)))
    assert refusal.refused.value == count + 1


@pytest.mark.parametrize(
    "value", ["0", "-5", "1e9", "1GiB", "9" * 30, "\u0661\u0660\u0660"]
)
def test_a_setting_out_of_range_is_refused(value: str) -> None:
    assert map_tiles.max_bytes({}) == map_tiles.max_bytes({"MAP_TILES_MAX_BYTES": ""})
    assert map_tiles.max_bytes({"MAP_TILES_MAX_BYTES": "2147483648"}) == 2 * 1024**3
    refusal = refused(lambda: map_tiles.max_bytes({"MAP_TILES_MAX_BYTES": value}))
    assert refusal.code == "map_tiles.setting_invalid"


def test_the_limit_stops_at_what_a_fetch_can_read_in_its_deadline() -> None:
    four = 4 * 1024**3
    assert map_tiles.max_bytes({"MAP_TILES_MAX_BYTES": str(four)}) == four
    refusal = refused(
        lambda: map_tiles.max_bytes({"MAP_TILES_MAX_BYTES": str(four + 1)})
    )
    assert refusal.code == "map_tiles.setting_invalid"


def test_a_tile_that_opens_without_end_or_breaks_off_is_refused() -> None:
    for data in (zipped(b"\0" * (child.TILE_PLAIN_BYTES + 1)), OCEAN[:-3]):
        refusal = refused(
            lambda data=data: archive.gunzip(data, child.TILE_PLAIN_BYTES, "tile")
        )
        assert refusal.code == "map_tiles.archive_invalid"


def names_of(*tiles: bytes) -> list[dict[str, object]]:
    names = Names()
    for tile in tiles:
        names.read(tile, 12, 1944, 1569)
    return names.listed()


def test_names_are_the_places_below_a_town_in_letters_the_map_draws() -> None:
    hood = {"kind": "neighbourhood"}
    listed = names_of(
        places_tile(
            {**hood, "kind_detail": "suburb", "name": "Alfama", "population": 5},
            {"kind": "macrohood", "name": "Baixa", "population": 9},
            {**hood, "name": "Old Town", "name:en": "Bairro  Alto"},
            {**hood, "name": "الوسط", "name:en": "Centre"},
            {**hood, "name": "الوسط"},
            {**hood, "name": "Ελευσίνα"},
            {**hood, "name": "浅草"},
            {**hood, "name": "Арбат"},
            {**hood, "name": "명동"},
            {**hood, "name": "a\u202eb"},
            {**hood, "name": "a\x07b"},
            {**hood, "name": "x" * 81},
            {"kind": "locality", "kind_detail": "city", "name": "Lisbon"},
            {"kind": "locality", "kind_detail": "town", "name": "Oeiras"},
            {"kind": "locality", "kind_detail": "farm", "name": "Quinta"},
            {"kind": "locality", "kind_detail": "village", "name": "Caneças"},
            {"kind": "country", "name": "Portugal"},
        ),
        places_tile({**hood, "name": "Not a place"}, layer=b"pois"),
    )
    assert [(row["name"], row["rank"]) for row in listed] == [
        ("Baixa", 1),
        ("Alfama", 1),
        ("Bairro Alto", 2),
        ("Caneças", 2),
        ("Centre", 2),
        ("Ελευσίνα", 2),
        ("Арбат", 2),
        ("浅草", 2),
        ("명동", 2),
    ]
    assert set(listed[0]) == {"name", "lon", "lat", "rank"}
    west = 1944 / 4096 * 360 - 180
    assert west < float(str(listed[0]["lon"])) < west + 360 / 4096


def test_one_place_in_two_tiles_is_named_once_and_a_namesake_far_away_twice() -> None:
    tile = places_tile({"kind": "neighbourhood", "name": "Centro"})
    names = Names()
    names.read(tile, 12, 1944, 1569)
    names.read(tile, 12, 1944, 1569)
    names.read(tile, 12, 1990, 1569)
    assert len(names.listed()) == 2


@pytest.mark.parametrize(
    ("tile_x", "across"), [(0, -5), (0, -4096), (4095, 4096), (4095, 8191)]
)
def test_a_label_in_a_tiles_buffer_is_left_to_its_neighbour(
    tile_x: int, across: int
) -> None:
    """Past the antimeridian a label would sit at longitude 180.00009."""
    names = Names()
    outside = places_tile({"kind": "neighbourhood", "name": "Edge"}, across=across)
    names.read(outside, 12, tile_x, 1569)
    assert names.listed() == []
    inside = places_tile({"kind": "neighbourhood", "name": "Edge"}, across=0)
    names.read(inside, 12, tile_x, 1569)
    [edge] = names.listed()
    assert -180 <= float(str(edge["lon"])) <= 180


def test_names_stop_at_their_caps_with_the_largest_kept() -> None:
    def many(text: str) -> bytes:
        return places_tile(
            *(
                {"kind": "neighbourhood", "name": f"{text}{n}", "population": n}
                for n in range(4000)
            ),
            at=0,
        )

    listed = names_of(many("A"))
    assert len(listed) == 3000
    assert listed[0]["name"] == "A3999"
    long = names_of(many("浅" * 70))
    assert 0 < len(long) < 3000


def test_a_name_is_refused_by_its_size_and_a_shared_value_read_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Every feature can point at one value as long as the tile."""

    def shared(name: str) -> bytes:
        tags = field(2, b"\x00\x00\x01\x01") + field(3, 1)
        feature = field(2, tags + field(4, b"\x09\x80\x20\x80\x20"))
        return field(
            3,
            field(1, b"places")
            + feature * name_reader.TILE_FEATURES
            + field(3, b"kind")
            + field(3, b"name")
            + field(4, field(1, b"neighbourhood"))
            + field(4, field(1, name.encode())),
        )

    read: list[int] = []
    value = name_reader._value
    monkeypatch.setattr(
        name_reader, "_value", lambda data: (read.append(len(data)), value(data))[1]
    )
    assert names_of(shared("a" * 8 * 1024**2)) == []
    assert len(read) == 2
    assert [row["name"] for row in names_of(shared("Alfama"))] == ["Alfama"]
    assert len(read) == 4


def test_a_tile_of_too_many_features_or_two_places_layers_names_nothing() -> None:
    hood = {"kind": "neighbourhood", "name": "Alfama"}
    feature = field(2, field(3, 1))
    crowded = field(3, field(1, b"places") + feature * (name_reader.TILE_FEATURES + 1))
    good = places_tile(hood)
    assert names_of(crowded) == []
    with pytest.raises(ValueError, match="count"):
        list(name_reader._in_layer(next(name_reader._messages(crowded, 3)), 12, 0, 0))
    assert names_of(good + good) == []


def test_names_held_stay_bounded_and_the_largest_survive(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def tile(start: int) -> bytes:
        return places_tile(
            *(
                {"kind": "neighbourhood", "name": f"N{n}", "population": n}
                for n in range(start, start + 40)
            )
        )

    # The largest come first and last, so neither end may be lost.
    order = [960, *range(0, 960, 40)]
    tiles = [tile(start) for start in order]
    monkeypatch.setattr(name_reader, "NAMES", 50)
    whole = names_of(*tiles)
    monkeypatch.setattr(name_reader, "NAMES_HELD", 60)
    names = Names()
    for each in tiles:
        names.read(each, 12, 1944, 1569)
        assert sum(map(len, names._found.values())) == names._held <= 60
    assert names.listed() == whole
    assert [row["name"] for row in whole] == [f"N{n}" for n in range(999, 949, -1)]


@pytest.mark.parametrize(
    "tile",
    [
        b"\xff" * 30,
        places_tile({"kind": "neighbourhood", "name": "Cut"})[:-9],
        field(3, field(1, b"places") + field(2, field(2, b"\x00"))),
        field(
            3,
            field(1, b"places")
            + field(2, field(2, b"\x05\x05") + field(3, 1) + field(4, b"\x09\x02\x02")),
        ),
        field(3, field(1, b"places") + field(3, b"\xff\xfe") + field(5, 4096)),
        field(3, field(1, b"places") + field(5, 0)),
        number(3 << 3 | 2) + number(2**60) + b"x",
        number(3 << 3 | 3) + b"group",
    ],
)
def test_a_malformed_tile_names_nothing(tile: bytes) -> None:
    good = places_tile({"kind": "neighbourhood", "name": "Alfama"})
    assert [row["name"] for row in names_of(tile, good)] == ["Alfama"]


def test_tile_ids_agree_with_the_package() -> None:
    for tile_id, data in tiles_of().items():
        z, x, y = tileid_to_zxy(tile_id)
        assert zxy_to_tileid(z, x, y) == tile_id and data


def test_the_idle_worker_asks_at_most_once_a_minute(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked: list[tuple[Bounds, ...]] = []
    monkeypatch.setattr(
        map_tiles, "enqueue_due", lambda connection, places: asked.append(places)
    )
    monkeypatch.setattr(map_tiles, "project_places", lambda root: (LISBON,))
    now = 100.0
    check = map_tiles.due_check(tmp_path, lambda: now)
    connection = Mock(spec=psycopg.Connection)
    check(connection)
    check(connection)
    now += 61
    check(connection)
    assert asked == [(LISBON,), (LISBON,)]

    def invalid(root: Path) -> tuple[Bounds, ...]:
        raise ValueError("places")

    monkeypatch.setattr(map_tiles, "project_places", invalid)
    map_tiles.due_check(tmp_path)(connection)
    assert len(asked) == 2
