import uuid

import pytest
from bigquery_support import CONFIG, EmulatedWarehouse, build, manifest
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client
from snowflake_support import SETTINGS
from warehouses_support import recorded_run

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.warehouses import (
    SwitchOutcomeUnknownError,
    WarehouseRefusal,
    cloud_sql,
)
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE, BigQueryWarehouse
from metrics_book_runner.warehouses.run_schemas import (
    ReplayPublication,
    replay_publications,
    run_schema,
)
from metrics_book_runner.warehouses.snowflake import SnowflakeWarehouse


@pytest.mark.parametrize("kind", ["bigquery", "snowflake"])
def test_cloud_publish_cannot_silently_miss_replay(kind: str) -> None:
    warehouse = (
        BigQueryWarehouse(CONFIG)
        if kind == "bigquery"
        else SnowflakeWarehouse(**SETTINGS)
    )
    assert isinstance(warehouse, ReplayPublication)


def test_publish_job_reconciles_then_retains(
    context: JobContext, emulator: Client
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    values = [recorded_run(context) for _ in range(4)]
    a, b, c, d = values
    orphan = str(uuid.uuid4())
    build(warehouse, orphan, 0, "fct")
    for value, run in enumerate(values[:3]):
        build(warehouse, run, value, "fct")
        publish_built(context, run, empty=False, manifest=manifest("fct"))
    assert warehouse.rollback(expected=(c, b)) == b
    build(warehouse, d, 4, "fct")
    publish_built(context, d, empty=False, manifest=manifest("fct"))
    assert [run.run_id for run in replay_publications(context.connection)] == [d, b, a]
    assert warehouse.rollback_target() == (d, b)
    assert not warehouse._driver(OWNER_VARIABLE).dataset_exists(run_schema(orphan))
    assert context.connection.execute(
        "select kind,detail->>'run_id' from run_step where detail->>'reconciled'='true'"
    ).fetchall() == [("rollback", b)]
    assert (
        context.connection.execute(
            "select status from run_step where name='retention' order by id"
        ).fetchall()
        == [("passed",)] * 4
    )


@pytest.mark.parametrize(
    "value", [None, "", "garbage", "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE"]
)
def test_marker_requires_one_canonical_uuid(
    emulator: Client, value: str | None
) -> None:
    from google.cloud.bigquery import ScalarQueryParameter

    warehouse = EmulatedWarehouse(CONFIG, emulator)
    run = str(uuid.uuid4())
    build(warehouse, run, 1, "fct")
    warehouse.publish(run, export_models=(), manifest=manifest("fct"))
    warehouse._driver(OWNER_VARIABLE).query(
        "update `marts`.`_MB_SERVED_RUN` set RUN_ID = @run_id where true",
        [ScalarQueryParameter("run_id", "STRING", value)],
    )
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        warehouse.current_run()


def test_job_manifest_refusal_has_coded_fields(context: JobContext) -> None:
    with pytest.raises(WarehouseRefusal) as caught:
        publish_built(context, context.run_id, empty=False, manifest={})
    assert caught.value.code == "publish_manifest_invalid"
    assert caught.value.field == "manifest.nodes.alias"
    assert caught.value.value is None
    assert caught.value.rule and caught.value.suggestion


@pytest.mark.parametrize("count", [0, 2])
def test_marker_requires_exactly_one_row(emulator: Client, count: int) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    run = str(uuid.uuid4())
    build(warehouse, run, 1, "fct")
    warehouse.publish(run, export_models=(), manifest=manifest("fct"))
    if count == 0:
        warehouse._driver(OWNER_VARIABLE).query(
            "delete from `marts`.`_MB_SERVED_RUN` where true"
        )
    else:
        assert (
            emulator.insert_rows_json("test.marts._MB_SERVED_RUN", [{"RUN_ID": run}])
            == []
        )
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        warehouse.current_run()


def test_first_flip_crash_is_replaced_without_a_marker(
    emulator: Client, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    from bigquery_support import FailingDriver

    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    a, b = str(uuid.uuid4()), recorded_run(context)
    build(warehouse, a, 1, "fct", "dim")
    driver = warehouse._driver(OWNER_VARIABLE)
    failure = FailingDriver(driver, "query", 2, "create or replace view")
    with monkeypatch.context() as patch:
        patch.setattr(warehouse, "_driver", lambda variable: failure)
        # Past the first view the switch's outcome is unknown.
        with pytest.raises(
            SwitchOutcomeUnknownError, match=r"^switch_outcome_unknown: RuntimeError$"
        ) as raised:
            warehouse.publish(a, export_models=(), manifest=manifest("fct", "dim"))
    assert str(raised.value.__cause__) == "injected crash"
    assert warehouse.current_run() is None
    build(warehouse, b, 2, "fct", "dim")
    publish_built(context, b, empty=False, manifest=manifest("fct", "dim"))
    assert warehouse.current_run() == b
    for name in ("fct", "dim"):
        assert driver.query(cloud_sql.bigquery_read("marts", name)) == [(2,)]
