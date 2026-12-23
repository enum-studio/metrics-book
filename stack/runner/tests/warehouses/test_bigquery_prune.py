import json
import time
from datetime import datetime, timedelta
from typing import Any

import psycopg
import pytest
import requests
from bigquery_support import CONFIG, OWNER_EMAIL, FailingDriver
from bigquery_support import emulator as emulator
from google.api_core.exceptions import (
    BadRequest,
    Conflict,
    Forbidden,
    GoogleAPIError,
    ServiceUnavailable,
)
from google.cloud import bigquery
from psycopg.types.json import Jsonb
from testkit.postgres import Database
from warehouses_support import ServesNothing

from metrics_book.project.warehouse_drops import DropEntry, write_drops
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import prune
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.bigquery import (
    BigQueryWarehouse,
    GoogleBigQueryDriver,
    TableInfo,
)

EMPTY = {"nodes": {}, "sources": {}, "macros": {}}
ENTRY = DropEntry("old", "review", ("raw_old",), ())


class PruneDriver(GoogleBigQueryDriver):
    def list_routines(self, dataset: str) -> tuple[str, ...]:
        # The emulator returns 500 for routine listing.
        return ()


class PruneWarehouse(ServesNothing, BigQueryWarehouse):
    pass


Pruning = tuple[BigQueryWarehouse, PruneDriver]


