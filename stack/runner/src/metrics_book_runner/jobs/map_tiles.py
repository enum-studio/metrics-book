"""Fetches the street map tiles of the places the project's pages name.

It cuts them from the newest Protomaps daily build of OpenStreetMap and keeps
them in Postgres, where the api serves them (docs/decisions/map_tiles.md). One
transaction replaces the set, so a reader sees the old one or the new one and a
failure keeps the old one."""

import os
import time
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path

import psycopg
from pmtiles.tile import tileid_to_zxy
from psycopg.types.json import Jsonb

from metrics_book.output import codes
from metrics_book.project import ProjectError
from metrics_book.project.map_places import Bounds, project_places
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.map_tiles import archive, areas
from metrics_book_runner.map_tiles.names import Names
from metrics_book_runner.refusals import StepRefusal

MAX_BYTES_SETTING = "MAP_TILES_MAX_BYTES"
DEFAULT_MAX_BYTES = 1024**3
# The most a fetch can read within its deadline.
MAX_BYTES_RANGE = (64 * 1024**2, 4 * 1024**3)
# Ids and offsets are held in memory until the download is planned.
MAX_TILES = 1_000_000
# The largest real tile opens to well under 4 MiB; a browser opens each one.
TILE_PLAIN_BYTES = 16 * 1024**2
NAMES_ZOOM = 12
# Under the 600 seconds a scheduled chain waits for the build lock by default.
DEADLINE_SECONDS = 480.0
CHECK_SECONDS = 60.0

# A request waits only after a real failure of the same places under the same
# byte limit, as that step recorded them. A stopped, skipped or passed run never
# blocks: a stop leaves the step's default error, map_tiles.failed, or no step.
DUE = """insert into job_request(job,args,trigger,requested_by)
    select 'map_tiles',jsonb_build_object('places_digest',%(digest)s::text),
      'schedule','map_tiles'
    where case when %(digest)s::text is null
        then exists (select from map_tile_set)
        else not exists (select from map_tile_set
          where places_digest=%(digest)s and fetched_at>now()-interval '90 days') end
      and not exists (select from job_request where job='map_tiles'
        and completed_at is null)
      and not exists (select from job_request request
        join run on run.id=request.run_id
        join run_step step on step.run_id=run.id and step.name='map_tiles'
        where request.job='map_tiles'
          and request.requested_at>now()-interval '6 hours'
          and request.args->>'places_digest' is not distinct from %(digest)s::text
          and run.status='failed' and run.error is distinct from %(stopped)s
          and step.status='failed'
          and coalesce(step.detail->>'error','map_tiles.failed')
            <> 'map_tiles.failed'
          and step.detail->>'max_bytes' is not distinct from %(limit)s::text)"""


def limit_text(environ: Mapping[str, str]) -> str:
    """The byte limit as a step records it: a refused setting as it was typed."""
    try:
        return str(max_bytes(environ))
    except StepRefusal:
        return environ.get(MAX_BYTES_SETTING, "").strip()[:40]


def enqueue_due(connection: records.Connection, places: tuple[Bounds, ...]) -> None:
    """Asks for a run when the stored set is not these places', or is old."""
    digest = areas.places_digest(places) if places else None
    try:
        connection.execute(
            DUE,
            {
                "digest": digest,
                "limit": limit_text(os.environ),
                "stopped": records.STOPPED_MID_RUN,
            },
        )
    except psycopg.errors.UndefinedTable:
        return  # The api has not migrated this database yet.


def due_check(
    root: Path, clock: Callable[[], float] = time.monotonic
) -> Callable[[records.Connection], None]:
    """What the idle worker calls: enqueue_due, at most once a minute. The
    project is read once, as the worker's is: a deploy starts a new worker."""
    try:
        places = project_places(root)
    except (ProjectError, ValueError):
        # mb check refuses these pages; their maps ask for nothing.
        return lambda connection: None
    checked = float("-inf")

    def check(connection: records.Connection) -> None:
        nonlocal checked
        if clock() - checked >= CHECK_SECONDS:
            checked = clock()
            enqueue_due(connection, places)

    return check


def max_bytes(environ: Mapping[str, str]) -> int:
    value = environ.get(MAX_BYTES_SETTING, "").strip()
    if not value:
        return DEFAULT_MAX_BYTES
    low, high = MAX_BYTES_RANGE
    if not value.isascii() or not value.isdigit() or not low <= int(value) <= high:
        raise StepRefusal(
            codes.MAP_TILES_SETTING_INVALID,
            field=MAX_BYTES_SETTING,
            value=value[:40],
            rule=f"Whole bytes from {low} to {high}",
            suggestion=f"Set {MAX_BYTES_SETTING}={DEFAULT_MAX_BYTES}, or remove it",
        )
    return int(value)


def _too_large(field: str, value: int, rule: str, suggestion: str) -> StepRefusal:
    return StepRefusal(
        codes.MAP_TILES_TOO_LARGE,
        field=field,
        value=value,
        rule=rule,
        suggestion=suggestion,
    )


