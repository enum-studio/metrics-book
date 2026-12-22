import uuid
from typing import Any

import psycopg
import pytest
from bigquery_support import (
    CONFIG,
    OWNER_EMAIL,
    EffectDriver,
    EmulatedWarehouse,
    FailingDriver,
    build,
    manifest,
)
from bigquery_support import emulator as emulator
from google.api_core.client_options import ClientOptions
from google.api_core.exceptions import GoogleAPIError
from google.auth.credentials import AnonymousCredentials
from google.cloud.bigquery import Client, SchemaField, Table
from requests import PreparedRequest, Response
from requests.adapters import HTTPAdapter
from testkit.postgres import Database
from warehouses_support import recorded_run

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.warehouses import (
    SwitchOutcomeUnknownError,
    WarehouseError,
    WarehouseRefusal,
    cloud_sql,
)
from metrics_book_runner.warehouses.bigquery import (
    OWNER_VARIABLE,
    READER_VARIABLE,
    GoogleBigQueryDriver,
)
from metrics_book_runner.warehouses.run_schemas import replay_publications, run_schema


@pytest.fixture
def served(emulator: Client, context: JobContext) -> EmulatedWarehouse:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    return warehouse


def test_publish_replaces_the_readers_marts(served: EmulatedWarehouse) -> None:
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    build(served, a, 1, "fct", "extra")
    served.publish(a, export_models=(), manifest=manifest("fct", "extra"))
    build(served, b, 2, "fct")
    served.publish(b, export_models=(), manifest=manifest("fct"))
    reader = served._driver(READER_VARIABLE)
    assert reader.query(cloud_sql.bigquery_read("marts", "fct")) == [(2,)]
    assert served.current_run() == b
    assert sorted(table.name for table in reader.list_tables("marts")) == [
        "_MB_SERVED_RUN",
        "fct",
    ]


def test_foreign_marts_is_untouched(served: EmulatedWarehouse) -> None:
    driver = served._driver(OWNER_VARIABLE)
    driver.create_dataset("marts", "EU", {})
    served.client.create_table(
        Table("test.marts.foreign", schema=[SchemaField("value", "INT64")])
    )
    run_id = str(uuid.uuid4())
    build(served, run_id, 1, "fct")
    with pytest.raises(WarehouseRefusal) as caught:
        served.publish(run_id, export_models=(), manifest=manifest("fct"))
    assert caught.value.code == "publish_foreign_marts"
    assert caught.value.field == "warehouse.settings.project"
    assert caught.value.value == "test"
    assert caught.value.rule and caught.value.suggestion
    assert driver.dataset_labels("marts") == {}
    assert [table.name for table in driver.list_tables("marts")] == ["foreign"]


@pytest.mark.parametrize("shape", ["no_marts", "mismatch", "empty_disagrees"])
def test_publish_checks_built_marts(served: EmulatedWarehouse, shape: str) -> None:
    run_id = str(uuid.uuid4())
    build(served, run_id, 1, *(() if shape == "no_marts" else ("fct",)))
    message = {
        "no_marts": "publish_no_marts",
        "mismatch": "publish_marts_mismatch",
        "empty_disagrees": "empty manifest disagrees with built marts",
    }[shape]
    with pytest.raises(WarehouseRefusal, match=message) as caught:
        served.publish(
            run_id,
            export_models=(),
            empty=shape == "empty_disagrees",
            manifest=manifest("missing"),
        )
    assert caught.value.field and caught.value.rule and caught.value.suggestion
    assert caught.value.value is not None
    assert served.current_run() is None


def test_empty_retention_and_rollback(
    served: EmulatedWarehouse, context: JobContext
) -> None:
    runs = [recorded_run(context) for _ in range(6)]
    build(served, runs[0], 1, "fct")
    publish_built(context, runs[0], empty=False, manifest=manifest("fct"))
    for run_id in runs[1:]:
        publish_built(context, run_id, empty=True, manifest={})
    driver = served._driver(OWNER_VARIABLE)
    assert [table.name for table in driver.list_tables("marts")] == ["_MB_SERVED_RUN"]
    assert {name for name in driver.list_datasets() if name.startswith("marts__")} == {
        run_schema(run) for run in (runs[0], *runs[-3:])
    }
    assert [run.run_id for run in replay_publications(context.connection)] == list(
        reversed(runs)
    )
    assert served.rollback_target() == (runs[-1], runs[0])
    assert served.rollback() == runs[0]
    assert driver.query(cloud_sql.bigquery_read("marts", "fct")) == [(1,)]


