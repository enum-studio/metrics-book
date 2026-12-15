"""The map tiles job against Postgres: one set, replaced whole or not at all."""

import os
import signal
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path

import psycopg
import pytest
from map_tiles_support import LISBON, OCEAN, Served, build_of, tiles_of, zipped
from pmtiles.tile import zxy_to_tileid
from runner_support import steps
from testkit.postgres import Database

from metrics_book.project.map_places import Bounds
from metrics_book_runner import records
from metrics_book_runner.cli import Stopped
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import map_tiles
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.map_tiles import areas, child, fetch
from metrics_book_runner.refusals import StepRefusal

PORTO = Bounds(-8.63, 41.14, -8.61, 41.16)
SHA = "8" * 40


def day(back: int) -> str:
    return f"{datetime.now(UTC).date() - timedelta(days=back):%Y%m%d}"


@pytest.fixture
def host(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Served:
    """Yesterday's build, answered locally; the project names Lisbon."""
    folder = tmp_path / "host"
    folder.mkdir()
    host = Served(folder, build_of({**tiles_of(LISBON), **tiles_of(PORTO)}), day(1))
    monkeypatch.setattr(fetch, "COMMAND", host.command)
    places(monkeypatch, LISBON)
    return host


def places(monkeypatch: pytest.MonkeyPatch, *named: Bounds) -> None:
    monkeypatch.setattr(map_tiles, "project_places", lambda root: tuple(sorted(named)))


def read(database: Database, query: str) -> list[tuple[object, ...]]:
    with psycopg.connect(database.url("api_rw")) as reader:
        return reader.execute(query).fetchall()


def asked_of(jobs: records.Connection) -> int:
    row = jobs.execute(
        "select count(*) from job_request where job='map_tiles'"
    ).fetchone()
    assert row is not None
    return int(row[0])


def settle(
    jobs: records.Connection,
    status: records.Finished,
    code: str | None,
    *,
    step_error: str | None = None,
    limit: str | None = None,
    step: bool = True,
) -> None:
    """Takes the pending request and ends its run as the job would, with the
    step the job records: its error code, and the byte limit it ran under."""
    request = records.take_request(jobs, SHA)
    assert request is not None and request.job == "map_tiles"
    if step:
        detail: dict[str, object] = {
            "max_bytes": limit or map_tiles.limit_text(os.environ),
            "error": step_error or code or "map_tiles.failed",
        }
        records.insert_step(
            jobs,
            run_id=request.run_id,
            name="map_tiles",
            kind="ops",
            started_at=datetime.now(UTC),
            wall_ms=1,
            status=status,
            detail=detail if status == "failed" else {},
        )
    records.finish_run(jobs, request.run_id, status, code)


def run_next(context: JobContext) -> None:
    """Runs the job after settle, which let go of the session's locks as the
    end of a run does; the worker takes both again for its next one."""
    assert take_build_lock(context.connection, 0)
    context.connection.execute(
        "select pg_advisory_lock(hashtext(%s), hashtext(%s))",
        (records.RUN_LOCK, context.run_id),
    )
    map_tiles.run(context)


def test_stores_the_set_the_api_reads_and_records_its_size(
    context: JobContext, database: Database, host: Served
) -> None:
    map_tiles.run(context)

    wanted = tiles_of(LISBON)
    size = sum(len(data) for data in wanted.values())
    [(version, digest, build, stored_areas, names, tiles, stored)] = read(
        database,
        "select version,places_digest,build,areas,names,tiles,bytes from map_tile_set",
    )
    assert version == areas.set_version(day(1), areas.areas_of((LISBON,)))
    assert digest == areas.places_digest([LISBON])
    assert (build, tiles, stored) == (day(1), len(wanted), size)
    assert isinstance(stored_areas, list) and stored_areas[0] == {
        "minzoom": 0,
        "maxzoom": 5,
        "bounds": [-180, -85.0511, 180, 85.0511],
    }
    assert isinstance(names, list) and [row["name"] for row in names] == ["Alfama"]
    rows = read(database, "select z,x,y,data from map_tile")
    assert {
        zxy_to_tileid(int(str(z)), int(str(x)), int(str(y))): data
        for z, x, y, data in rows
    } == wanted
    assert read(
        database,
        "select attstorage::text from pg_attribute "
        "where attrelid='map_tile'::regclass and attname='data'",
    ) == [("e",)]
    [step] = steps(context)
    assert (step["name"], step["status"]) == ("map_tiles", "passed")
    assert (step["rows"], step["bytes"]) == (len(wanted), size)


def test_the_same_build_and_places_download_nothing_again(
    context: JobContext, database: Database, host: Served
) -> None:
    map_tiles.run(context)
    before = read(database, "select version,fetched_at from map_tile_set")
    asked = host.asked()
    map_tiles.run(context)
    after = read(database, "select version,fetched_at from map_tile_set")
    assert host.asked() == asked + 1
    assert after[0][0] == before[0][0]
    assert str(after[0][1]) > str(before[0][1])


def test_readers_see_the_old_set_until_the_new_one_is_whole(
    context: JobContext,
    database: Database,
    host: Served,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    map_tiles.run(context)
    query = (
        "select s.version,count(*) from map_tile_set s "
        "join map_tile t using(version) group by 1"
    )
    old = read(database, query)
    seen = []

    tiles_said, names_said = fetch.Reader.tiles, fetch.Reader.names

    def tiles(
        reader: fetch.Reader, totals: fetch.Totals
    ) -> Iterator[tuple[range, bytes]]:
        for each in tiles_said(reader, totals):
            seen.append(read(database, query))
            yield each

    def names(reader: fetch.Reader) -> list[dict[str, object]]:
        seen.append(read(database, query))
        return names_said(reader)

    monkeypatch.setattr(fetch.Reader, "tiles", tiles)
    monkeypatch.setattr(fetch.Reader, "names", names)
    places(monkeypatch, PORTO)
    map_tiles.run(context)
    assert seen and all(each == old for each in seen)
    [(version, stored)] = read(database, query)
    assert version != old[0][0] and stored == len(tiles_of(PORTO))
    assert read(database, "select count(distinct version) from map_tile") == [(1,)]


@pytest.mark.parametrize(
    "failure", ["cut-off", "bomb", "too-large", "dies", "deadline"]
)
def test_a_failure_keeps_the_old_set_and_records_its_code(
    context: JobContext,
    database: Database,
    host: Served,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    map_tiles.run(context)
    query = "select version,tiles,(select count(*) from map_tile) from map_tile_set"
    old = read(database, query)
    places(monkeypatch, PORTO)
    code = "map_tiles.archive_invalid"
    if failure == "bomb":
        bomb = zipped(b"\0" * (child.TILE_PLAIN_BYTES + 1))
        wanted = tiles_of(PORTO)
        host.hold(build_of({**wanted, max(wanted): bomb}))
    elif failure == "too-large":
        monkeypatch.setattr(map_tiles, "max_bytes", lambda environ: len(OCEAN) * 10)
        code = "map_tiles.too_large"
    elif failure == "deadline":
        monkeypatch.setattr(map_tiles, "DEADLINE_SECONDS", 0.0)
        code = "map_tiles.fetch_refused"
    else:
        host.change(failure)
        if failure == "cut-off":
            code = "map_tiles.fetch_refused"
    with pytest.raises(StepRefusal):
        map_tiles.run(context)
    assert read(database, query) == old
    step = steps(context)[-1]
    assert step["status"] == "failed"
    assert isinstance(step["detail"], dict) and step["detail"]["error"] == code


def test_a_project_without_places_fetches_nothing_and_drops_the_set(
    context: JobContext,
    database: Database,
    host: Served,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    map_tiles.run(context)
    asked = host.asked()
    places(monkeypatch)
    map_tiles.run(context)
    map_tiles.run(context)
    assert host.asked() == asked
    assert read(
        database, "select (select count(*) from map_tile_set), count(*) from map_tile"
    ) == [(0, 0)]


def test_asks_once_for_new_places_an_old_set_and_dropped_places(
    context: JobContext, database: Database, host: Served
) -> None:
    jobs = context.connection

    def asked() -> int:
        row = jobs.execute(
            "select count(*) from job_request where job='map_tiles'"
        ).fetchone()
        assert row is not None
        return int(row[0])

    def finish() -> None:
        settle(jobs, "failed", "map_tiles.fetch_refused")

    def age(statement: str) -> None:
        with psycopg.connect(database.url("migrator")) as owner:
            owner.execute(statement)

    map_tiles.enqueue_due(jobs, ())
    assert asked() == 0
    # Nothing was ever published here, and the places still get their tiles.
    map_tiles.enqueue_due(jobs, (LISBON,))
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked() == 1
    map_tiles.enqueue_due(jobs, (PORTO,))
    assert asked() == 1, "one waits already"
    finish()
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked() == 1, "the same places failed within six hours"
    map_tiles.enqueue_due(jobs, (PORTO,))
    assert asked() == 2, "other places do not wait for them"
    finish()
    age("update job_request set requested_at=now()-interval '7 hours'")
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked() == 3
    finish()
    age("update job_request set requested_at=now()-interval '7 hours'")

    run_next(context)
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked() == 3, "the stored set is theirs"
    age("update map_tile_set set fetched_at=now()-interval '91 days'")
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked() == 4
    finish()
    map_tiles.enqueue_due(jobs, ())
    assert asked() == 5, "no map names a place any more"


def test_the_job_can_change_no_stored_tile(
    context: JobContext, database: Database, host: Served
) -> None:
    map_tiles.run(context)
    for statement in (
        "update map_tile set data='\\x1f8b00'",
        "delete from map_tile",
        "select data from map_tile",
        "update map_tile_set set version=repeat('a',64)",
    ):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            context.connection.execute(statement)


def test_places_that_come_back_are_fetched_again_within_six_hours(
    context: JobContext, host: Served, monkeypatch: pytest.MonkeyPatch
) -> None:
    jobs = context.connection
    map_tiles.enqueue_due(jobs, (LISBON,))
    settle(jobs, "passed", None)
    run_next(context)  # The first deploy: Lisbon's set is stored.
    places(monkeypatch, PORTO)
    map_tiles.enqueue_due(jobs, (PORTO,))
    assert asked_of(jobs) == 2
    settle(jobs, "passed", None)
    run_next(context)  # Another deploy moved to Porto and replaced it.
    places(monkeypatch, LISBON)
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked_of(jobs) == 3, "a passed run never blocks the way back"


def test_a_crash_waits_like_any_other_failure(
    context: JobContext, host: Served, monkeypatch: pytest.MonkeyPatch
) -> None:
    jobs = context.connection
    map_tiles.enqueue_due(jobs, (LISBON,))
    settle(jobs, "failed", "TypeError: a bug", step_error="map_tiles.failed")
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked_of(jobs) == 1
    map_tiles.enqueue_due(jobs, (PORTO,))
    settle(jobs, "failed", "SecretsError: no step was recorded", step=False)
    map_tiles.enqueue_due(jobs, (PORTO,))
    assert asked_of(jobs) == 2

    def crash(reader: fetch.Reader) -> fetch.Totals:
        raise TypeError("a bug")

    monkeypatch.setattr(fetch.Reader, "totals", crash)
    with pytest.raises(TypeError):
        run_next(context)
    detail = steps(context)[-1]["detail"]
    assert isinstance(detail, dict) and detail["error"] == "map_tiles.failed"


def test_a_stopped_or_skipped_run_never_blocks(context: JobContext) -> None:
    jobs = context.connection
    map_tiles.enqueue_due(jobs, (LISBON,))
    settle(jobs, "failed", records.STOPPED_MID_RUN, step=False)
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked_of(jobs) == 2, "the runner stopped before it recorded a step"
    stopped = str(Stopped(signal.SIGTERM))
    settle(jobs, "failed", stopped, step_error="map_tiles.failed")
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked_of(jobs) == 3, "a stop leaves the run's error, whatever the step's"
    settle(jobs, "skipped", None)
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked_of(jobs) == 4
    settle(jobs, "failed", "map_tiles.fetch_refused")
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked_of(jobs) == 4, "a real failure of the same places waits"


def test_a_raised_limit_asks_again_after_too_large(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    jobs = context.connection
    monkeypatch.delenv("MAP_TILES_MAX_BYTES", raising=False)
    map_tiles.enqueue_due(jobs, (LISBON,))
    settle(jobs, "failed", "map_tiles.too_large")
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked_of(jobs) == 1
    monkeypatch.setenv("MAP_TILES_MAX_BYTES", str(2 * 1024**3))
    map_tiles.enqueue_due(jobs, (LISBON,))
    assert asked_of(jobs) == 2