def _refuse_large(pieces: list[archive.Piece], limit: int) -> list[archive.Span]:
    """The requests to make, refused before the first one."""
    largest = max(piece.length for piece in pieces)
    if largest > archive.TILE_BYTES:
        raise _too_large(
            "tile",
            largest,
            f"A tile takes at most {archive.TILE_BYTES} bytes",
            "The set in use stays. Run mbr run map_tiles after the next daily build",
        )
    spans = archive.spans_of(pieces)
    # Gaps between wanted tiles are read too, so they are bounded with them.
    for field, size, most in (
        ("bytes", sum(piece.tiles * piece.length for piece in pieces), limit),
        ("download", sum(span.end - span.start for span in spans), 2 * limit),
    ):
        if size > most:
            raise _too_large(
                field,
                size,
                f"The map tiles take at most {most} bytes ({MAX_BYTES_SETTING})",
                "Draw smaller bounds around the places, name fewer of them, or "
                f"raise {MAX_BYTES_SETTING} on the jobs container",
            )
    return spans


class _Fetch:
    """One run's work and what its step records, however it ends."""

    def __init__(self, context: JobContext) -> None:
        self.context = context
        self.connection = context.connection
        self.tiles: int | None = None
        self.bytes: int | None = None
        self.detail: dict[str, object] = {"error": "map_tiles.failed"}

    def run(self) -> None:
        try:
            places = project_places(self.context.project.root)
        except (ProjectError, ValueError) as error:
            raise StepRefusal(
                codes.MAP_TILES_PLACES_INVALID,
                field="places",
                value=None,
                rule=str(error),
                suggestion="Run mb check and fix the map it names",
            ) from error
        if not places:
            removed = self.connection.execute("delete from map_tile_set").rowcount
            self.detail = {"places": 0, "removed": removed}
            self.tiles = self.bytes = 0
            return
        self.detail["max_bytes"] = limit_text(os.environ)
        limit = max_bytes(os.environ)
        wanted = areas.areas_of(places)
        ranges = areas.tile_ranges(wanted)
        asked = sum(end - start for start, end in ranges)
        if asked > MAX_TILES:
            raise _too_large(
                "places",
                asked,
                f"The places' areas hold at most {MAX_TILES} tiles together",
                "Draw smaller bounds around the places, or name fewer of them",
            )
        digest = areas.places_digest(places)
        deadline = time.monotonic() + DEADLINE_SECONDS
        with archive.open_client() as client:
            build = archive.newest_build(client, datetime.now(UTC).date(), deadline)
            version = areas.set_version(build.build, wanted)
            self.detail = {
                "max_bytes": self.detail["max_bytes"],
                "places": len(places),
                "build": build.build,
                "version": version,
            }
            kept = self.connection.execute(
                "update map_tile_set set places_digest=%s,fetched_at=now(),run_id=%s "
                "where version=%s returning tiles,bytes",
                (digest, self.context.run_id, version),
            ).fetchone()
            if kept is not None:
                self.tiles, self.bytes = kept
                self.detail["unchanged"] = True
                return
            pieces = build.pieces(ranges)
            if not pieces:
                raise StepRefusal(
                    codes.MAP_TILES_ARCHIVE_INVALID,
                    field="build.protomaps.com",
                    value=build.build,
                    rule="A build holds the world's tiles",
                    suggestion="The set in use stays. Run mbr run map_tiles after "
                    "the next daily build",
                )
            self.tiles = sum(piece.tiles for piece in pieces)
            self.bytes = sum(piece.tiles * piece.length for piece in pieces)
            spans = _refuse_large(pieces, limit)
            self.store(build, version, digest, wanted, spans)

    def store(
        self,
        build: archive.Archive,
        version: str,
        digest: str,
        wanted: tuple[areas.Area, ...],
        spans: list[archive.Span],
    ) -> None:
        names = Names()
        with self.connection.transaction(), self.connection.cursor() as cursor:
            # The old set goes first, since the table holds one; readers see it
            # until this transaction commits.
            cursor.execute("delete from map_tile_set")
            cursor.execute(
                "insert into map_tile_set(version,places_digest,build,areas,names,"
                "tiles,bytes,run_id) values(%s,%s,%s,%s,'[]',%s,%s,%s)",
                (
                    version,
                    digest,
                    build.build,
                    Jsonb([area.document() for area in wanted]),
                    self.tiles,
                    self.bytes,
                    self.context.run_id,
                ),
            )
            with cursor.copy(
                "copy map_tile(version,z,x,y,data) from stdin with (format binary)"
            ) as copy:
                copy.set_types(["text", "int2", "int4", "int4", "bytea"])
                for piece, data in build.tiles(spans):
                    # Every tile is opened once here, so no browser meets one
                    # that is broken or opens without end.
                    plain = archive.gunzip(data, TILE_PLAIN_BYTES, "tile")
                    for tile_id in range(piece.first, piece.first + piece.tiles):
                        z, x, y = tileid_to_zxy(tile_id)
                        if z == NAMES_ZOOM:
                            names.read(plain, z, x, y)
                        copy.write_row((version, z, x, y, data))
            listed = names.listed()
            cursor.execute(
                "update map_tile_set set names=%s where version=%s",
                (Jsonb(listed), version),
            )
        self.detail["names"] = len(listed)


def run(context: JobContext) -> None:
    context._confirm_locks("map_tiles")
    started_at, start = datetime.now(UTC), time.monotonic()
    fetch, status = _Fetch(context), "failed"
    try:
        fetch.run()
        status = "passed"
    except StepRefusal as refusal:
        fetch.detail = {**fetch.detail, "error": refusal.code}
        raise
    finally:
        context.record_step(
            "map_tiles",
            "ops",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status=status,
            rows=fetch.tiles,
            bytes=fetch.bytes,
            detail=fetch.detail,
        )
