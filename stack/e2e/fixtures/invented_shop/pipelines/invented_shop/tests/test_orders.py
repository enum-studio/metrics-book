"""Load invented rows twice to prove the declared schema and merge behavior."""

import runpy
from decimal import Decimal
from pathlib import Path

import dlt


def test_orders_schema_and_merge(tmp_path: Path) -> None:
    module = runpy.run_path(str(Path(__file__).parents[1] / "__init__.py"))
    pipeline = dlt.pipeline(
        pipeline_name="invented_shop_test",
        pipelines_dir=str(tmp_path / "pipelines"),
        destination=dlt.destinations.duckdb(str(tmp_path / "warehouse.duckdb")),
        dataset_name="raw_invented_shop",
    )
    pipeline.run(module["source"]())
    table = pipeline.default_schema.tables["orders"]
    assert table["write_disposition"] == "merge"
    assert table["columns"]["id"]["primary_key"]
    money = table["columns"]["total"]
    assert (money["data_type"], money["precision"], money["scale"]) == (
        "decimal",
        18,
        4,
    )
    assert not module["orders"]().incremental
    module["ROWS"][0]["total"] = Decimal("15.6789")
    pipeline.run(module["source"]())
    with pipeline.sql_client() as client:
        assert client.execute_sql("select count(*) from orders") == [(2,)]
        assert client.execute_sql(
            "select total from orders where id = %s", "ord_1"
        ) == [(Decimal("15.6789"),)]