@pytest.mark.parametrize("repair", ["publish", "rollback"])
@pytest.mark.parametrize("boundary", ["mid_flip", "before_marker", "after_marker"])
@pytest.mark.parametrize("operation", ["publish", "rollback"])
def test_crash_is_repaired(
    served: EmulatedWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    repair: str,
    boundary: str,
    operation: str,
) -> None:
    a, b, c, d = [recorded_run(context) for _ in range(4)]
    for run_id, value in ((a, 1), (b, 2), (c, 3)):
        build(served, run_id, value, "fct", "dim")
        publish_built(context, run_id, empty=False, manifest=manifest("fct", "dim"))
    build(served, d, 4, "fct", "dim")
    driver = served._driver(OWNER_VARIABLE)
    prefix, count = (
        ("create or replace view", 2)
        if boundary == "mid_flip"
        else ("update `marts`.`_MB_SERVED_RUN`", 1)
    )

    def crashed() -> None:
        raise RuntimeError("injected crash")

    failing = (
        EffectDriver(driver, prefix, crashed)
        if boundary == "after_marker"
        else FailingDriver(driver, "query", count, prefix)
    )
    with monkeypatch.context() as crash:
        crash.setattr(served, "_driver", lambda variable: failing)
        # Past the first view the switch's outcome is unknown, whatever failed.
        with pytest.raises(
            SwitchOutcomeUnknownError, match=r"^switch_outcome_unknown: RuntimeError$"
        ) as raised:
            if operation == "publish":
                served.publish(d, export_models=(), manifest=manifest("fct", "dim"))
            else:
                served.rollback(expected=(c, b))
        assert str(raised.value.__cause__) == "injected crash"
    actual = (d if operation == "publish" else b) if boundary == "after_marker" else c
    assert served.current_run() == actual
    values = sorted(
        driver.query(cloud_sql.bigquery_read("marts", name))[0][0]
        for name in ("fct", "dim")
    )
    assert (
        values == ([3, 4] if operation == "publish" else [2, 3])
        if boundary == "mid_flip"
        else values == ([4, 4] if operation == "publish" else [2, 2])
    )
    if repair == "publish":
        publish_built(context, d, empty=False, manifest=manifest("fct", "dim"))
        target, value = d, 4
    else:
        target = served.rollback(expected=(c, b) if operation == "rollback" else None)
        value = {a: 1, b: 2, c: 3}[target]
    assert served.current_run() == target
    for name in ("fct", "dim"):
        assert driver.query(cloud_sql.bigquery_read("marts", name)) == [(value,)]


