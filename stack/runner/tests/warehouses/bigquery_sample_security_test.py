"""A preview or a profile of a BigQuery project bills no scan nobody allowed, asks only
for approved columns, and says nothing of a value in an error."""

import time

import pytest
from bigquery_sample_support import RUN, SampledWarehouse, model
from bigquery_support import CONFIG

from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import WarehouseError, cloud_sql
from metrics_book_runner.warehouses.bigquery import BigQueryWarehouse
from metrics_book_runner.warehouses.run_schemas import run_schema

ORDERS = (
    {"name": "order_id", "type": "INTEGER"},
    {"name": "email", "type": "STRING"},
    {"name": "amount", "type": "NUMERIC"},
)
ROWS = [
    {"order_id": str(number), "email": f"p{number}@example.com", "amount": "1.5"}
    for number in range(20)
]
ORDER_ID = ({"name": "order_id", "type": "INTEGER"},)
SOURCE = "`test`.`raw_shop`.`orders`"
MIB = 1024**2


@pytest.fixture
def warehouse() -> SampledWarehouse:
    made = SampledWarehouse()
    made.cloud.store("raw_shop", "orders", ORDERS, ROWS)
    return made


def add_view(warehouse: SampledWarehouse, sql: str) -> None:
    warehouse.cloud.view("staging", "stg_orders", ORDER_ID, sql)


def test_a_stored_table_is_read_without_a_query(warehouse: SampledWarehouse) -> None:
    warehouse.cloud.store("staging", "stg_orders", ORDERS, ROWS)
    sample = warehouse.sample(model("amount", "order_id"), 10)
    assert sample is not None
    assert sample.rows[0] == ["1.5", "0"]
    assert (len(sample.rows), sample.more) == (10, True)
    # Nothing is submitted at all, so nothing can be billed.
    assert warehouse.cloud.writes() == []
    # The private column is never asked for.
    (listed,) = warehouse.cloud.listed
    assert set(listed["selectedFields"][0].split(",")) == {"order_id", "amount"}


def test_a_view_of_one_table_runs_over_a_table_that_is_gone_after_it(
    warehouse: SampledWarehouse,
) -> None:
    add_view(warehouse, f"select order_id from {SOURCE} where amount > 0")
    warehouse.cloud.columns = [("order_id", "INTEGER")]
    warehouse.cloud.rows = [("1",), ("2",)]
    sample = warehouse.sample(model("order_id"), 10)
    assert sample is not None and sample.rows == [["1"], ["2"]]
    (query,) = warehouse.cloud.queries()
    assert "raw_shop" not in query["query"]
    # BigQuery itself refuses the query if it reads more than its least amount.
    assert query["maximumBytesBilled"] == str(cloud_sql.LEAST_BILLED_BYTES)
    # Google keeps a query's parameters in its job history, so no value is in one.
    assert not query.get("queryParameters")
    (made,), (rows,) = warehouse.cloud.made, warehouse.cloud.loaded
    assert rows[0] == {"c0": "0", "c1": "1.5"}
    # Only the owner reads the run's dataset, and BigQuery drops a table left behind.
    assert made["tableReference"]["datasetId"] == run_schema(RUN)
    left = int(made["expirationTime"]) / 1000 - time.time()
    assert 0 < left <= 3600
    assert warehouse.cloud.dropped == [made["tableReference"]["tableId"]]


