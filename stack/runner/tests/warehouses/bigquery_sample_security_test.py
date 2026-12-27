"""A preview or a profile of a BigQuery project bills no scan nobody allowed, asks only
for approved columns, and says nothing of a value in an error."""

import time

import pytest
from bigquery_sample_support import RUN, SampledWarehouse, model
from bigquery_support import CONFIG
from google.cloud.bigquery import LoadJob

from metrics_book_runner.warehouses import WarehouseError, cloud_sql
from metrics_book_runner.warehouses.bigquery_sample import Allowance
from metrics_book_runner.warehouses.cloud_build import CloudBuildWarehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation
from metrics_book_runner.warehouses.run_schemas import run_schema

ORDERS: tuple[dict[str, object], ...] = (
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


def orders(sql: str) -> ModelPreviewRelation:
    return model("order_id", sql=sql)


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
    sql = f"select order_id from {SOURCE} where amount > 0"
    add_view(warehouse, sql)
    warehouse.cloud.columns = [("order_id", "INTEGER")]
    warehouse.cloud.rows = [("1",), ("2",)]
    sample = warehouse.sample(orders(sql), 10)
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

    sql = f"select order_id from {SOURCE}"
    add_view(warehouse, sql)
    monkeypatch.setattr(warehouse.driver, "query", refused)
    assert warehouse.sample(orders(sql), 10) is None
    assert len(warehouse.cloud.made) == len(warehouse.cloud.dropped) == 1


def test_no_table_is_made_in_a_dataset_that_is_not_the_cores(
    warehouse: SampledWarehouse,
) -> None:
    sql = f"select order_id from {SOURCE}"
    add_view(warehouse, sql)
    everyone = [{"role": "READER", "specialGroup": "allAuthenticatedUsers"}]
    warehouse.cloud.datasets[run_schema(RUN)]["access"] += everyone
    assert warehouse.sample(orders(sql), 10) is None
    assert warehouse.cloud.writes() == []


def test_a_load_that_ends_late_makes_no_table(
    warehouse: SampledWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A load without an end is cancelled, and may only fill the table made for it,
    which expires. One it made itself would stay."""
    cancelled = []
    sql = f"select order_id from {SOURCE}"
    add_view(warehouse, sql)

    def late(*args: object, **kwargs: object) -> None:
        raise TimeoutError

    monkeypatch.setattr(LoadJob, "result", late)
    monkeypatch.setattr(LoadJob, "cancel", lambda job, **_: cancelled.append(job))
    assert warehouse.sample(orders(sql), 10) is None
    (load,) = warehouse.cloud.sent("POST", "/upload")
    assert load["configuration"]["load"]["createDisposition"] == "CREATE_NEVER"
    assert len(cancelled) == len(warehouse.cloud.dropped) == 1
    assert warehouse.cloud.queries() == []


def test_a_view_that_is_not_the_one_that_was_proven_gives_nothing(
    warehouse: SampledWarehouse,
) -> None:
    """A build of part of the project leaves an older view, whose column of the same
    name can hold what the new one hashes."""
    warehouse.allowed = 1024**4
    add_view(warehouse, f"select email as order_id from {SOURCE}")
    assert warehouse.sample(orders(f"select order_id from {SOURCE}"), 10) is None
    assert warehouse.sample(model("order_id"), 10) is None
    assert warehouse.cloud.writes() == []


def test_a_whole_view_runs_only_over_views_that_were_proven(
    warehouse: SampledWarehouse,
) -> None:
    """BigQuery runs the views below it too, and one of those can be the older one."""
    lower, upper = f"select order_id from {SOURCE}", "select order_id from `s`.`l`"
    warehouse.allowed = 1024**4
    warehouse.cloud.columns, warehouse.cloud.rows = [("order_id", "INTEGER")], [("7",)]
    warehouse.cloud.view("staging", "lower", ORDER_ID, lower)
    add_view(warehouse, upper)
    relation = model(
        "order_id",
        sql=upper,
        views={"staging.lower": cloud_sql.definition_digest(lower, "bigquery")},
    )
    assert warehouse.sample(relation, 10) is not None
    older = f"select email as order_id from {SOURCE}"
    warehouse.cloud.view("staging", "lower", ORDER_ID, older)
    assert warehouse.sample(relation, 10) is None
    del warehouse.cloud.tables["staging", "lower"]
    assert warehouse.sample(relation, 10) is None
    # The project makes it a table now, and BigQuery still has the older view.
    now_stored = model("order_id", sql=upper, views={"staging.lower": ""})
    warehouse.cloud.view("staging", "lower", ORDER_ID, older)
    assert warehouse.sample(now_stored, 10) is None
    assert len(warehouse.cloud.queries()) == 1


@pytest.mark.parametrize("mode", ["NULLABLE", "REPEATED"])
def test_a_column_with_fields_of_its_own_is_not_shown(
    warehouse: SampledWarehouse, mode: str
) -> None:
    """Its field `email` can be hidden where the column itself is not."""
    fields = [{"name": "email", "type": "STRING"}]
    contact = {"name": "contact", "type": "RECORD", "mode": mode, "fields": fields}
    warehouse.cloud.add_table("staging", "stg_orders", schema={"fields": [contact]})
    assert warehouse.sample(model("contact"), 10) is None
    assert warehouse.cloud.listed == []


@pytest.mark.parametrize(
    "guarded",
    [
        {"policyTags": {"names": ["projects/p/locations/eu/taxonomies/1"]}},
        {"dataPolicies": [{"name": "projects/p/locations/eu/dataPolicies/1"}]},
    ],
)
def test_a_column_that_bigquery_guards_is_not_copied(
    warehouse: SampledWarehouse, guarded: dict[str, object]
) -> None:
    fields = [ORDERS[0], {**ORDERS[1], **guarded}, ORDERS[2]]
    warehouse.cloud.store("raw_shop", "orders", fields, ROWS)
    sql = f"with source as (select * from {SOURCE}) select order_id from source"
    add_view(warehouse, sql)
    warehouse.sample(orders(sql), 10)
    (rows,) = warehouse.cloud.loaded
    assert rows[0] == {"c0": "0", "c1": "1.5"}


@pytest.mark.parametrize(
    "left_out",
    [
        {"type": "GEOGRAPHY"},
        {"type": "STRING", "mode": "REPEATED"},
        {"type": "RECORD", "fields": [{"name": "city", "type": "STRING"}]},
        {"type": "STRING", "policyTags": {"names": ["projects/p/taxonomies/1"]}},
        {"type": "STRING", "dataPolicies": [{"name": "projects/p/dataPolicies/1"}]},
    ],
)
@pytest.mark.parametrize(
    "sql",
    [
        f"with place as (select * from {SOURCE}) select order_id, place from place",
        f"select order_id, format('%t', place) as place, email from {SOURCE} place",
    ],
)
def test_a_column_that_is_left_out_does_not_become_the_row(
    warehouse: SampledWarehouse, sql: str, left_out: dict[str, object]
) -> None:
    """Over the copy its name would stand for the row, with an email in it."""
    fields = [*ORDERS, {"name": "place", **left_out}]
    warehouse.cloud.store("raw_shop", "orders", fields, ROWS)
    shown = [ORDERS[0], {"name": "place", "type": "GEOGRAPHY"}]
    warehouse.cloud.view("staging", "stg_orders", shown, sql)
    assert warehouse.sample(model("order_id", "place", sql=sql), 30) is None
    assert warehouse.cloud.writes() == []


def test_a_row_where_a_value_is_expected_gives_nothing(
    warehouse: SampledWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Were a query to answer with a whole row after all, none of it is kept."""
    sql = f"select order_id from {SOURCE}"
    add_view(warehouse, sql)
    for value in ({"email": "a@example.com"}, [{"email": "a@example.com"}]):
        monkeypatch.setattr(warehouse.driver, "query", lambda *_, **__: [(value,)])  # noqa: B023
        assert warehouse.sample(orders(sql), 30) is None


NUMBERED = f"select *, row_number() over (partition by email) as n from {SOURCE}"
# Each is right over the whole table and wrong over a part of it.
WRONG_ON_A_PART = [
    f"select count(*) as order_id from {SOURCE}",
    f"select order_id from {SOURCE} group by order_id",
    f"select sum(order_id) over () as order_id from {SOURCE}",
    f"select lag(order_id) over (order by amount) as order_id from {SOURCE}",
    f"select row_number() over (order by amount) as order_id from {SOURCE}",
    f"with s as ({NUMBERED}) select order_id from s where n <= 3",
    f"with s as ({NUMBERED}) select order_id from s where n = 1 or amount > 2",
    # The newest row of a key can be the one that the other filter drops.
    f"with s as ({NUMBERED}) select order_id from s where n = 1 and amount > 2",
    f"select order_id from {SOURCE} "
    "qualify row_number() over (partition by email order by amount) = 1 and amount > 2",
    f"with s as ({NUMBERED}), t as (select * from s where n = 1) "
    "select order_id from t where amount > 2",
    # The number that is shown is not the one that is asked to be 1.
    f"with s as ({NUMBERED}) select row_number() over (order by amount) as order_id "
    "from s where n = 1",
    f"select row_number() over (order by email) as order_id from {SOURCE} "
    "where order_id = 1",
    f"with s as ({NUMBERED}), t as (select amount as n, order_id from s) "
    "select order_id from t where n = 1",
    "select row_number() over (partition by email order by amount) as order_id "
    f"from {SOURCE} o qualify o.order_id = 1",
    f"with s as ({NUMBERED}), t as (select *, struct(amount as n) as o from s), "
    "u as (select o.n, order_id from t) select order_id from u where n = 1",
    # The first row of all is a top one.
    f"select order_id from {SOURCE} "
    "qualify row_number() over (partition by null order by email) = 1",
    f"select order_id from {SOURCE} qualify row_number() over (order by email) = 1",
    # It drops a key whose newest value is NULL.
    f"select order_id from (select * from {SOURCE} qualify row_number() over "
    "(partition by email order by amount) = 1) unpivot (v for k in (order_id, amount))",
    f"with s as (select * from {SOURCE}) select s.order_id from s join s o using (n)",
    f"with s as (select * from {SOURCE}) select order_id from s "
    "where order_id not in (select amount from s)",
    f"with s as (select * from {SOURCE}) "
    "select order_id from s except distinct select amount from s",
    f"select order_id from {SOURCE} order by amount desc limit 10",
]


@pytest.mark.parametrize(
    "sql",
    [
        f"select o.id from {SOURCE} o join `test`.`raw_shop`.`lines` l using (id)",
        f"select order_id from {SOURCE} union all select order_id from {SOURCE}",
        "select order_id from `elsewhere`.`raw_shop`.`orders`",
        f"select order_id from {SOURCE} tablesample system (10 percent)",
        f"select length(to_json_string(o)) as order_id from {SOURCE} o",
        # The part does not pass the column of its name on, so this is the row.
        f"with email as (select * except (email) from {SOURCE}) "
        "select length(to_json_string(email)) as order_id from email",
        f"with s as (select struct(amount as x) as p, * from {SOURCE}), email as "
        "(select s.* except (email), p.* from s) "
        "select length(to_json_string(email)) as order_id from email",
        "select order_id from `test`.`staging`.`another_view`",
        "drop table `test`.`raw_shop`.`orders`",
        "not sql (",
        *WRONG_ON_A_PART,
    ],
)
def test_no_other_view_runs_a_query_unless_an_amount_is_allowed(
    warehouse: SampledWarehouse, sql: str
) -> None:
    add_view(warehouse, sql)
    warehouse.cloud.view("staging", "another_view", ORDER_ID, "select 1 as order_id")
    assert warehouse.sample(orders(sql), 10) is None
    assert warehouse.cloud.writes() == []


@pytest.mark.parametrize(
    "sql",
    [
        f"with s as ({NUMBERED}) select * except (n) from s where n = 1",
        f"select order_id from {SOURCE} "
        "qualify row_number() over (partition by email order by amount) = 1",
        f"with s as (select * from {SOURCE} where amount > 1), t as (select *, "
        "row_number() over (partition by email order by amount) as n from s) "
        "select order_id from t where (1 = n)",
        f"with s as (select * from {SOURCE}) select order_id from s where amount > 1",
        # dbt's usual style names the part after its table.
        f"with orders as (select * from {SOURCE}), final as "
        "(select order_id from orders) select * from final",
        # A column goes before a part of the same name.
        f"with email as (select * from {SOURCE}) select order_id, email from email",
    ],
)
def test_a_view_of_single_rows_or_first_rows_is_right_on_a_part(
    warehouse: SampledWarehouse, sql: str
) -> None:
    add_view(warehouse, sql)
    warehouse.cloud.columns, warehouse.cloud.rows = [("order_id", "INTEGER")], [("7",)]
    sample = warehouse.sample(orders(sql), 10)
    assert sample is not None and (sample.rows, sample.more) == ([["7"]], True)


def test_no_row_of_a_part_is_not_an_empty_view(warehouse: SampledWarehouse) -> None:
    sql = f"select order_id from {SOURCE} where amount > 100"
    add_view(warehouse, sql)
    warehouse.cloud.columns = [("order_id", "INTEGER")]
    assert warehouse.sample(orders(sql), 10) is None
    whole = warehouse.sample(orders(sql), 20)
    assert whole is not None and (whole.rows, whole.more) == ([], False)


@pytest.mark.parametrize(
    ("allowed", "reads", "bills"),
    [
        (0, 1, None),
        (60 * MIB, 40 * MIB, 60 * MIB),
        (59 * MIB, 40 * MIB, None),
        (30 * MIB, 1, 30 * MIB),
    ],
)
def test_a_whole_view_bills_at_most_what_an_administrator_allows(
    warehouse: SampledWarehouse, allowed: int, reads: int, bills: int | None
) -> None:
    sql = f"select count(*) as order_id from {SOURCE}"
    add_view(warehouse, sql)
    warehouse.allowed = allowed
    # Two tables, and BigQuery bills each for at least 10 MiB.
    warehouse.cloud.reads = (reads, ("test.raw_shop.orders", "test.raw_shop.lines"))
    warehouse.cloud.columns, warehouse.cloud.rows = [("order_id", "INTEGER")], [("20",)]
    sample = warehouse.sample(orders(sql), 10)
    assert (sample is None) == (bills is None)
    assert warehouse.taken == ([] if bills is None else [bills])
    assert [each["maximumBytesBilled"] for each in warehouse.cloud.queries()] == (
        [] if bills is None else [str(bills)]
    )


def test_a_refused_limit_stops_the_query(
    warehouse: SampledWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refused(amount: int) -> None:
        raise WarehouseError("warehouse_budget_exhausted")

    sql = f"select count(*) as order_id from {SOURCE}"
    add_view(warehouse, sql)
    allowance = Allowance(1024**4, refused)
    monkeypatch.setattr(warehouse, "_allowance", lambda: allowance)
    assert warehouse.sample(orders(sql), 10) is None
    assert warehouse.cloud.queries() == []


def test_a_project_without_limits_scans_nothing(
    duckdb_warehouse: DuckdbWarehouse, warehouse: SampledWarehouse
) -> None:
    """What test_cloud_profilers_do_not_open_billable_sessions says of the adapters,
    of the warehouse the jobs use."""
    both = CloudBuildWarehouse(CONFIG)
    both.__dict__.update(build=warehouse, serve=duckdb_warehouse)
    warehouse.cloud.store("staging", "stg_orders", ORDERS, ROWS)
    assert both.profile_model(model("order_id")) is not None
    assert both.read_model_previews({"model": model("order_id")}) != {}
    assert warehouse.cloud.writes() == []
    sql = f"select o.order_id from {SOURCE} o join {SOURCE} p using (order_id)"
    add_view(warehouse, sql)
    assert both.profile_model(orders(sql)) is None
    assert warehouse.cloud.writes() == []


def test_a_raw_relation_is_a_stored_table_or_nothing(
    warehouse: SampledWarehouse,
) -> None:
    warehouse.cloud.view("raw_shop", "seen", ORDER_ID, f"select order_id from {SOURCE}")
    warehouse.allowed = 1024**4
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
