import json
from pathlib import Path
from uuid import UUID, uuid4

import psycopg
import pytest
from warehouses_support import PUBLISH_MANIFEST, orders_manifest, write_postgres_run

from metrics_book_runner.warehouses.postgres import PostgresWarehouse


@pytest.mark.parametrize("text_type", ["varchar", "string", "STRING"])
def test_unpublished_catalog_serves_empty_contracts_and_then_a_real_publish(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    text_type: str,
) -> None:
    assert postgres_warehouse.url is not None
    assert postgres_warehouse.reader_url is not None
    target = tmp_path / "transform/target"
    target.mkdir(parents=True)
    manifest = orders_manifest(target / "manifest.json")
    document = json.loads(manifest.read_text())
    document["nodes"]["model.acme.fct_orders"]["config"]["materialized"] = "table"
    document["nodes"]["model.acme.fct_orders"]["columns"]["order_id"]["data_type"] = (
        text_type
    )
    manifest.write_text(json.dumps(document))
    monkeypatch.setenv("PROJECT_ROOT", str(tmp_path))
    postgres_warehouse.create_unpublished_views(manifest)
    with psycopg.connect(postgres_warehouse.reader_url) as connection:
        assert (
            connection.execute("select order_id from marts.fct_orders").fetchall() == []
        )
        assert connection.execute(
            "select data_type from information_schema.columns "
            "where table_schema = 'marts' and table_name = 'fct_orders' "
            "and column_name = 'order_id'"
        ).fetchone() == ("character varying" if text_type == "varchar" else "text",)
    environment = postgres_warehouse.dbt_catalog_environment()
    assert environment["MB_RUN_ID"] == str(UUID(int=0))
    assert postgres_warehouse.current_run() is None
    with psycopg.connect(postgres_warehouse.reader_url) as connection:
        assert (
            connection.execute("select net_sales from marts.fct_orders").fetchall()
            == []
        )
    postgres_warehouse.create_unpublished_views(manifest)
    assert postgres_warehouse.dbt_catalog_environment()["MB_RUN_ID"] == str(UUID(int=0))
    run = str(uuid4())
    write_postgres_run(postgres_warehouse.url, run, 17)
    postgres_warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert postgres_warehouse.dbt_catalog_environment()["MB_RUN_ID"] == run
    with psycopg.connect(postgres_warehouse.reader_url) as connection:
        assert connection.execute(
            "select net_sales from marts.fct_orders"
        ).fetchall() == [(17,)]
