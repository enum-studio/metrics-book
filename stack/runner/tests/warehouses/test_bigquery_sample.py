"""Previews and profiles of a project that builds in BigQuery, up to what DuckDB makes
of the rows."""

from datetime import UTC, date, datetime, time
from decimal import Decimal
from typing import Any

import pytest
from bigquery_sample_support import SampledWarehouse, model
from bigquery_support import CONFIG, EmulatedWarehouse
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client, SchemaField

from metrics_book_runner.warehouses import bigquery_sample
from metrics_book_runner.warehouses.cloud_build import CloudBuildWarehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.model_preview import Sample

FIELDS = (
    {"name": "order_id", "type": "INTEGER"},
    {"name": "country", "type": "STRING"},
    {"name": "amount", "type": "NUMERIC"},
)


def orders(count: int) -> list[dict[str, Any]]:
    return [
        {"order_id": str(number), "country": "DK", "amount": "12.5"}
        for number in range(count)
    ]


@pytest.fixture
def cloud() -> SampledWarehouse:
    return SampledWarehouse()


@pytest.fixture
def both(
    cloud: SampledWarehouse, duckdb_warehouse: DuckdbWarehouse
) -> CloudBuildWarehouse:
    warehouse = CloudBuildWarehouse(CONFIG)
    warehouse.__dict__.update(build=cloud, serve=duckdb_warehouse)
    return warehouse


def test_a_stored_table_gets_a_preview_and_a_profile(
    cloud: SampledWarehouse, both: CloudBuildWarehouse
) -> None:
    cloud.cloud.store("staging", "stg_orders", FIELDS, orders(60))
    relation = model("country", "amount")
    took: dict[str, int] = {}
    previews = both.read_model_previews({"model": relation, "gone": model("x")}, took)
    assert previews == {"model": [["DK", "12.500000000"]] * 50}
    assert set(took) == {"model", "gone"}
    profile = both.profile_model(relation)
    assert profile is not None
    assert (profile["row_count"], profile["sampled"]) == (60, False)
    assert [column["name"] for column in profile["columns"]] == ["country", "amount"]
    assert [column["distinct_count"] for column in profile["columns"]] == [1, 1]


def test_a_profile_says_when_it_is_of_a_part(
    cloud: SampledWarehouse, both: CloudBuildWarehouse
) -> None:
    cloud.cloud.store("staging", "stg_orders", FIELDS, orders(10_001))
    profile = both.profile_model(model("order_id", "country"))
    assert profile is not None
    assert (profile["row_count"], profile["sampled"]) == (10_000, True)


def test_a_view_over_a_part_of_its_table_is_a_part(
    cloud: SampledWarehouse,
) -> None:
    sql = "select country from `test`.`raw_shop`.`orders`"
    cloud.cloud.store("raw_shop", "orders", FIELDS, orders(20))
    cloud.cloud.view("staging", "stg_orders", FIELDS[1:2], sql)
    cloud.cloud.columns, cloud.cloud.rows = [("country", "STRING")], [("DK",)] * 3
    whole = cloud.sample(model("country"), 20)
    part = cloud.sample(model("country"), 19)
    assert whole is not None and part is not None
    assert (whole.more, part.more) == (False, True)


def test_a_mart_comes_from_the_copy_that_is_served(
    cloud: SampledWarehouse, both: CloudBuildWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    mart = model("country", schema="marts", name="fct_orders")
    mart = type(mart)(**{**mart.__dict__, "mart": True})
    monkeypatch.setattr(
        DuckdbWarehouse, "read_model_previews", lambda *_: {"mart": [["DK"]]}
    )
    monkeypatch.setattr(DuckdbWarehouse, "profile_model", lambda *_: "profile")
    assert both.read_model_previews({"mart": mart}) == {"mart": [["DK"]]}
    assert str(both.profile_model(mart)) == "profile"
    assert cloud.cloud.requests == []


def test_every_type_reaches_duckdb_as_it_is(duckdb_warehouse: DuckdbWarehouse) -> None:
    values: list[tuple[str, object, str | None]] = [
        ("INTEGER", 7, "7"),
        ("FLOAT", 1.5, "1.5"),
        ("BOOLEAN", True, "true"),
        ("STRING", 'Ærø "x"', 'Ærø "x"'),
        ("BYTES", b"hi", "hi"),
        ("DATE", date(2026, 1, 2), "2026-01-02"),
        ("TIME", time(10, 0, 1), "10:00:01"),
        ("DATETIME", datetime(2026, 1, 2, 3), "2026-01-02 03:00:00"),
        ("TIMESTAMP", datetime(2026, 1, 2, 3, tzinfo=UTC), "2026-01-02 03:00:00+00"),
        ("NUMERIC", Decimal("2.50"), "2.500000000"),
        ("BIGNUMERIC", Decimal("2.5"), "2.5"),
        ("JSON", {"a": [1]}, '{"a": [1]}'),
        ("STRING", None, None),
    ]
    fields = [
        SchemaField(f"c{index}", kind) for index, (kind, _, _) in enumerate(values)
    ]
    fields.append(SchemaField("many", "STRING", mode="REPEATED"))
    rows, more = bigquery_sample.fitting(
        [[*(value for _, value, _ in values), ["a", "b"]]], fields, 5
    )
    assert not more
    sample = Sample(tuple(map(bigquery_sample.duckdb_type, fields)), rows, more)
    assert duckdb_warehouse.preview_samples({"all": sample}) == {
        "all": [[*(shown for _, _, shown in values), '["a", "b"]']]
    }


def test_wide_rows_stop_the_sample_early(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(bigquery_sample, "SAMPLE_BYTES", 1_000)
    taken = []

    def rows() -> Any:
        for number in range(100):
            taken.append(number)
            yield ("x" * 100,)

    kept, more = bigquery_sample.fitting(rows(), [SchemaField("c", "STRING")], 100)
    assert (len(kept), more, len(taken)) == (9, True, 10)


def test_the_functions_of_every_dataset_are_named(cloud: SampledWarehouse) -> None:
    for dataset in ("staging", "tools"):
        cloud.cloud.add_dataset(dataset, {}, [])
    cloud.cloud.routines = {"tools": ("Clean_Name",)}
    assert cloud.defined_functions() == frozenset({"clean_name"})


def test_bigquery_runs_a_view_over_the_rows_of_its_table(emulator: Client) -> None:
    """The rewritten SQL, by an engine that knows BigQuery's functions."""
    for dataset in ("raw_shop", "staging", "marts__sample"):
        emulator.create_dataset(dataset, timeout=10)
    emulator.query_and_wait(
        "create table raw_shop.orders as select 1 as order_id, 'dk' as country, "
        "numeric '2.5' as amount, date '2026-01-02' as ordered_on "
        "union all select 2, 'se', numeric '3', date '2026-01-03'"
    )
    emulator.query_and_wait(
        "create view staging.stg_orders as with source as "
        "(select * from `test`.`raw_shop`.`orders`) "
        "select order_id, upper(country) as country, amount, ordered_on from source"
    )
    sample = bigquery_sample.read_sample(
        EmulatedWarehouse(CONFIG, emulator)._driver(),
        "test",
        model("order_id", "country", "amount", "ordered_on"),
        10,
        source_rows=10,
        allowed_bytes=None,
        home=bigquery_sample.Home("marts__sample", "EU"),
    )
    assert sample is not None
    assert list(emulator.list_tables("marts__sample")) == []
    assert not sample.more
    assert sorted(sample.rows) == [
        ["1", "DK", "2.5", "2026-01-02"],
        ["2", "SE", "3", "2026-01-03"],
    ]
