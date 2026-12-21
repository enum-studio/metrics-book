from pathlib import Path

import dlt
import pytest
from sample_data_support import END_DATE

# Money columns from docs/design/sample_data.md.
MONEY = {
    "variants": ("price", "unit_cost"),
    "orders": (
        "subtotal_price",
        "total_discounts",
        "total_shipping_price",
        "total_tax",
        "total_price",
        "transaction_fee",
    ),
    "order_lines": ("original_unit_price", "unit_price", "total_discount"),
    "refunds": ("shipping_refund_amount",),
    "returns": ("return_shipping_cost", "handling_cost"),
    "fulfillments": ("shipping_cost", "packaging_cost"),
    "ad_spend": ("spend", "platform_conversion_value"),
    "inventory_snapshots": ("unit_cost",),
    "stock_receipts": ("unit_cost",),
    "budget": ("value",),
}
# The columns and resources the redesigned template added, with their types.
ADDED = {
    ("orders", "location_id"): "VARCHAR",
    ("orders", "shipping_city"): "VARCHAR",
    ("orders", "shipping_latitude"): "DOUBLE",
    ("orders", "shipping_longitude"): "DOUBLE",
    ("returns", "resolution"): "VARCHAR",
    ("ad_spend", "platform_conversions"): "BIGINT",
    ("web_sessions", "sessions_with_purchase"): "BIGINT",
    ("web_sessions", "engaged_sessions"): "BIGINT",
    ("complaints", "first_response_at"): "TIMESTAMP WITH TIME ZONE",
    ("store_visits", "date"): "DATE",
    ("store_visits", "location_id"): "VARCHAR",
    ("store_visits", "visits"): "BIGINT",
    ("budget", "month_start_date"): "DATE",
    ("budget", "metric"): "VARCHAR",
}
RESOURCES = {
    "customers",
    "products",
    "variants",
    "orders",
    "order_lines",
    "refunds",
    "returns",
    "fulfillments",
    "ad_spend",
    "web_sessions",
    "inventory_snapshots",
    "stock_receipts",
    "complaints",
    "store_visits",
    "budget",
}


@pytest.mark.parametrize("end_date", [None, "2026-11-08", "2026-11-10"])
def test_small_run_materializes_complaints_even_without_rows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, end_date: str | None
) -> None:
    from sample_ecommerce import source

    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    data = source(seed=42, scale=0.001, end_date=end_date)
    expected = len(list(data.resources["complaints"]))
    if end_date == "2026-11-10":
        assert expected == 0
    pipeline = dlt.pipeline(
        pipeline_name="sample_ecommerce",
        destination="duckdb",
        dataset_name="raw_sample_ecommerce",
        pipelines_dir=str(tmp_path / "pipelines"),
    )
    pipeline.run(
        source(seed=42, scale=0.001, end_date=end_date).with_resources("complaints"),
        loader_file_format="jsonl",
    )
    with pipeline.sql_client() as client:
        columns = client.execute_sql(
            "select column_name, data_type from information_schema.columns "
            "where table_schema = 'raw_sample_ecommerce' and table_name = 'complaints'"
        )
        assert columns is not None
        column_types = {column: data_type for column, data_type in columns}
        assert (
            column_types.items()
            >= {
                "complaint_id": "VARCHAR",
                "order_id": "VARCHAR",
                "category": "VARCHAR",
                "contact_channel": "VARCHAR",
                "created_at": "TIMESTAMP WITH TIME ZONE",
                "first_response_at": "TIMESTAMP WITH TIME ZONE",
                "resolved_at": "TIMESTAMP WITH TIME ZONE",
            }.items()
        )
        assert client.execute_sql("select count(*) from complaints") == [(expected,)]
        assert client.execute_sql(
            "select is_nullable from information_schema.columns "
            "where table_schema = 'raw_sample_ecommerce' "
            "and table_name = 'complaints' and column_name = 'complaint_id'"
        ) == [("NO",)]


def test_a_pipeline_loads_every_table_into_raw_sample_ecommerce(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from sample_ecommerce import source

    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    pipeline = dlt.pipeline(
        pipeline_name="sample_ecommerce",
        destination="duckdb",
        dataset_name="raw_sample_ecommerce",
        pipelines_dir=str(tmp_path / "pipelines"),
    )
    data = source(seed=42, scale=0.05, end_date=END_DATE.isoformat())
    expected_orders = len(list(data.resources["orders"]))
    pipeline.run(source(seed=42, scale=0.05, end_date=END_DATE.isoformat()))
    with pipeline.sql_client() as client:
        columns = client.execute_sql(
            "select table_name, column_name, data_type"
            " from information_schema.columns"
            " where table_schema = 'raw_sample_ecommerce'"
        )
        assert columns is not None
        types = {(table, column): data_type for table, column, data_type in columns}
        counts = client.execute_sql("select count(*) from orders")
        assert counts is not None
        (orders,) = counts[0]
    tables = {table for table, _ in types}
    # Lists inside a row stay JSON on the row; dlt makes no child table.
    assert tables >= RESOURCES
    assert not [table for table in tables if "__" in table]
    assert types["orders", "discount_codes"] == "JSON"
    assert types["refunds", "refund_lines"] == "JSON"
    for table, columns in MONEY.items():
        for column in columns:
            assert types[table, column] == "DECIMAL(18,4)", (table, column)
    for field, data_type in ADDED.items():
        assert types.get(field) == data_type, field
    assert types["orders", "created_at"] == "TIMESTAMP WITH TIME ZONE"
    assert types["inventory_snapshots", "snapshot_date"] == "DATE"
    assert orders == expected_orders


def test_a_load_on_the_next_day_holds_only_that_days_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A daily chain moves end_date by a day. Each table then holds exactly the
    newest run's rows: none of the earlier history stays behind, even where the
    earlier run merged, as the sample did before it replaced."""
    from sample_ecommerce import source

    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")
    pipeline = dlt.pipeline(
        pipeline_name="sample_ecommerce",
        destination="duckdb",
        dataset_name="raw_sample_ecommerce",
        pipelines_dir=str(tmp_path / "pipelines"),
    )
    first, second = "2026-10-24", "2026-10-25"
    merged = source(seed=42, scale=0.01, end_date=first)
    for resource in merged.resources.values():
        resource.apply_hints(write_disposition="merge")
    pipeline.run(merged)
    pipeline.run(source(seed=42, scale=0.01, end_date=second))
    expected = {
        name: len(list(resource))
        for name, resource in source(
            seed=42, scale=0.01, end_date=second
        ).resources.items()
    }
    with pipeline.sql_client() as client:
        for name, count in expected.items():
            assert client.execute_sql(f"select count(*) from {name}") == [(count,)], (
                name
            )
        dates = {
            row[0]
            for row in client.execute_sql("select distinct date from web_sessions")
            or []
        }

    def days(end_date: str) -> set[object]:
        rows = source(seed=42, scale=0.01, end_date=end_date).resources["web_sessions"]
        return {row["date"] for row in rows}

    # The first run held a day the second does not, so a merge would have
    # left it behind; the replace load holds the second run's days only.
    assert days(first) - days(second)
    assert dates == days(second)