def test_a_failed_query_leaves_no_table_behind(
    warehouse: SampledWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refused(*args: object, **kwargs: object) -> None:
        raise WarehouseError("p7@example.com is no number")

    add_view(warehouse, f"select order_id from {SOURCE}")
    monkeypatch.setattr(warehouse.driver, "query", refused)
    assert warehouse.sample(model("order_id"), 10) is None
    assert len(warehouse.cloud.made) == len(warehouse.cloud.dropped) == 1


def test_no_table_is_made_in_a_dataset_that_is_not_the_cores(
    warehouse: SampledWarehouse,
) -> None:
    add_view(warehouse, f"select order_id from {SOURCE}")
    everyone = [{"role": "READER", "specialGroup": "allAuthenticatedUsers"}]
    warehouse.cloud.datasets[run_schema(RUN)]["access"] += everyone
    assert warehouse.sample(model("order_id"), 10) is None
    assert warehouse.cloud.writes() == []


@pytest.mark.parametrize(
    "sql",
    [
        f"select o.id from {SOURCE} o join `test`.`raw_shop`.`lines` l using (id)",
        f"select order_id from {SOURCE} union all select order_id from {SOURCE}",
        "select order_id from `elsewhere`.`raw_shop`.`orders`",
        f"select order_id from {SOURCE} tablesample system (10 percent)",
        # A number over a part of the table is a wrong number.
        f"select count(*) as order_id from {SOURCE}",
        f"select order_id from {SOURCE} group by order_id",
        f"select sum(order_id) over () as order_id from {SOURCE}",
        "select order_id from `test`.`staging`.`another_view`",
        "drop table `test`.`raw_shop`.`orders`",
        "not sql (",
    ],
)
def test_no_other_view_runs_a_query_unless_an_amount_is_allowed(
    warehouse: SampledWarehouse, sql: str
) -> None:
    add_view(warehouse, sql)
    warehouse.cloud.view("staging", "another_view", ORDER_ID, "select 1 as order_id")
    assert warehouse.sample(model("order_id"), 10) is None
    assert warehouse.cloud.writes() == []


@pytest.mark.parametrize(
    ("allowed", "reads", "bills"),
    [
        (50 * MIB, 40 * MIB, 40 * MIB),
        (50 * MIB, 60 * MIB, None),
        (20 * MIB, 1, 20 * MIB),
    ],
)
def test_a_whole_view_bills_at_most_what_the_project_allows(
    warehouse: SampledWarehouse, allowed: int, reads: int, bills: int | None
) -> None:
    add_view(warehouse, f"select count(*) as order_id from {SOURCE}")
    warehouse.max_preview_bytes = allowed
    warehouse.cloud.reads = (reads, ("test.raw_shop.orders", "test.raw_shop.lines"))
    warehouse.cloud.columns, warehouse.cloud.rows = [("order_id", "INTEGER")], [("20",)]
    sample = warehouse.sample(model("order_id"), 10)
    assert (sample is None) == (bills is None)
    assert [each["maximumBytesBilled"] for each in warehouse.cloud.queries()] == (
        [] if bills is None else [str(bills)]
    )


def test_the_project_allows_no_amount_by_default() -> None:
    assert BigQueryWarehouse(CONFIG).max_preview_bytes is None
    allowed = {**CONFIG.settings, "max_bytes_billed_per_preview": 10 * MIB}
    config = WarehouseConfig("bigquery", allowed)
    assert BigQueryWarehouse(config).max_preview_bytes == 10 * MIB


def test_a_raw_relation_is_a_stored_table_or_nothing(
    warehouse: SampledWarehouse,
) -> None:
    warehouse.cloud.view("raw_shop", "seen", ORDER_ID, f"select order_id from {SOURCE}")
    warehouse.max_preview_bytes = 1024**4
    raw = model("order_id", schema="raw_shop", name="seen", raw=True)
    assert warehouse.sample(raw, 10) is None
    assert warehouse.cloud.writes() == []


def test_a_refused_read_gives_no_sample_and_no_message(
    warehouse: SampledWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refused(*args: object, **kwargs: object) -> None:
        raise ValueError("p7@example.com is no number")

    warehouse.cloud.store("staging", "stg_orders", ORDERS, ROWS)
    monkeypatch.setattr(warehouse.driver, "first_rows", refused)
    assert warehouse.sample(model("order_id"), 10) is None
    assert warehouse.samples({"model": model("order_id")}, 10, {}) == {}
