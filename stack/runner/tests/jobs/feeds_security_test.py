"""An app's feeds end to end: real HTTPS, the real load child, each warehouse.

The app is data from outside. Whatever it does, a build is never kept waiting, the
last good table stays, and nothing it sent is repeated in the run."""

import json
import os
import threading
from collections.abc import Callable, Collection, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import dlt
import duckdb
import psycopg
import pytest
import yaml
from feed_support import (
    COLUMNS,
    TOKEN,
    TOKEN_NAME,
    Answer,
    FeedApp,
    declare,
    order,
    page,
    served,
)
from jobs_support import Runs, steps
from runner_support import wait_until
from testkit.postgres import Database

from metrics_book.app_backends.feed_models import feed_files, write_feed
from metrics_book.project import Project
from metrics_book.project.domains import groups_text, load_domains
from metrics_book_runner import feed_fetch, feed_load, records, sync_sender
from metrics_book_runner.catalog.freshness import _ingestions
from metrics_book_runner.catalog.graph import Graph, Node
from metrics_book_runner.catalog.sources import read_sources
from metrics_book_runner.cli import execute
from metrics_book_runner.context import JobContext
from metrics_book_runner.feed_read import apps_with_feeds
from metrics_book_runner.jobs import feeds, load
from metrics_book_runner.lock import take_build_lock, take_feeds_lock
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.report import Outcome
from metrics_book_runner.warehouses import Warehouse, WarehouseRefusal
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


class Orders:
    """What a well-made app does: every change gets the next number, and a page holds
    the rows whose number is past the one asked for."""

    def __init__(self, size: int = 2) -> None:
        self.size = size
        self.changes: list[dict[str, Any]] = []

    def save(self, *rows: dict[str, Any]) -> None:
        self.changes += rows

    def delete(self, key: str) -> None:
        self.changes.append({"id": key, "_deleted": True})

    def forget(self, key: str) -> None:
        """Deletes a row and tells nobody: only a whole table can show it."""
        self.changes = [row for row in self.changes if row["id"] != key]

    def __call__(self, path: str, after: str | None) -> Answer:
        start = int(after or 0)
        rows = self.changes[start : start + self.size]
        end = start + len(rows)
        return page(rows, str(end), end < len(self.changes))