def test_failed_dataset_delete_is_logged_and_retried(
    served: EmulatedWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    orphan = str(uuid.uuid4())
    current, empty = [recorded_run(context) for _ in range(2)]
    build(served, orphan, 1, "fct")
    build(served, current, 2, "fct")
    driver = served._driver(OWNER_VARIABLE)
    failing = FailingDriver(
        driver, "delete_dataset", 1, failure=GoogleAPIError("injected delete failure")
    )
    with monkeypatch.context() as failure:
        failure.setattr(served, "_driver", lambda variable: failing)
        publish_built(context, current, empty=False, manifest=manifest("fct"))
    assert served.current_run() == current
    assert driver.dataset_exists(run_schema(orphan))
    assert "retention" in caplog.text
    assert run_schema(orphan) in caplog.text
    assert context.connection.execute(
        "select name,status from run_step "
        "where name in ('publish','retention') order by id"
    ).fetchall() == [("publish", "passed"), ("retention", "failed")]
    publish_built(context, empty, empty=True, manifest={})
    assert not driver.dataset_exists(run_schema(orphan))
    assert served.current_run() == empty


@pytest.mark.parametrize(
    "method",
    [
        "dataset_exists",
        "dataset_labels",
        "dataset_owned",
        "delete_dataset",
        "list_tables",
        "list_models",
        "list_routines",
        "create_dataset",
        "authorize_dataset",
        "grant_reader",
    ],
)
def test_driver_refuses_qualified_dataset_names(method: str) -> None:
    class RefuseHTTP(HTTPAdapter):
        def send(self, request: PreparedRequest, *args: Any, **kwargs: Any) -> Response:
            pytest.fail("qualified dataset refusal must not make an HTTP request")

    client = Client(
        project="test",
        credentials=AnonymousCredentials(),
        client_options=ClientOptions(api_endpoint="http://127.0.0.1:1"),
    )
    client._http.mount("http://", RefuseHTTP())
    driver = GoogleBigQueryDriver(
        client,
        maximum_bytes_billed=123456,
        owner_email=OWNER_EMAIL,
        job_timeout_seconds=2,
    )
    extra = {
        "create_dataset": ("EU", {}),
        "authorize_dataset": ("marts",),
        "grant_reader": ("reader@test",),
    }.get(method, ())
    with client, pytest.raises(WarehouseRefusal, match="warehouse_unsafe_name"):
        getattr(driver, method)("other_project.dataset", *extra)


def test_export_models_serve_the_same_marts_and_copy_nothing(
    served: EmulatedWarehouse,
) -> None:
    run = str(uuid.uuid4())
    build(served, run, 1, "fct", "extra")
    served.publish(
        run, manifest=manifest("fct", "extra"), export_models={"fct", "extra"}
    )
    reader = served._driver(READER_VARIABLE)
    assert reader.query(cloud_sql.bigquery_read("marts", "fct")) == [(1,)]
    assert sorted(table.name for table in reader.list_tables("marts")) == [
        "_MB_SERVED_RUN",
        "extra",
        "fct",
    ]
    assert sorted(table.name for table in reader.list_tables(run_schema(run))) == [
        "extra",
        "fct",
    ]


@pytest.mark.parametrize("failure", ["lock_between_views_and_marker", "view_timed_out"])
def test_a_switch_that_fails_after_its_first_view_keeps_the_publish_intent(
    served: EmulatedWarehouse,
    context: JobContext,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    """The views move one by one and the marker last. Past the first view the
    marker can still name the old run while a view serves the new one, so the
    intent of the new run stays pending: data exits mask by both runs' tags."""
    old, new = recorded_run(context), recorded_run(context)
    build(served, old, 1, "fct", "dim")
    publish_built(context, old, empty=False, manifest=manifest("fct", "dim"))
    build(served, new, 2, "fct", "dim")
    driver = served._driver(OWNER_VARIABLE)
    failing: Any
    if failure == "lock_between_views_and_marker":
        viewed: list[bool] = []
        failing = EffectDriver(
            driver, "create or replace view", lambda: viewed.append(True)
        )
        locks = served._locks

        def lose_locks() -> None:
            if viewed:
                raise WarehouseError("prune_locks")
            locks()

        monkeypatch.setattr(served, "_locks", lose_locks)
    else:
        failing = FailingDriver(
            driver,
            "query",
            2,
            "create or replace view",
            failure=WarehouseRefusal(
                "warehouse_query_timeout",
                field="warehouse.settings.job_timeout_seconds",
                value=300,
                rule="The warehouse query exceeded its deadline.",
                suggestion="Narrow the query or raise job_timeout_seconds.",
            ),
        )
    with monkeypatch.context() as crash:
        crash.setattr(served, "_driver", lambda variable: failing)
        with pytest.raises(SwitchOutcomeUnknownError):
            publish_built(context, new, empty=False, manifest=manifest("fct", "dim"))
    # The marker still names the old run, while a view already serves the new.
    assert served.current_run() == old
    assert [(2,)] in [
        driver.query(cloud_sql.bigquery_read("marts", name)) for name in ("fct", "dim")
    ]
    with psycopg.connect(database.url("migrator")) as db:
        assert db.execute(
            "select count(*) from publish_intent where run_id::text = %s", (new,)
        ).fetchone() == (1,)
