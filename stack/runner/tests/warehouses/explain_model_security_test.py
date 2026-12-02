import hashlib
from collections.abc import Iterator
from pathlib import Path
from uuid import uuid4

import duckdb
import psycopg
import pytest
from psycopg.sql import SQL, Literal
from testkit.postgres import Database
from warehouses_support import (
    PUBLISH_MANIFEST,
    planning_query,
    warehouse_url,
    write_duckdb_run,
)

from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse


@pytest.fixture(params=["duckdb", "postgres"])
def model_warehouse(
    request: pytest.FixtureRequest,
    server: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[DuckdbWarehouse | PostgresWarehouse]:
    warehouse = request.getfixturevalue(f"{request.param}_warehouse")
    monkeypatch.setenv(
        "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
        warehouse_url(server, "warehouse_diagnostics"),
    )
    with psycopg.connect(server.url("jobs_rw"), autocommit=True) as lock:
        assert take_build_lock(lock, 0)
        if isinstance(warehouse, DuckdbWarehouse):
            warehouse.build_path.parent.mkdir()
            connection = duckdb.connect(str(warehouse.build_path))
        else:
            connection = psycopg.connect(warehouse.url)
        with connection:
            connection.execute("create schema raw_sample_ecommerce")
            connection.execute("create schema staging")
            connection.execute(
                "create table raw_sample_ecommerce.orders as select 17 as amount"
            )
            connection.execute("create sequence raw_sample_ecommerce.counter")
            connection.execute(
                "create view staging.side_effect as"
                " select nextval('raw_sample_ecommerce.counter') as n"
            )
            connection.execute(
                "create view staging.orders as"
                " select amount from raw_sample_ecommerce.orders"
            )
        yield warehouse


def snapshot(warehouse: DuckdbWarehouse | PostgresWarehouse) -> object:
    if isinstance(warehouse, DuckdbWarehouse):
        return hashlib.sha256(warehouse.build_path.read_bytes()).hexdigest()
    with psycopg.connect(warehouse.url) as connection:
        return connection.execute(
            "select count(*), sum(amount) from raw_sample_ecommerce.orders"
        ).fetchone()


def assert_plan_does_not_execute(
    warehouse: DuckdbWarehouse | PostgresWarehouse,
) -> None:
    if isinstance(warehouse, DuckdbWarehouse):
        run = str(uuid4())
        write_duckdb_run(warehouse.marts, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    if isinstance(warehouse, PostgresWarehouse):
        plan = warehouse.explain("select pg_sleep(3600)")
    else:
        query = (
            "with recursive numbers(n) as (select 1 union all "
            "select n+1 from numbers where n<1000000000000) select sum(n) from numbers"
        )
        assert warehouse.explain(query).plan
        plan = warehouse.explain_model(query)
    assert plan.plan
    assert "Actual Rows" not in plan.plan
    assert "Total Time" not in plan.plan


def test_model_explain_cannot_change_build_data(
    model_warehouse: DuckdbWarehouse | PostgresWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import diagnostics, postgres

    monkeypatch.setattr(diagnostics, "TIMEOUT_MS", 200)
    monkeypatch.setattr(postgres, "EXPLAIN_TIMEOUT_MS", 200)
    before = snapshot(model_warehouse)
    plan = model_warehouse.explain_model(
        "with orders as (select * from staging.orders)"
        " select count(*), sum(amount) from orders"
    )
    assert "orders" in plan.plan
    assert_plan_does_not_execute(model_warehouse)
    assert len(plan.plan.encode()) <= 256 * 1024
    assert snapshot(model_warehouse) == before


@pytest.mark.parametrize(
    "statement",
    [
        "delete from raw_sample_ecommerce.orders",
        "select 1; select 2",
        "with gone as (delete from raw_sample_ecommerce.orders returning *)"
        " select * from gone",
        "select nextval('secret_sequence')",
        "select set_config('role', 'warehouse', true)",
        "select pg_sleep(60)",
        "select public.sum(17)",
        "select * from read_csv('/etc/passwd')",
        "select * from read_parquet('https://example.com/data.parquet')",
        "select * from '/etc/passwd'",
        "copy (select 1) to '/tmp/model_explain_escape'",
        "attach '/tmp/model_explain_escape' as escape",
        "install httpfs",
        "select amount into stolen from raw_sample_ecommerce.orders",
        "select * from raw_sample_ecommerce.orders for update",
        "select unknown_side_effect(17)",
        "select 1 OPERATOR(public.+) 2",
    ],
)
def test_model_explain_refuses_unsafe_sql_without_disclosing_it(
    model_warehouse: DuckdbWarehouse | PostgresWarehouse, statement: str
) -> None:
    before = snapshot(model_warehouse)
    with pytest.raises(WarehouseError, match=r"^diagnostics_sql$"):
        model_warehouse.explain_model(statement)
    assert snapshot(model_warehouse) == before


def test_model_explain_does_not_execute_expensive_select(
    model_warehouse: DuckdbWarehouse | PostgresWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import diagnostics

    monkeypatch.setattr(diagnostics, "TIMEOUT_MS", 10)
    plan = model_warehouse.explain_model(
        "with recursive numbers(n) as (select 1 union all"
        " select n + 1 from numbers where n < 1000000000000)"
        " select sum(n) from numbers"
    )
    assert "Actual Rows" not in plan.plan
    assert "Total Time" not in plan.plan


def test_model_explain_bounds_the_plan(
    model_warehouse: DuckdbWarehouse | PostgresWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import diagnostics

    monkeypatch.setattr(diagnostics, "MAX_PLAN_BYTES", 32)
    with pytest.raises(WarehouseError, match=r"^diagnostics_plan_too_large$"):
        model_warehouse.explain_model("select * from staging.orders")


def test_model_explain_cancels_expensive_planning(
    model_warehouse: DuckdbWarehouse | PostgresWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import diagnostics

    monkeypatch.setattr(diagnostics, "TIMEOUT_MS", 1)
    with pytest.raises(WarehouseError, match=r"^diagnostics_timeout$"):
        model_warehouse.explain_model(planning_query())


def test_model_explain_refuses_an_owner_diagnostics_login(
    postgres_warehouse: PostgresWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("WAREHOUSE_DIAGNOSTICS_DATABASE_URL", postgres_warehouse.url)
    with pytest.raises(WarehouseError, match=r"^diagnostics_role$"):
        postgres_warehouse.explain_model("select 1")


def test_model_explain_checks_sql_before_opening_build(tmp_path: Path) -> None:
    warehouse = DuckdbWarehouse(build_path=tmp_path / "missing.duckdb", marts=tmp_path)
    with pytest.raises(WarehouseError, match=r"^diagnostics_sql$"):
        warehouse.explain_model("select nextval('secret_sequence')")
    assert not warehouse.build_path.exists()
    target = tmp_path / "x.parquet"
    with pytest.raises(WarehouseError, match=r"^diagnostics_sql$"):
        warehouse.explain_model(
            SQL("select 1; copy (select 1 as x) to {}")
            .format(Literal(str(target)))
            .as_string()
        )
    assert not target.exists()


@pytest.mark.parametrize(
    "statement",
    [
        "select cast(missing_private_column as integer) from staging.orders",
        "select missing_private_column from staging.side_effect",
    ],
)
def test_model_explain_hides_database_error_text(
    model_warehouse: DuckdbWarehouse | PostgresWarehouse,
    statement: str,
) -> None:
    before = snapshot(model_warehouse)
    with pytest.raises(WarehouseError, match=r"^diagnostics_failed$"):
        model_warehouse.explain_model(statement)
    assert snapshot(model_warehouse) == before


def test_diagnostics_role_can_read_but_cannot_write_build(
    postgres_warehouse: PostgresWarehouse,
    server: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with psycopg.connect(postgres_warehouse.url) as connection:
        connection.execute(
            "create table public.diagnostics_live_sentinel as select 17 as amount"
        )
    with psycopg.connect(warehouse_url(server, "warehouse_diagnostics")) as connection:
        assert connection.execute(
            "select amount from public.diagnostics_live_sentinel"
        ).fetchone() == (17,)
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            connection.execute(
                "insert into public.diagnostics_live_sentinel values (99)"
            )
    monkeypatch.delenv("WAREHOUSE_DIAGNOSTICS_DATABASE_URL", raising=False)
    with pytest.raises(WarehouseError, match="WAREHOUSE_DIAGNOSTICS_DATABASE_URL"):
        postgres_warehouse.explain_model("select 1")


def test_duckdb_macro_and_view_cannot_read_outside_marts(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    duckdb_warehouse.build_path.parent.mkdir()
    (outside := tmp_path / "outside.csv").write_text("a\nprivate-file-content\n")
    query = SQL("select max(a) from read_csv({})").format(Literal(str(outside)))
    macro = SQL("create macro lower(x) as ({})").format(query)
    with duckdb.connect(str(duckdb_warehouse.build_path)) as connection:
        connection.execute(macro.as_string())
        connection.execute(SQL("create view external as {}").format(query).as_string())
    with pytest.raises(WarehouseError, match=r"^diagnostics_sql$"):
        duckdb_warehouse.explain_model("select lower('ignored')")
    duckdb.connect(str(duckdb_warehouse.build_path)).execute("drop macro lower").close()
    with pytest.raises(WarehouseError, match=r"^diagnostics_failed$") as error:
        duckdb_warehouse.explain_model("select * from external")
    assert "private-file-content" not in str(error.value)


@pytest.mark.parametrize("model_warehouse", ["postgres"], indirect=True)
def test_postgres_model_explain_is_read_only(
    model_warehouse: PostgresWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import postgres

    with psycopg.connect(model_warehouse.url) as connection:
        connection.execute(
            "create function staging.mutate() returns int"
            " language plpgsql security definer as $$ begin"
            " insert into raw_sample_ecommerce.orders values(99); return 99; end $$"
        )
        connection.execute("create view staging.writes as select staging.mutate()")
    before = snapshot(model_warehouse)
    elevated = postgres.elevated

    def checked(connection: psycopg.Connection) -> bool:
        assert connection.info.get_parameters()["connect_timeout"] == "30"
        assert connection.execute("show transaction_read_only").fetchone() == ("on",)
        return elevated(connection)

    monkeypatch.setattr(postgres, "elevated", checked)
    plan = model_warehouse.explain_model("select * from staging.writes")
    assert "Actual Rows" not in plan.plan
    assert snapshot(model_warehouse) == before