@pytest.fixture
def pruning(
    emulator: bigquery.Client, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> Pruning:
    get_table = emulator.get_table

    def table_metadata(*args: Any, **kwargs: Any) -> bigquery.Table:
        table = get_table(*args, **kwargs)
        resource = table.to_api_repr()
        # v0.8.1 emits Unix seconds where the SDK expects milliseconds.
        resource["creationTime"] = str(int(resource["creationTime"]) * 1000)
        return bigquery.Table.from_api_repr(resource)

    monkeypatch.setattr(emulator, "get_table", table_metadata)
    driver = PruneDriver(emulator, maximum_bytes_billed=123456, owner_email=OWNER_EMAIL)
    warehouse = PruneWarehouse(CONFIG)
    warehouse.bind_run(context.connection, context.run_id)
    monkeypatch.setattr(warehouse, "_driver", lambda: driver)
    for dataset in ("raw_old", "operator", "staging"):
        driver.create_dataset(dataset, "EU", {})
    emulator.create_table(
        bigquery.Table(
            "test.raw_old.orders", schema=[bigquery.SchemaField("id", "INT64")]
        )
    )
    driver.query("CREATE TABLE `raw_old`.`_dlt_version` (version INT64, schema STRING)")
    assert (
        emulator.insert_rows_json(
            "test.raw_old._dlt_version",
            [{"version": 1, "schema": '{"tables":{"orders":{},"_dlt_version":{}}}'}],
        )
        == []
    )
    driver.query("CREATE TABLE `operator`.`keep` (id INT64)")
    return warehouse, driver


def test_cross_dataset_view_blocks_all_drops(pruning: Pruning) -> None:
    warehouse, driver = pruning
    view = bigquery.Table("test.operator.reader")
    view.view_query = "SELECT * FROM `raw_old`.`orders`"
    driver.client.create_table(view)
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert plan.exclusions == (("prune_dependent", "operator.reader"),)
    assert not plan.statements
    assert {table.name for table in driver.list_tables("raw_old")} == {
        "orders",
        "_dlt_version",
    }


def test_reviewed_objects_only_and_repeat(pruning: Pruning) -> None:
    warehouse, driver = pruning
    view = bigquery.Table("test.staging.old")
    view.view_query = "SELECT 1 AS id"
    driver.client.create_table(view)
    entry = DropEntry("reviewed", "review", ("raw_old",), (("staging", "old"),))
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    assert not plan.exclusions
    assert plan.statements == (
        "DROP VIEW IF EXISTS `staging`.`old`",
        "DROP TABLE IF EXISTS `raw_old`.`orders`",
        "DROP TABLE IF EXISTS `raw_old`.`_dlt_version`",
    )
    assert warehouse.dlt_version_query("raw_old") == (
        "SELECT schema FROM `raw_old`.`_dlt_version` ORDER BY version DESC LIMIT 1"
    )
    warehouse.apply_prune(plan)
    assert driver.dataset_exists("raw_old")
    assert driver.list_tables("raw_old") == ()
    assert [table.name for table in driver.list_tables("operator")] == ["keep"]
    repeated = warehouse.plan_prune(entry, EMPTY, frozenset())
    assert not repeated.exclusions and not repeated.statements
    warehouse.apply_prune(repeated)
    with warehouse.prune_session(write=False) as connection:
        assert connection.execute("SELECT 1").fetchone() == (1,)
        assert connection.execute("SELECT * FROM `operator`.`keep`").fetchone() is None
        assert connection.execute("SELECT 1").fetchall() == [(1,)]
    assert warehouse.prune_driver_errors == (GoogleAPIError,)


def test_unknown_objects_block_schema_drop(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    tables = driver.list_tables("raw_old")
    monkeypatch.setattr(
        driver,
        "list_tables",
        lambda dataset: (
            (*tables, TableInfo("materialized", "materialized_view", 0))
            if dataset == "raw_old"
            else ()
        ),
    )
    monkeypatch.setattr(
        driver,
        "list_models",
        lambda dataset: ("model",) if dataset == "raw_old" else (),
    )
    with warehouse.prune_session(write=False) as connection:
        catalog = warehouse.prune_catalog(connection, resolve_dependencies=False)
    assert catalog.relations["raw_old", "materialized"] == "other"
    assert catalog.relations["raw_old", "model"] == "other"
    assert not catalog.dependencies and not catalog.definitions
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert plan.exclusions == (
        ("prune_unlisted_object", "raw_old.materialized"),
        ("prune_unlisted_object", "raw_old.model"),
    )
    assert not plan.statements


def test_unlisted_object_and_replan_block(pruning: Pruning) -> None:
    warehouse, driver = pruning
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert not plan.exclusions
    driver.query("CREATE TABLE `raw_old`.`personal` (id INT64)")
    assert warehouse.plan_prune(ENTRY, EMPTY, frozenset()).exclusions == (
        ("prune_unlisted_object", "raw_old.personal"),
    )
    with pytest.raises(WarehouseError, match=r"^prune_changed$"):
        warehouse.apply_prune(plan)
    assert len(driver.list_tables("raw_old")) == 3


@pytest.mark.parametrize("body", ["SELECT * FROM `raw_old.orders`", None, "forbidden"])
def test_routines_block(
    pruning: Pruning,
    monkeypatch: pytest.MonkeyPatch,
    body: str | None,
) -> None:
    warehouse, driver = pruning
    monkeypatch.setattr(
        driver,
        "list_routines",
        lambda dataset: ("reader",) if dataset == "operator" else (),
    )

    def routine(*args: Any, **kwargs: Any) -> bigquery.Routine:
        # Routine endpoints are absent in the emulator. Use an SDK resource.
        if body == "forbidden":
            raise Forbidden("unreadable routine")
        return bigquery.Routine("test.operator.reader", body=body)

    monkeypatch.setattr(driver.client, "get_routine", routine)
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    reason = (
        "prune_dependent"
        if body and body != "forbidden"
        else "prune_unresolved_dependent"
    )
    assert plan.exclusions == ((reason, "operator.reader"),)
    assert not plan.statements
    assert len(driver.list_tables("raw_old")) == 2


@pytest.mark.parametrize(
    "error, code",
    [
        (Forbidden, "prune_privilege"),
        (BadRequest, "prune_apply_dependency"),
        (Conflict, "prune_apply_dependency"),
    ],
)
def test_drop_refusals(
    pruning: Pruning,
    monkeypatch: pytest.MonkeyPatch,
    error: type[GoogleAPIError],
    code: str,
) -> None:
    warehouse, driver = pruning
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    failing = FailingDriver(driver, "query", 1, "DROP", error("refused"))
    monkeypatch.setattr(warehouse, "_driver", lambda: failing)
    with pytest.raises(WarehouseError, match="^" + code + "$"):
        warehouse.apply_prune(plan)
    assert len(driver.list_tables("raw_old")) == 2


def test_partial_drop_replans_and_finishes(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    for name in ("_dlt_loads", "_dlt_pipeline_state"):
        driver.client.create_table(
            bigquery.Table(
                "test.raw_old." + name, schema=[bigquery.SchemaField("id", "INT64")]
            )
        )
    assert (
        driver.client.insert_rows_json(
            "test.raw_old._dlt_version",
            [
                {
                    "version": 2,
                    "schema": json.dumps(
                        {
                            "tables": {
                                name: {}
                                for name in (
                                    "orders",
                                    "_dlt_version",
                                    "_dlt_loads",
                                    "_dlt_pipeline_state",
                                )
                            }
                        }
                    ),
                }
            ],
        )
        == []
    )
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    failing = FailingDriver(driver, "query", 3, "DROP", Conflict("interrupted"))
    monkeypatch.setattr(warehouse, "_driver", lambda: failing)
    with pytest.raises(WarehouseError, match=r"^prune_apply_dependency$"):
        warehouse.apply_prune(plan)
    retry = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert not retry.exclusions
    assert retry.statements[-1] == "DROP TABLE IF EXISTS `raw_old`.`_dlt_version`"
    warehouse.apply_prune(retry)
    assert driver.dataset_exists("raw_old")
    assert driver.list_tables("raw_old") == ()


def test_mid_drop_lock_loss_stops_before_the_next_drop(
    pruning: Pruning, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    query = driver.query
    drops = []

    def lose_lock(sql: str, parameters: Any = ()) -> list[tuple[Any, ...]]:
        result = query(sql, parameters)
        if sql.startswith("DROP"):
            drops.append(sql)
            context.connection.execute("SELECT pg_advisory_unlock_all()")
        return result

    monkeypatch.setattr(driver, "query", lose_lock)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.apply_prune(plan)
    assert drops == [plan.statements[0]]
    assert len(driver.list_tables("raw_old")) == 1


def test_dead_lock_session_refuses(pruning: Pruning, context: JobContext) -> None:
    warehouse, driver = pruning
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    context.connection.close()
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.apply_prune(plan)
    assert len(driver.list_tables("raw_old")) == 2


@pytest.mark.parametrize(
    "body",
    [
        "BEGIN EXECUTE IMMEDIATE CONCAT('SELECT * FROM raw_','old.orders'); END",
        r"SELECT * FROM `raw\x5fold.orders`",
    ],
)
def test_unresolvable_routine_blocks(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch, body: str
) -> None:
    warehouse, driver = pruning
    monkeypatch.setattr(
        driver,
        "list_routines",
        lambda dataset: ("reader",) if dataset == "operator" else (),
    )
    monkeypatch.setattr(
        driver.client,
        "get_routine",
        lambda *args, **kwargs: bigquery.Routine("test.operator.reader", body=body),
    )
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert plan.exclusions == (("prune_unresolved_dependent", "operator.reader"),)
    assert not plan.statements


def test_wildcard_view_blocks_a_reviewed_shard(pruning: Pruning) -> None:
    warehouse, driver = pruning
    driver.query("CREATE TABLE `staging`.`events_2024` (id INT64)")
    view = bigquery.Table("test.operator.wildcard")
    view.view_query = "SELECT * FROM `staging.events_*`"
    driver.client.create_table(view)
    entry = DropEntry("shard", "review", (), (("staging", "events_2024"),))
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    assert plan.exclusions == (("prune_dependent", "operator.wildcard"),)
    assert not plan.statements


def test_prune_includes_hidden_datasets(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    driver.create_dataset("_hidden", "EU", {})
    view = bigquery.Table("test._hidden.reader")
    view.view_query = "SELECT * FROM `raw_old.orders`"
    driver.client.create_table(view)
    listing = driver.client.list_datasets
    requests = []

    def datasets(*args: Any, **kwargs: Any) -> Any:
        requests.append(kwargs)
        return listing(*args, **kwargs)

    monkeypatch.setattr(driver.client, "list_datasets", datasets)
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert requests and all(request.get("include_all") is True for request in requests)
    assert plan.exclusions == (("prune_dependent", "_hidden.reader"),)


def test_late_table_survives_when_schema_is_kept(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    query = driver.query

    def late_table(sql: str, parameters: Any = ()) -> list[tuple[Any, ...]]:
        if sql == plan.statements[-1]:
            query("CREATE TABLE `raw_old`.`late` (id INT64)")
        return query(sql, parameters)

    monkeypatch.setattr(driver, "query", late_table)
    warehouse.apply_prune(plan)
    assert [table.name for table in driver.list_tables("raw_old")] == ["late"]


@pytest.mark.parametrize("failure", [Conflict, GoogleAPIError])
def test_partial_drop_records_completed_and_remaining_statements(
    pruning: Pruning,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    failure: type[GoogleAPIError],
) -> None:
    warehouse, driver = pruning
    context._warehouse = warehouse
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    monkeypatch.setattr(prune, "plan_prune", lambda context: (plan,))
    failing = FailingDriver(driver, "query", 2, "DROP", failure("interrupted"))
    monkeypatch.setattr(warehouse, "_driver", lambda: failing)
    prune.run(context)
    row = context.connection.execute(
        "SELECT detail FROM run_step WHERE run_id = %s AND name = 'prune outcome' "
        "ORDER BY id DESC LIMIT 1",
        (context.run_id,),
    ).fetchone()
    assert row is not None
    assert row[0]["outcome"] == "waiting"
    assert row[0]["completed_statements"] == list(plan.statements[:1])
    assert row[0]["remaining_statements"] == list(plan.statements[1:])
    assert row[0]["failed_statement"] == plan.statements[1]
    assert len(driver.list_tables("raw_old")) == 1


def test_unsafe_table_exclusion_keeps_the_object(pruning: Pruning) -> None:
    warehouse, driver = pruning
    driver.client.create_table(
        bigquery.Table(
            "test.raw_old.Unsafe", schema=[bigquery.SchemaField("id", "INT64")]
        )
    )
    assert (
        driver.client.insert_rows_json(
            "test.raw_old._dlt_version",
            [
                {
                    "version": 2,
                    "schema": '{"tables":{"orders":{},"_dlt_version":{},"Unsafe":{}}}',
                }
            ],
        )
        == []
    )
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert plan.exclusions == (("warehouse_unsafe_name", "Unsafe"),)
    assert not plan.statements


def test_lost_locks_refuse(pruning: Pruning, context: JobContext) -> None:
    warehouse, driver = pruning
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    context.connection.execute("SELECT pg_advisory_unlock_all()")
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.apply_prune(plan)
    assert len(driver.list_tables("raw_old")) == 2


@pytest.fixture
def full_dlt(pruning: Pruning) -> Pruning:
    warehouse, driver = pruning
    names = ("orders", "_dlt_loads", "_dlt_pipeline_state", "_dlt_version")
    for name in names[1:3]:
        driver.client.create_table(
            bigquery.Table(
                "test.raw_old." + name, schema=[bigquery.SchemaField("id", "INT64")]
            )
        )
    assert (
        driver.client.insert_rows_json(
            "test.raw_old._dlt_version",
            [
                {
                    "version": 2,
                    "schema": json.dumps({"tables": {name: {} for name in names}}),
                }
            ],
        )
        == []
    )
    return warehouse, driver


@pytest.fixture
def waiting_prune(
    full_dlt: Pruning, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> Pruning:
    warehouse, driver = full_dlt
    context._warehouse = warehouse
    monkeypatch.setattr(
        prune,
        "plan_prune",
        lambda context: (warehouse.plan_prune(ENTRY, EMPTY, frozenset()),),
    )
    failing = FailingDriver(driver, "query", 2, "DROP", Conflict("interrupted"))
    monkeypatch.setattr(warehouse, "_driver", lambda: failing)
    prune.run(context)
    monkeypatch.setattr(warehouse, "_driver", lambda: driver)
    assert "orders" not in {table.name for table in driver.list_tables("raw_old")}
    return warehouse, driver


@pytest.mark.parametrize(
    "change", ["recreated_completed", "added_metadata", "recreated_remaining"]
)
def test_retry_never_drops_new_objects(
    waiting_prune: Pruning, context: JobContext, change: str
) -> None:
    warehouse, driver = waiting_prune
    name = (
        "_dlt_pipeline_state"
        if change == "recreated_remaining"
        else "late"
        if change == "added_metadata"
        else "orders"
    )
    if change == "recreated_remaining":
        # The emulator's creation timestamp has only second precision.
        time.sleep(1.1)
        driver.client.delete_table("test.raw_old._dlt_pipeline_state")
    table = driver.client.create_table(
        bigquery.Table(
            "test.raw_old." + name, schema=[bigquery.SchemaField("id", "INT64")]
        )
    )
    assert driver.client.insert_rows_json(table, [{"id": 9}]) == []
    if change == "added_metadata":
        assert (
            driver.client.insert_rows_json(
                "test.raw_old._dlt_version",
                [
                    {
                        "version": 3,
                        "schema": json.dumps(
                            {
                                "tables": {
                                    item: {}
                                    for item in (
                                        "orders",
                                        "_dlt_loads",
                                        "_dlt_pipeline_state",
                                        "_dlt_version",
                                        "late",
                                    )
                                }
                            }
                        ),
                    }
                ],
            )
            == []
        )
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    reason = (
        "prune_created_after_attempt"
        if change == "recreated_remaining"
        else "prune_retry_widened"
    )
    assert any(code == reason for code, _ in plan.exclusions), plan.exclusions
    assert not plan.statements
    prune.run(context)
    assert driver.client.get_table(table).num_rows == 1


@pytest.mark.parametrize(
    "record", ["missing", "bad_remaining", "bad_time", "latest_limit"]
)
def test_retry_requires_readable_latest_progress(
    waiting_prune: Pruning, context: JobContext, database: Database, record: str
) -> None:
    warehouse, driver = waiting_prune
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        if record == "missing":
            # A missing terminal outcome leaves the uncertain pre-drop checkpoint.
            connection.execute(
                "DELETE FROM run_step WHERE id=(SELECT max(id) FROM run_step "
                "WHERE run_id=%s AND name='prune outcome')",
                (context.run_id,),
            )
        else:
            patch = (
                {"remaining_statements": [] if record == "latest_limit" else "broken"}
                if record != "bad_time"
                else {"first_attempt_at": "broken"}
            )
            connection.execute(
                "UPDATE run_step SET detail = detail || %s WHERE id = "
                "(SELECT max(id) FROM run_step WHERE run_id = %s "
                "AND name = 'prune outcome')",
                (Jsonb(patch), context.run_id),
            )
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    reason = "prune_retry_widened" if record == "latest_limit" else "prune_retry_record"
    assert any(code == reason for code, _ in plan.exclusions)
    assert not plan.statements
    assert len(driver.list_tables("raw_old")) == 3


@pytest.mark.parametrize("failure_index", [1, 2, 3, 4])
def test_every_partial_drop_can_finish(
    full_dlt: Pruning,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    failure_index: int,
) -> None:
    warehouse, driver = full_dlt
    context._warehouse = warehouse
    monkeypatch.setattr(
        prune,
        "plan_prune",
        lambda context: (warehouse.plan_prune(ENTRY, EMPTY, frozenset()),),
    )
    failing = FailingDriver(
        driver, "query", failure_index, "DROP", Conflict("interrupted")
    )
    monkeypatch.setattr(warehouse, "_driver", lambda: failing)
    prune.run(context)
    monkeypatch.setattr(warehouse, "_driver", lambda: driver)
    context.run_id = records.start_run(
        context.connection, job="noop", trigger="manual", git_sha=context.git_sha
    )
    warehouse.bind_run(context.connection, context.run_id)
    retry = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert not retry.exclusions
    prune.run(context)
    assert driver.dataset_exists("raw_old")
    assert driver.list_tables("raw_old") == ()


def test_shrinking_an_entry_keeps_a_surviving_table(
    full_dlt: Pruning, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = full_dlt
    context._warehouse = warehouse
    for name in ("a_keep", "z_gone"):
        driver.client.create_table(
            bigquery.Table(
                "test.staging." + name, schema=[bigquery.SchemaField("id", "INT64")]
            )
        )
    entry = DropEntry(
        "shrink", "review", ("raw_old",), (("staging", "a_keep"), ("staging", "z_gone"))
    )
    monkeypatch.setattr(
        prune,
        "plan_prune",
        lambda context: (warehouse.plan_prune(entry, EMPTY, frozenset()),),
    )
    failing = FailingDriver(driver, "query", 2, "DROP", Conflict("interrupted"))
    monkeypatch.setattr(warehouse, "_driver", lambda: failing)
    prune.run(context)
    monkeypatch.setattr(warehouse, "_driver", lambda: driver)
    entry = DropEntry("shrink", "review", ("raw_old",), (("staging", "z_gone"),))
    prune.run(context)
    assert driver.list_tables("raw_old") == ()
    assert [table.name for table in driver.list_tables("staging")] == ["a_keep"]


@pytest.mark.parametrize(
    "body",
    [
        "BEGIN EXECUTE/**/IMMEDIATE 'x'; END",
        "BEGIN EXECUTE -- c\n IMMEDIATE 'x'; END",
        "CALL other.proc('raw_' || 'old')",
    ],
)
def test_commented_dynamic_sql_and_calls_block(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch, body: str
) -> None:
    warehouse, driver = pruning
    monkeypatch.setattr(
        driver,
        "list_routines",
        lambda dataset: ("reader",) if dataset == "operator" else (),
    )
    monkeypatch.setattr(
        driver.client,
        "get_routine",
        lambda *args, **kwargs: bigquery.Routine("test.operator.reader", body=body),
    )
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert plan.exclusions == (("prune_unresolved_dependent", "operator.reader"),)


@pytest.mark.parametrize("definition", [None, r"SELECT * FROM `raw\x5fold.orders`"])
def test_unreadable_or_escaped_view_blocks(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch, definition: str | None
) -> None:
    warehouse, driver = pruning
    view = bigquery.Table("test.operator.reader")
    view.view_query = "SELECT * FROM `raw_old.orders`"
    driver.client.create_table(view)
    get_table = driver.client.get_table

    def metadata(*args: Any, **kwargs: Any) -> bigquery.Table:
        table = get_table(*args, **kwargs)
        if table.dataset_id == "operator" and table.table_id == "reader":
            resource = table.to_api_repr()
            # The emulator cannot model denied view text. Keep the SDK response shape.
            resource["view"] = {} if definition is None else {"query": definition}
            return bigquery.Table.from_api_repr(resource)
        return table

    monkeypatch.setattr(driver.client, "get_table", metadata)
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert plan.exclusions == (("prune_unresolved_dependent", "operator.reader"),)


@pytest.mark.parametrize("failure", ["lock", "transport", "dead_session"])
def test_interrupted_apply_always_has_durable_progress(
    pruning: Pruning,
    context: JobContext,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    warehouse, driver = pruning
    context._warehouse = warehouse
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    monkeypatch.setattr(prune, "plan_prune", lambda context: (plan,))
    query = driver.query
    drops = []

    def interrupt(sql: str, parameters: Any = ()) -> list[tuple[Any, ...]]:
        if sql.startswith("DROP") and len(drops) == 1 and failure == "transport":
            raise requests.ConnectionError("disconnected")
        result = query(sql, parameters)
        if sql.startswith("DROP"):
            drops.append(sql)
            if failure == "lock":
                context.connection.execute("SELECT pg_advisory_unlock_all()")
            elif failure == "dead_session":
                context.connection.close()
        return result

    monkeypatch.setattr(driver, "query", interrupt)
    if failure != "transport":
        with pytest.raises(WarehouseError, match=r"^prune_locks$"):
            prune.run(context)
    else:
        prune.run(context)
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        row = connection.execute(
            "SELECT status, detail FROM run_step WHERE run_id = %s "
            "AND name = 'prune outcome' ORDER BY id DESC LIMIT 1",
            (context.run_id,),
        ).fetchone()
    assert row is not None
    if failure == "dead_session":
        assert row[1]["remaining_statements"] == list(plan.statements)
        assert row[1]["failed_statement"] == plan.statements[0]
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
            assert take_build_lock(connection, 0)
            run_id = records.start_run(
                connection, job="noop", trigger="manual", git_sha=context.git_sha
            )
            warehouse.bind_run(connection, run_id)
            retry = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
            assert retry.exclusions == (("prune_retry_record", ENTRY.id),)
    else:
        assert row[1]["completed_statements"] == list(plan.statements[:1])
        assert row[1]["remaining_statements"] == list(plan.statements[1:])
    assert len(drops) == 1


def test_first_attempt_uses_warehouse_time_and_rejects_skew(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    query = driver.query
    observed = []

    def skewed_clock(sql: str, parameters: Any = ()) -> list[tuple[Any, ...]]:
        rows = query(sql, parameters)
        if sql == "SELECT CURRENT_TIMESTAMP()":
            observed.append(rows[0][0])
            return [(rows[0][0] - timedelta(days=1),)]
        return rows

    monkeypatch.setattr(driver, "query", skewed_clock)
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    with pytest.raises(WarehouseError, match=r"^prune_created_after_attempt$"):
        warehouse.apply_prune(plan)
    assert observed and isinstance(observed[0], datetime)
    assert len(driver.list_tables("raw_old")) == 2


@pytest.mark.parametrize("kind", ["table", "view"])
def test_replacement_after_replan_is_not_dropped(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    warehouse, driver = pruning

    def create_target() -> None:
        table = bigquery.Table("test.staging.a_target")
        if kind == "view":
            table.view_query = "SELECT 9 AS id"
        else:
            table.schema = [bigquery.SchemaField("id", "INT64")]
        driver.client.create_table(table)
        if kind == "table":
            assert driver.client.insert_rows_json(table, [{"id": 9}]) == []

    create_target()
    driver.query("CREATE TABLE `staging`.`z_first` (id INT64)")
    entry = DropEntry(
        "replacement",
        "review",
        (),
        (("staging", "z_first"), ("staging", "a_target")),
    )
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    assert len(plan.statements) == 2
    query = driver.query

    def replace_target(sql: str, parameters: Any = ()) -> list[tuple[Any, ...]]:
        rows = query(sql, parameters)
        if sql == plan.statements[0]:
            time.sleep(1.1)
            driver.client.delete_table("test.staging.a_target")
            create_target()
        return rows

    monkeypatch.setattr(driver, "query", replace_target)
    with pytest.raises(WarehouseError, match=r"^prune_created_after_attempt$"):
        warehouse.apply_prune(plan)
    assert driver.query("SELECT id FROM `staging`.`a_target`") == [(9,)]


def test_preview_does_not_count_as_an_attempt(
    pruning: Pruning, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    context._warehouse = warehouse
    monkeypatch.setattr(
        prune,
        "plan_prune",
        lambda context: (warehouse.plan_prune(ENTRY, EMPTY, frozenset()),),
    )
    context.args = {"dry_run": True}
    prune.run(context)
    assert len(driver.list_tables("raw_old")) == 2
    context.run_id = records.start_run(
        context.connection, job="noop", trigger="manual", git_sha=context.git_sha
    )
    warehouse.bind_run(context.connection, context.run_id)
    context.args = {}
    prune.run(context)
    assert driver.list_tables("raw_old") == ()


@pytest.mark.parametrize("state", ["full_dlt", "waiting_prune"])
def test_pre_drop_refusal_does_not_replace_progress(
    request: pytest.FixtureRequest,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    state: str,
) -> None:
    warehouse, driver = request.getfixturevalue(state)
    context._warehouse = warehouse
    before = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    first = context.connection.execute(
        "SELECT detail->>'first_attempt_at' FROM run_step WHERE detail ? 'state' "
        "ORDER BY id LIMIT 1"
    ).fetchone()
    monkeypatch.setattr(prune, "plan_prune", lambda context: (before,))
    driver.query("CREATE TABLE `raw_old`.`late` (id INT64)")
    prune.run(context)
    driver.client.delete_table("test.raw_old.late")
    retry = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert not retry.exclusions
    assert retry.statements == before.statements
    warehouse.apply_prune(retry)
    assert driver.list_tables("raw_old") == ()
    if first is not None:
        assert (
            context.connection.execute(
                "SELECT detail->>'first_attempt_at' FROM run_step "
                "WHERE detail ? 'state' "
                "ORDER BY id DESC LIMIT 1"
            ).fetchone()
            == first
        )


def test_manifest_refusal_does_not_start_an_attempt(
    pruning: Pruning, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    context._warehouse = warehouse
    write_drops(context.project.root, (ENTRY,))
    transform = context.project.root / "transform"
    transform.mkdir(exist_ok=True)
    (transform / "dbt_project.yml").write_text("name: prune_test\n")
    monkeypatch.setattr(prune, "build_run", lambda context: context.run_id)
    with monkeypatch.context() as patch:

        def unreadable(*args: Any, **kwargs: Any) -> Any:
            raise prune.artifacts.ArtifactError("unreadable manifest")

        patch.setattr(prune.artifacts, "read_run_manifest", unreadable)
        prune.run(context)
    assert len(driver.list_tables("raw_old")) == 2
    context.run_id = records.start_run(
        context.connection, job="noop", trigger="manual", git_sha=context.git_sha
    )
    warehouse.bind_run(context.connection, context.run_id)
    monkeypatch.setattr(
        prune.artifacts, "read_run_manifest", lambda *args, **kwargs: EMPTY
    )
    prune.run(context)
    assert driver.list_tables("raw_old") == ()


def test_crash_after_initial_record_resumes_without_a_drop(
    pruning: Pruning, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, driver = pruning
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    insert_step = records.insert_step
    with monkeypatch.context() as patch:

        def crash(*args: Any, **kwargs: Any) -> None:
            insert_step(*args, **kwargs)
            raise SystemExit("crash after the first durable record")

        patch.setattr(records, "insert_step", crash)
        with pytest.raises(SystemExit):
            warehouse.apply_prune(plan)
    assert len(driver.list_tables("raw_old")) == 2
    retry = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert not retry.exclusions and retry.statements == plan.statements
    warehouse.apply_prune(retry)
    assert driver.list_tables("raw_old") == ()


def test_forged_future_cutoff_cannot_authorize_a_replacement(
    waiting_prune: Pruning, context: JobContext
) -> None:
    warehouse, driver = waiting_prune
    before = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    time.sleep(1.1)
    driver.client.delete_table("test.raw_old._dlt_pipeline_state")
    driver.client.create_table(
        bigquery.Table(
            "test.raw_old._dlt_pipeline_state",
            schema=[bigquery.SchemaField("id", "INT64")],
        )
    )
    assert (
        driver.client.insert_rows_json("test.raw_old._dlt_pipeline_state", [{"id": 9}])
        == []
    )
    forged = "2099-01-01T00:00:00+00:00"
    context.connection.execute(
        "UPDATE run_step SET detail=detail || %s WHERE detail ? 'state'",
        (Jsonb({"first_attempt_at": forged}),),
    )
    retry = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert retry.exclusions == (("prune_future_cutoff", forged),)
    with pytest.raises(WarehouseRefusal) as caught:
        warehouse.apply_prune(before)
    assert caught.value.code == "prune_future_cutoff"
    assert caught.value.field == "run_step.detail.first_attempt_at"
    assert caught.value.value == forged and caught.value.suggestion
    assert driver.query("SELECT id FROM `raw_old`.`_dlt_pipeline_state`") == [(9,)]


@pytest.mark.parametrize("state", ["pruning", "waiting_prune"])
def test_clock_failure_is_coded_without_starting_an_attempt(
    request: pytest.FixtureRequest,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    state: str,
) -> None:
    warehouse, driver = request.getfixturevalue(state)
    context._warehouse = warehouse
    plan = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    tables = driver.list_tables("raw_old")
    checkpoints = context.connection.execute(
        "SELECT count(*) FROM run_step WHERE detail ? 'state'"
    ).fetchone()
    monkeypatch.setattr(prune, "plan_prune", lambda context: (plan,))
    failing = FailingDriver(
        driver, "query", 1, "SELECT CURRENT_TIMESTAMP", ServiceUnavailable("offline")
    )
    with monkeypatch.context() as patch:
        patch.setattr(warehouse, "_driver", lambda: failing)
        prune.run(context)
    assert driver.list_tables("raw_old") == tables
    assert (
        context.connection.execute(
            "SELECT count(*) FROM run_step WHERE detail ? 'state'"
        ).fetchone()
        == checkpoints
    )
    outcome = context.connection.execute(
        "SELECT detail FROM run_step WHERE name='prune outcome' "
        "ORDER BY id DESC LIMIT 1"
    ).fetchone()
    assert outcome[0]["exclusions"][0]["reason"] == "prune_time_unreadable"
    retry = warehouse.plan_prune(ENTRY, EMPTY, frozenset())
    assert not retry.exclusions
    warehouse.apply_prune(retry)
    assert driver.list_tables("raw_old") == ()