@pytest.fixture
def app(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> Iterator[FeedApp]:
    with served(tmp_path_factory.mktemp("feed-app"), monkeypatch) as running:
        yield running


@pytest.fixture
def scratch(tmp_path: Path) -> Path:
    return tmp_path.resolve() / "scratch"


@pytest.fixture
def fed(
    job_project: Project, scratch: Path, monkeypatch: pytest.MonkeyPatch
) -> Project:
    declare(job_project.root)
    monkeypatch.setenv("LOAD_SCRATCH_URI", scratch.as_uri())
    monkeypatch.setenv("BUILD_DISK_FLOOR_BYTES", "0")
    monkeypatch.setenv(TOKEN_NAME, TOKEN)
    monkeypatch.setenv("PUBLIC_BASE_URL", "https://metrics.example.com")
    monkeypatch.delenv("APP_ORIGINS", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    return job_project


def run(project: Project) -> Outcome:
    return execute(project, "feeds", trigger="manual", arguments={})


@contextmanager
def raw(warehouse: Warehouse, tmp_path: Path) -> Iterator[Callable[[str], Any]]:
    pipeline = dlt.pipeline(
        pipeline_name="look",
        pipelines_dir=str(tmp_path / "look"),
        destination=warehouse.dlt_destination(),
        dataset_name="raw_purchasing",
    )
    with pipeline.sql_client() as client:
        yield client.execute_sql


def suppliers(warehouse: Warehouse, tmp_path: Path) -> list[tuple[str, str]]:
    with raw(warehouse, tmp_path) as query:
        return [
            tuple(row)
            for row in query(
                "select id, supplier from raw_purchasing.orders order by id"
            )
        ]


def everything_recorded(run_id: str) -> str:
    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        found = connection.execute(
            "select coalesce(string_agg(row_to_json(s)::text, ' '), '') || "
            "(select row_to_json(r)::text from run r where r.id = %(run)s) "
            "from run_step s where s.run_id = %(run)s",
            {"run": run_id},
        ).fetchone()
    assert found is not None
    return str(found[0])


def test_a_feed_is_loaded_typed_then_kept_up_to_date_by_its_changes(
    fed: Project, app: FeedApp, warehouse: Warehouse, tmp_path: Path
) -> None:
    orders = Orders()
    app.answer = orders
    orders.save(order("1"), order("2"), order("3", total=None))
    first = run(fed)
    assert first.status == "passed", first.error
    assert [path for path, _ in app.requests] == [
        "/feeds/orders",
        "/feeds/orders?after=2",
    ]
    assert all(h["Authorization"] == f"Bearer {TOKEN}" for _, h in app.requests)
    with raw(warehouse, tmp_path) as query:
        assert query(
            "select units, total, paid, due, supplier from raw_purchasing.orders "
            "where id = '1'"
        ) == [
            (
                3,
                Decimal("12.50"),
                False,
                datetime(2026, 12, 31, tzinfo=UTC).date(),
                "Acme",
            )
        ]
    loaded = {step.name: step for step in steps(first.run_id)}
    assert set(loaded) == {"purchasing", "purchasing.orders"}
    assert loaded["purchasing.orders"].rows == 3
    assert loaded["purchasing.orders"].detail["whole"] is True

    # Two saved at once, one that commits late under a later number, one changed and
    # one deleted: each has a number of its own, so none is passed over.
    app.requests.clear()
    orders.save(order("4"), order("5"), order("late"), order("1", "New"))
    orders.delete("2")
    assert run(fed).status == "passed"
    assert app.requests[0][0] == "/feeds/orders?after=3"
    kept = [("1", "New"), ("3", "Acme"), ("4", "Acme"), ("5", "Acme"), ("late", "Acme")]
    assert suppliers(warehouse, tmp_path) == kept

    # A quiet hour is a load all the same.
    quiet = run(fed)
    assert quiet.status == "passed"
    assert {step.name: step.rows for step in steps(quiet.run_id)}[
        "purchasing.orders"
    ] == 0
    assert suppliers(warehouse, tmp_path) == kept


def test_the_warehouse_makes_the_place_of_a_feed_before_dlt_can(
    fed: Project, app: FeedApp, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cloud warehouse marks what it makes as this project's, and refuses the rest."""
    asked: list[list[str]] = []
    monkeypatch.setattr(
        DuckdbWarehouse,
        "prepare_load",
        lambda _, schemas: asked.append(list(schemas)),
    )
    app.answer = lambda path, after: page([order("1")], "1")
    loaded = run(fed)
    assert loaded.status == "passed", loaded.error
    assert asked == [["raw_purchasing"]]
    # The chain makes the table of a feed that was never read.
    chain = execute(fed, "chain", trigger="manual", arguments={})
    assert chain.status == "passed", chain.error
    assert "raw_purchasing" in asked[1]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("where", ["table", "time", "scratch"])
def test_one_apps_tables_stop_neither_the_next_app_nor_the_chain(
    fed: Project,
    app: FeedApp,
    warehouse: Warehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    where: str,
) -> None:
    """A warehouse that cannot make one table, or a step that was stopped."""
    declare(fed.root, "elsewhere")
    if where == "table":
        with raw(warehouse, tmp_path) as query:
            query("create schema raw_elsewhere")
            query("create view raw_elsewhere.orders as select 4711 as synthetic")
    elif where == "time":
        monkeypatch.setattr(load, "FEED_LOAD_SECONDS", 0.01)
    else:
        watched = JobContext.run_watched_step

        def full() -> None:
            raise StepRefusal(
                "scratch.full", field="scratch", value=1, rule="full", suggestion=""
            )

        def run_step(self: JobContext, name: str, *given: Any, **more: Any) -> Any:
            if name == load.FEED_TABLES_STEP:
                more["watch"] = full
            return watched(self, name, *given, **more)

        monkeypatch.setattr(JobContext, "run_watched_step", run_step)
    chain = execute(fed, "chain", trigger="manual", arguments={})
    assert chain.status == "passed", chain.error
    assert warehouse.current_run() == chain.run_id
    left_out = {"elsewhere"} if where == "table" else {"elsewhere", "purchasing"}
    said = {
        step.name: step.detail["error"]
        for step in steps(chain.run_id)
        if step.name.startswith("feed_tables.")
    }
    assert said == {f"feed_tables.{name}": "feeds.tables_failed" for name in left_out}
    assert "4711" not in everything_recorded(chain.run_id)
    if where == "table":
        assert suppliers(warehouse, tmp_path) == []


def refusal() -> WarehouseRefusal:
    return WarehouseRefusal(
        "publish_foreign_marts",
        field="dataset",
        value="raw_purchasing",
        rule="raw_purchasing is another project's.",
        suggestion="Name the app something else.",
    )


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("where", ["place", "tables"])
def test_a_build_never_reads_a_feed_whose_place_the_warehouse_refused(
    fed: Project,
    app: FeedApp,
    warehouse: Warehouse,
    monkeypatch: pytest.MonkeyPatch,
    where: str,
) -> None:
    """The tables there may be another project's, and full."""
    assert execute(fed, "chain", trigger="manual", arguments={}).status == "passed"
    served = warehouse.current_run()

    def refuse(*_: object, **__: object) -> None:
        raise refusal()

    if where == "place":

        def prepare(_: Warehouse, schemas: Collection[str]) -> None:
            if "raw_purchasing" in schemas:
                raise refusal()

        monkeypatch.setattr(DuckdbWarehouse, "prepare_load", prepare)
    else:

        def made(
            _: JobContext, name: str, folder: tuple[Path, int], *__: Any, **___: Any
        ) -> Path:
            result = folder[0] / f"{name}.json"
            with monkeypatch.context() as inside:
                inside.setattr(DuckdbWarehouse, "refuse_moved_raw", refuse)
                result.write_text(
                    json.dumps(feed_load.make_tables(fed.root, ["purchasing"]))
                )
            return result

        monkeypatch.setattr(load, "run_load_child", made)
    chain = execute(fed, "chain", trigger="manual", arguments={})
    assert chain.status == "failed"
    assert chain.error is not None
    assert "publish_foreign_marts" in chain.error
    assert "Name the app something else." in chain.error
    assert not [step for step in steps(chain.run_id) if step.kind == "dbt_build"]
    if where == "tables":
        # The step it stopped in, and none that says it went on.
        assert [
            step.name for step in steps(chain.run_id) if step.status == "failed"
        ] == ["feed_tables"]
    assert warehouse.current_run() == served


def test_a_whole_table_takes_out_a_deletion_the_app_forgot(
    fed: Project, app: FeedApp, warehouse: Warehouse, tmp_path: Path, scratch: Path
) -> None:
    orders = Orders()
    app.answer = orders
    orders.save(order("1"), order("2"))
    assert run(fed).status == "passed"
    orders.forget("1")
    note = scratch / load.FEED_STATE_FOLDER / "purchasing.orders.json"
    assert note.stat().st_mode & 0o077 == 0
    text = note.read_text()
    year = str(datetime.now(UTC).year)
    note.write_text(text.replace(f'"full_at": "{year}', '"full_at": "2020'))
    assert run(fed).status == "passed"
    assert suppliers(warehouse, tmp_path) == [("2", "Acme")]
    # And the last row can go too: an empty whole table is an answer.
    orders.forget("2")
    note.unlink()
    assert run(fed).status == "passed"
    assert suppliers(warehouse, tmp_path) == []


def test_changes_are_never_merged_onto_another_state_than_they_follow(
    fed: Project, app: FeedApp, warehouse: Warehouse, tmp_path: Path, scratch: Path
) -> None:
    orders = Orders()
    app.answer = orders
    orders.save(order("1"), order("2"))
    assert run(fed).status == "passed"
    orders.save(order("3"), order("4"))
    note = scratch / load.FEED_STATE_FOLDER / "purchasing.orders.json"
    # As a warehouse restored from before the note was written.
    note.write_text(note.read_text().replace('"after": "2"', '"after": "3"'))
    app.requests.clear()
    outcome = run(fed)
    assert outcome.status == "passed", outcome.error
    assert [path for path, _ in app.requests][:2] == [
        "/feeds/orders?after=3",
        "/feeds/orders",
    ]
    assert [key for key, _ in suppliers(warehouse, tmp_path)] == ["1", "2", "3", "4"]


def test_a_new_column_and_a_new_key_read_the_whole_table(
    fed: Project, app: FeedApp, warehouse: Warehouse, tmp_path: Path
) -> None:
    app.answer = lambda path, after: page([order("1", note="a")], "1")
    assert run(fed).status == "passed"
    columns = {**COLUMNS, "note": "text"}
    declare(fed.root, columns=columns)
    app.requests.clear()
    assert run(fed).status == "passed"
    assert app.requests[0][0] == "/feeds/orders"
    with raw(warehouse, tmp_path) as query:
        assert query("select note from raw_purchasing.orders") == [("a",)]

    declare(fed.root, columns=columns, feeds={"orders": {"key": "supplier"}})
    app.requests.clear()
    assert run(fed).status == "passed"
    assert app.requests[0][0] == "/feeds/orders"
    # The next changes are merged on the new key alone.
    app.answer = lambda path, after: page([order("9", note="b")], "2")
    assert run(fed).status == "passed"
    assert suppliers(warehouse, tmp_path) == [("9", "Acme")]


SECRET_VALUES = ("private-value-1", "private-value-2")


@pytest.mark.parametrize(
    ("answer", "code"),
    [
        (page([order("2", units=SECRET_VALUES[0])], "2"), "feeds.value_invalid"),
        (page([order("2", paid=1)], "2"), "feeds.value_invalid"),
        (page([{"id": SECRET_VALUES[0]}], "2"), "feeds.column_missing"),
        ((500, {}, SECRET_VALUES[0].encode()), "feeds.http"),
        ((302, {"Location": "https://10.0.0.1/"}, b""), "feeds.redirect"),
        ((200, {}, SECRET_VALUES[0].encode()), "feeds.answer_invalid"),
    ],
)
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_wrong_answer_keeps_the_last_good_table_and_is_not_repeated(
    fed: Project,
    app: FeedApp,
    warehouse: Warehouse,
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
    answer: Answer,
    code: str,
) -> None:
    hidden = (*SECRET_VALUES, TOKEN, "after-token")
    app.answer = lambda path, after: page([order("1", SECRET_VALUES[1])], "after-token")
    good = run(fed)
    assert good.status == "passed", good.error
    app.answer = lambda path, after: answer
    outcome = run(fed)
    assert outcome.status == "failed"
    assert outcome.error is not None and "purchasing.orders" in outcome.error
    failed, missed = steps(outcome.run_id)
    assert (failed.name, failed.status, failed.detail["error"]) == (
        "purchasing.orders",
        "failed",
        code,
    )
    # And one for the app, as for a pipeline whose load failed.
    assert (missed.name, missed.kind, missed.status, missed.detail["feeds"]) == (
        "purchasing",
        "dlt_pipeline",
        "failed",
        ["purchasing.orders"],
    )
    assert suppliers(warehouse, tmp_path) == [("1", SECRET_VALUES[1])]
    said = "".join(capfd.readouterr())
    assert code in said
    for place in (
        said,
        everything_recorded(good.run_id),
        everything_recorded(outcome.run_id),
    ):
        assert not [value for value in hidden if value in place]


def test_a_load_that_fails_repeats_no_row_and_is_done_again(
    fed: Project,
    app: FeedApp,
    warehouse: Warehouse,
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    orders = Orders()
    app.answer = orders
    orders.save(order("1"))
    assert run(fed).status == "passed"
    capfd.readouterr()
    orders.save(order("2", SECRET_VALUES[0]))
    real = feeds.write_input

    def broken(folder: Path, name: str, fetched: Any) -> None:
        real(folder, name, fetched)
        # The child finds a value the warehouse's type cannot take.
        import sqlite3

        with sqlite3.connect(folder / "orders.sqlite") as kept:
            kept.execute(
                "update rows set row = replace(row, '12.50', 'private-value-2')"
            )

    with monkeypatch.context() as patched:
        patched.setattr(feeds, "write_input", broken)
        outcome = run(fed)
    assert outcome.status == "failed"
    said = "".join(capfd.readouterr()) + everything_recorded(outcome.run_id)
    assert "feeds.load_failed" in said
    assert not [value for value in SECRET_VALUES if value in said]
    assert suppliers(warehouse, tmp_path) == [("1", "Acme")]
    # The note did not move, so the same changes come again.
    app.requests.clear()
    assert run(fed).status == "passed"
    assert app.requests[0][0] == "/feeds/orders?after=1"
    assert [key for key, _ in suppliers(warehouse, tmp_path)] == ["1", "2"]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_paused_app_is_not_called_and_keeps_its_last_good_load(
    fed: Project,
    app: FeedApp,
    warehouse: Warehouse,
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
    database: Database,
) -> None:
    orders = Orders()
    app.answer = orders
    orders.save(order("1"))
    assert run(fed).status == "passed"
    orders.save(order("2"))
    app.requests.clear()
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute("insert into paused(name,paused_by) values('purchasing','x')")
        try:
            outcome = run(fed)
        finally:
            owner.execute("delete from paused")
    assert outcome.status == "passed", outcome.error
    assert app.requests == []
    assert steps(outcome.run_id) == []
    assert "purchasing: feeds skipped: the app is paused" in "".join(capfd.readouterr())
    assert suppliers(warehouse, tmp_path) == [("1", "Acme")]
    # What changed meanwhile comes with the next run.
    assert run(fed).status == "passed"
    assert [key for key, _ in suppliers(warehouse, tmp_path)] == ["1", "2"]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize(
    "paused_at", ["1", "3"], ids=["between two pages", "after the last page"]
)
def test_an_app_paused_while_it_is_read_is_asked_no_more_and_not_loaded(
    fed: Project,
    app: FeedApp,
    warehouse: Warehouse,
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
    database: Database,
    paused_at: str,
) -> None:
    orders = Orders()
    app.answer = orders
    orders.save(order("1"))
    assert run(fed).status == "passed"
    orders.save(*(order(key) for key in "2345"))
    app.requests.clear()
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:

        def pausing(path: str, after: str | None) -> Answer:
            if after == paused_at:
                owner.execute(
                    "insert into paused(name,paused_by) values('purchasing','x')"
                )
            return orders(path, after)

        app.answer = pausing
        try:
            outcome = run(fed)
        finally:
            owner.execute("delete from paused")
    app.answer = orders
    assert outcome.status == "passed", outcome.error
    pages = ["/feeds/orders?after=1", "/feeds/orders?after=3"]
    assert [path for path, _ in app.requests] == pages[
        : pages.index(f"/feeds/orders?after={paused_at}") + 1
    ]
    assert steps(outcome.run_id) == []
    assert "purchasing: feeds skipped: the app is paused" in "".join(capfd.readouterr())
    assert suppliers(warehouse, tmp_path) == [("1", "Acme")]
    # The note did not move, so the same changes come with the next run.
    app.requests.clear()
    assert run(fed).status == "passed"
    assert app.requests[0][0] == pages[0]
    assert [key for key, _ in suppliers(warehouse, tmp_path)] == list("12345")


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_declared_type_that_changed_is_refused_and_the_table_stays(
    fed: Project, app: FeedApp, warehouse: Warehouse, tmp_path: Path
) -> None:
    app.answer = lambda path, after: page([order("1")], "1")
    assert run(fed).status == "passed"
    # Another feed of the same app loads all the same.
    changed = {**COLUMNS, "units": "text"}
    others = {"path": "/feeds/suppliers"}
    declare(fed.root, columns=changed, feeds={"orders": {}, "suppliers": others})
    app.answer = lambda path, after: page([order("2", units="3")], "1")
    outcome = run(fed)
    assert outcome.status == "failed"
    assert outcome.error is not None and "suppliers" not in outcome.error
    recorded = {step.name: step for step in steps(outcome.run_id)}
    assert recorded["purchasing.orders"].detail["error"] == "apps.feed_type_changed"
    assert recorded["purchasing.suppliers"].rows == 1
    assert suppliers(warehouse, tmp_path) == [("1", "Acme")]


def test_the_chain_publishes_while_every_feed_hangs(
    fed: Project,
    app: FeedApp,
    warehouse: Warehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Neither the reader nor the app gives up before the chain is done: a chain may take
    # longer than the 30 seconds a request has.
    for side in (sync_sender, feed_fetch):
        monkeypatch.setattr(side, "FEED_SECONDS", 600.0)

    def hang(path: str, after: str | None) -> Answer:
        app.released.wait(600)
        return page([])

    app.answer = hang
    ended: list[Outcome] = []
    waiting = threading.Thread(target=lambda: ended.append(run(fed)))
    waiting.start()
    try:
        wait_until(lambda: bool(app.requests))
        chain = execute(
            fed, "chain", trigger="manual", arguments={}, max_wait_seconds=5
        )
        assert chain.status == "passed", chain.error
        assert warehouse.current_run() == chain.run_id
        # The feed never answered, and its table is there for a model to read.
        assert suppliers(warehouse, tmp_path) == []
        assert not ended
    finally:
        app.released.set()
        waiting.join(60)
    assert [outcome.status for outcome in ended] == ["passed"]


def marts_orders(warehouse: Warehouse, columns: str) -> list[tuple[Any, ...]]:
    mart = "fct_purchasing_base__orders"
    assert isinstance(warehouse, DuckdbWarehouse)
    run_id = warehouse.current_run()
    assert run_id is not None
    with duckdb.connect() as connection:
        files = str(warehouse.marts / run_id / mart / "*.parquet")
        served = connection.read_parquet(files).order("id")
        return served.select(columns).fetchall()


def test_the_models_mb_apps_feed_writes_build_before_and_after_the_first_load(
    fed: Project, app: FeedApp, warehouse: Warehouse
) -> None:
    (fed.root / "access").mkdir(exist_ok=True)
    (fed.root / "access/domains.yml").write_text(
        "domains:\n  supply:\n    owner: supply@example.com\n"
    )
    (fed.root / "transform/models/_groups.yml").write_text(
        groups_text(load_domains(fed.root))
    )
    [declared] = apps_with_feeds(fed.root)
    files = feed_files(fed.root, declared, names=[], domain="supply")
    write_feed(fed.root, files, dry_run=False)

    # An empty table has its columns, and a contract that holds.
    before = execute(fed, "chain", trigger="manual", arguments={})
    assert before.status == "passed", before.error

    orders = Orders()
    app.answer = orders
    orders.save(order("1"), order("2", paid=True, total=None))
    loaded = run(fed)
    assert loaded.status == "passed", loaded.error
    after = execute(fed, "chain", trigger="manual", arguments={})
    assert after.status == "passed", after.error

    due = datetime(2026, 12, 31, tzinfo=UTC).date()
    # The app said half past nine, an hour east of UTC; a mart holds UTC bare.
    changed = datetime(2026, 12, 23, 8, 30)
    assert marts_orders(
        warehouse, "id, units, total, is_paid, due_date, changed_timestamp"
    ) == [
        ("1", 3, Decimal("12.50"), False, due, changed),
        ("2", 3, None, True, due, changed),
    ]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_one_apps_failure_stops_no_other(
    fed: Project,
    app: FeedApp,
    warehouse: Warehouse,
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
) -> None:
    # Before purchasing by name, and with no value for its credential.
    declare(fed.root, "payroll")
    app.answer = lambda path, after: page([order("1")], "1")
    outcome = run(fed)
    assert outcome.status == "failed"
    assert outcome.error is not None
    assert "payroll.orders" in outcome.error
    assert "purchasing" not in outcome.error
    assert "SOURCES__PAYROLL__TOKEN" in capfd.readouterr().err
    assert suppliers(warehouse, tmp_path) == [("1", "Acme")]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_an_app_on_a_developers_machine_is_never_called(
    fed: Project,
    app: FeedApp,
    capfd: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PUBLIC_BASE_URL", "http://localhost:3000")
    monkeypatch.setenv("APP_ORIGINS", "purchasing=http://purchasing.localhost:5174")
    outcome = run(fed)
    assert outcome.status == "passed", outcome.error
    assert "purchasing: feeds skipped" in capfd.readouterr().err
    assert app.requests == [] and app.dialled == []
    assert steps(outcome.run_id) == []


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_the_load_child_never_holds_the_credential(
    fed: Project, runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    context = runs.start("feeds")
    monkeypatch.setenv("SOURCES__SHOP__TOKEN", "synthetic")
    assert TOKEN_NAME not in context._step_environment("purchasing", "dlt_pipeline", {})
    assert TOKEN not in str(
        context._step_environment(load.FEED_TABLES_STEP, "dlt_pipeline", {})
    )
    # A pipeline still gets its own.
    assert "SOURCES__SHOP__TOKEN" in context._step_environment(
        "shop", "dlt_pipeline", {}
    )


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_two_feeds_runs_never_overlap(fed: Project, app: FeedApp) -> None:
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as other:
        assert take_feeds_lock(other, 0)
        outcome = execute(
            fed, "feeds", trigger="manual", arguments={}, max_wait_seconds=0
        )
    assert outcome.status == "skipped"
    assert outcome.error is not None and "feeds lock" in outcome.error
    assert app.requests == []


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rows_already_read_wait_for_the_build_lock_and_no_longer(
    fed: Project, app: FeedApp, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(feeds, "BUILD_LOCK_WAIT_SECONDS", 0.0)
    app.answer = lambda path, after: page([order("1")], "1")
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as build:
        assert take_build_lock(build, 0)
        outcome = run(fed)
    assert outcome.status == "failed"
    failed, missed = steps(outcome.run_id)
    assert failed.detail["error"] == "feeds.build_busy"
    assert (missed.name, missed.status) == ("purchasing", "failed")
    # Nothing was loaded, so nothing was noted: the whole table comes again.
    app.requests.clear()
    assert run(fed).status == "passed"
    assert app.requests[0][0] == "/feeds/orders"


def test_the_load_job_makes_a_declared_feeds_table_and_calls_nobody(
    fed: Project, app: FeedApp, runs: Runs, tmp_path: Path, warehouse: Warehouse
) -> None:
    load.run(runs.start("load"))
    assert app.requests == []
    with raw(warehouse, tmp_path) as query:
        columns = ", ".join(COLUMNS)
        assert query(f"select {columns}, _deleted from raw_purchasing.orders") == []
        # Typed, not text: the comparison would fail otherwise.
        assert query("select id from raw_purchasing.orders where total > 1.5") == []


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_load_leaves_the_rows_of_a_feed_alone(
    fed: Project, app: FeedApp, runs: Runs, tmp_path: Path, warehouse: Warehouse
) -> None:
    runs.connection.execute("select pg_advisory_unlock_all()")
    app.answer = lambda path, after: page([order("1")], "1")
    assert run(fed).status == "passed"
    assert take_build_lock(runs.connection, 0)
    load.run(runs.start("load"))
    assert suppliers(warehouse, tmp_path) == [("1", "Acme")]
    # A later feeds run is no load that a chain with skip_load must fear.
    chain = runs.start("chain")
    chain.record_step(
        load.LOAD_STARTED,
        "ops",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
    )
    records.finish_run(runs.connection, chain.run_id, "passed", None)
    assert run(fed).status == "passed"
    row = runs.connection.execute(load.LAST_LOAD, (load.LOAD_STARTED,)).fetchone()
    assert row is not None and row[3] is False


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_the_catalog_lists_a_feed_and_says_how_old_its_last_good_load_is(
    fed: Project, app: FeedApp, warehouse: Warehouse
) -> None:
    app.answer = lambda path, after: page([], "1")
    good = run(fed)
    assert good.status == "passed", good.error
    app.answer = lambda path, after: (500, {}, b"")
    assert run(fed).status == "failed"

    graph = read_sources(fed.root, warehouse)
    source = graph.nodes["source:purchasing"]
    assert source.label == "Purchasing"
    assert source.attrs["schedule"] == "0 * * * * UTC"
    assert source.attrs["feeds"] is True
    table = "raw_table:raw_purchasing.orders"
    assert table in graph.nodes

    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        found = _ingestions(
            connection,
            good.run_id,
            {table: datetime.now(UTC)},
            Graph([Node("source:purchasing", "source", "source", "purchasing")]),
            ["purchasing"],
        )
        ended = connection.execute(
            "select started_at + wall_ms * interval '1 millisecond' from run_step "
            "where run_id = %s and kind = 'dlt_pipeline'",
            (good.run_id,),
        ).fetchone()
    assert ended is not None
    at = datetime.fromisoformat(found[table]["ingested_at"])
    assert at == ended[0]


def test_the_shared_support_declares_a_file_the_schema_takes(tmp_path: Path) -> None:
    from metrics_book_runner.feed_read import apps_with_feeds, feeds_of

    (tmp_path / "secrets.yml").write_text(
        yaml.safe_dump([{"name": "ONE", "used_by": ["jobs"]}])
    )
    declare(tmp_path)
    (declared,) = apps_with_feeds(tmp_path)
    (feed,) = feeds_of(declared)
    assert (feed.key, feed.full, dict(feed.columns)) == ("id", "weekly", COLUMNS)
