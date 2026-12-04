import pytest
from bigquery_support import CONFIG, EmulatedWarehouse, build, manifest
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client
from warehouses_support import recorded_run

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.warehouses import WarehouseRefusal, cloud_sql
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE
from metrics_book_runner.warehouses.run_schemas import run_schema


@pytest.mark.parametrize("unsafe", ["extra_view", "rollback_mart"])
def test_switch_checks_every_name_before_flipping(
    context: JobContext, emulator: Client, unsafe: str
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    a, b, c = [recorded_run(context) for _ in range(3)]
    build(warehouse, a, 1, "fct", "Bad")
    publish_built(context, a, empty=False, manifest=manifest("fct"))
    build(warehouse, b, 2, "fct")
    publish_built(context, b, empty=False, manifest=manifest("fct"))
    driver = warehouse._driver(OWNER_VARIABLE)
    if unsafe == "extra_view":
        driver.query("create view `marts`.`Planted` as select 9 as value")
        build(warehouse, c, 3, "fct")
    else:
        # The shared replay reads recorded marts, not today's manifest validator.
        from psycopg.types.json import Jsonb

        context.connection.execute(
            "update run_step set detail=%s "
            "where kind='publish' and detail->>'run_id'=%s",
            (Jsonb({"run_id": a, "marts": ["fct", "Bad"], "empty": False}), a),
        )
    with pytest.raises(WarehouseRefusal) as caught:
        if unsafe == "extra_view":
            warehouse.publish(c, export_models=(), manifest=manifest("fct"))
        else:
            warehouse.rollback(expected=(b, a))
    assert caught.value.code == "warehouse_unsafe_name"
    assert caught.value.value == ("Planted" if unsafe == "extra_view" else "Bad")
    assert warehouse.current_run() == b
    assert driver.query(cloud_sql.bigquery_read("marts", "fct")) == [(2,)]
    assert {t.name for t in driver.list_tables("marts")} == {
        "_MB_SERVED_RUN",
        "fct",
        *(["Planted"] if unsafe == "extra_view" else []),
    }
    assert driver.dataset_exists(run_schema(b))
