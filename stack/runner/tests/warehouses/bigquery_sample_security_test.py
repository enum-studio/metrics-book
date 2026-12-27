"""A preview or a profile of a BigQuery project runs no query, asks only for approved
columns, and says nothing of a value in an error."""

import pytest
from bigquery_sample_support import SampledWarehouse, model
from bigquery_support import CONFIG

from metrics_book_runner.warehouses.cloud_build import CloudBuildWarehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

ORDERS: tuple[dict[str, object], ...] = (
    {"name": "order_id", "type": "INTEGER"},
    {"name": "email", "type": "STRING"},
    {"name": "amount", "type": "NUMERIC"},
)
ROWS = [
    {"order_id": str(number), "email": f"p{number}@example.com", "amount": "1.5"}
    for number in range(20)
]


@pytest.fixture
def warehouse() -> SampledWarehouse:
    made = SampledWarehouse()
    made.cloud.store("staging", "stg_orders", ORDERS, ROWS)
    return made


def test_a_stored_table_is_read_without_a_query(warehouse: SampledWarehouse) -> None:
    sample = warehouse.sample(model("amount", "order_id"), 10)
    assert sample is not None
    assert sample.rows[0] == ["1.5", "0"]
    assert (len(sample.rows), sample.more) == (10, True)
    # Nothing is submitted at all, so nothing can be billed.
    assert warehouse.cloud.writes() == []
    # The private column is never asked for.
    (listed,) = warehouse.cloud.listed
    assert set(listed["selectedFields"][0].split(",")) == {"order_id", "amount"}


@pytest.mark.parametrize("raw", [True, False])
def test_a_view_is_never_run(
    warehouse: SampledWarehouse, duckdb_warehouse: DuckdbWarehouse, raw: bool
) -> None:
    """BigQuery would read its table whole, and its SQL could name any column."""
    both = CloudBuildWarehouse(CONFIG)
    both.__dict__.update(build=warehouse, serve=duckdb_warehouse)
    schema = "raw_shop" if raw else "staging"
    sql = "select order_id from `test`.`staging`.`stg_orders`"
    warehouse.cloud.view(schema, "seen", ORDERS[:1], sql)
    relation = model("order_id", schema=schema, name="seen", raw=raw)
    assert both.profile_model(relation) is None
    assert both.read_model_previews({"model": relation}) == {}
    assert warehouse.cloud.writes() == []
    assert warehouse.cloud.listed == []


@pytest.mark.parametrize(
    "guarded",
    [
        # Its field can be hidden where the column itself is not.
        {"type": "RECORD", "fields": [{"name": "email", "type": "STRING"}]},
        {
            "type": "RECORD",
            "mode": "REPEATED",
            "fields": [{"name": "email", "type": "STRING"}],
        },
        {"type": "STRING", "policyTags": {"names": ["projects/p/taxonomies/1"]}},
        {"type": "STRING", "dataPolicies": [{"name": "projects/p/dataPolicies/1"}]},
    ],
)
def test_a_struct_or_a_column_that_bigquery_guards_is_not_shown(
    warehouse: SampledWarehouse, guarded: dict[str, object]
) -> None:
    fields = [ORDERS[0], {"name": "contact", **guarded}]
    warehouse.cloud.store("staging", "stg_orders", fields, ROWS)
    assert warehouse.sample(model("order_id", "contact"), 10) is None
    assert warehouse.cloud.listed == []


def test_a_refused_read_gives_no_sample_and_no_message(
    warehouse: SampledWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refused(*args: object, **kwargs: object) -> None:
        raise ValueError("p7@example.com is no number")

    monkeypatch.setattr(warehouse.driver, "first_rows", refused)
    assert warehouse.sample(model("order_id"), 10) is None
    assert warehouse.samples({"model": model("order_id")}, 10, {}) == {}
