"""explain runs an operator's query as warehouse_reader, which reads the served
marts and nothing else, and publish hands that role exactly those views."""

import json
import threading
import uuid

import psycopg
import pytest
from psycopg.sql import SQL, Identifier
from testkit.postgres import Database
from warehouses_support import (
    PUBLISH_MANIFEST,
    mart_node,
    warehouse_url,
    write_postgres_run,
)

from metrics_book_runner.warehouses import WarehouseError, postgres
from metrics_book_runner.warehouses.postgres import PostgresWarehouse, run_schema


def published(warehouse: PostgresWarehouse) -> str:
    run_id = str(uuid.uuid4())
    write_postgres_run(warehouse.url, run_id, net_sales=1)
    warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    return run_id


def test_explain_plans_a_query_over_a_served_mart(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    published(postgres_warehouse)
    plan = postgres_warehouse.explain("select sum(net_sales) from marts.fct_orders")
    assert plan.format == "json"
    planned = json.loads(plan.plan)
    assert planned[0]["Plan"]["Plan Rows"] == 1
    assert "fct_orders" in plan.plan
    assert "Actual Rows" not in plan.plan
    assert "Execution Time" not in planned[0]


def test_explain_finds_a_mart_by_its_bare_name(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    published(postgres_warehouse)
    plan = postgres_warehouse.explain("select count(*) from fct_orders")
    assert json.loads(plan.plan)[0]["Plan"]["Plan Rows"] == 1
    assert "fct_orders" in plan.plan
    assert "Actual Rows" not in plan.plan


# anfra and every explain share warehouse_reader, so the reader's own sessions
# are as out of reach as the owner's.
@pytest.mark.parametrize("login", ["url", "reader_url"])
def test_explain_cannot_end_another_warehouse_session(
    postgres_warehouse: PostgresWarehouse, login: str
) -> None:
    published(postgres_warehouse)
    with psycopg.connect(getattr(postgres_warehouse, login), autocommit=True) as other:
        pid = other.info.backend_pid
        for call in ("pg_terminate_backend", "pg_cancel_backend"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                postgres_warehouse.explain(f"select {call}({pid})")
        assert other.execute("select 1").fetchone() == (1,)


def test_the_owner_may_cancel_its_own_running_query(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    url = postgres_warehouse.url
    cancelled: list[psycopg.errors.QueryCanceled] = []

    def sleep(connection: psycopg.Connection[tuple[object, ...]]) -> None:
        try:
            connection.execute("select pg_sleep(30)")
        except psycopg.errors.QueryCanceled as error:
            cancelled.append(error)

    with (
        psycopg.connect(url, autocommit=True) as sleeping,
        psycopg.connect(url, autocommit=True) as owner,
    ):
        thread = threading.Thread(target=sleep, args=(sleeping,))
        thread.start()
        # A cancel that reaches the session before its query starts is lost.
        while thread.is_alive():
            pid = sleeping.info.backend_pid
            cancel = owner.execute("select pg_cancel_backend(%s)", (pid,))
            assert cancel.fetchone() == (True,)
            thread.join(0.1)
    assert len(cancelled) == 1


def test_the_owner_cannot_signal_a_reader_session(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    with (
        psycopg.connect(postgres_warehouse.reader_url, autocommit=True) as reader,
        psycopg.connect(postgres_warehouse.url, autocommit=True) as owner,
    ):
        # Refused for the session's role, not for want of the function.
        for call in ("pg_cancel_backend", "pg_terminate_backend"):
            refused = "permission denied to (cancel|terminate)"
            with pytest.raises(psycopg.errors.InsufficientPrivilege, match=refused):
                owner.execute(
                    SQL("select {}(%s)").format(Identifier(call)),
                    (reader.info.backend_pid,),
                )
        assert reader.execute("select 1").fetchone() == (1,)


@pytest.mark.parametrize(
    "sql",
    [
        "select query from pg_stat_activity",
        "select query from pg_stat_get_activity(null)",
        "select pg_stat_get_backend_activity(1)",
        "select pg_logical_emit_message(false, 'mb', 'wal')",
        "select pg_logical_emit_message(false, 'mb', 'wal'::bytea)",
    ],
)
def test_explain_reads_no_session_and_writes_no_wal(
    postgres_warehouse: PostgresWarehouse, sql: str
) -> None:
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        postgres_warehouse.explain(sql)


def test_explain_cannot_call_what_the_owner_leaves_in_public(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    with psycopg.connect(postgres_warehouse.url) as connection:
        connection.execute(
            "create or replace function public.as_owner() returns text"
            " language sql security definer as $$ select current_user::text $$"
        )
    try:
        with pytest.raises(psycopg.errors.InsufficientPrivilege, match="schema public"):
            postgres_warehouse.explain("select public.as_owner()")
    finally:
        # The shared warehouse reset preserves public.
        with psycopg.connect(postgres_warehouse.url) as connection:
            connection.execute("drop function public.as_owner()")


def test_explain_refuses_a_reader_url_with_more_rights_than_the_reader(
    postgres_warehouse: PostgresWarehouse, server: Database
) -> None:
    superuser = PostgresWarehouse(
        url=postgres_warehouse.url, reader_url=warehouse_url(server, "postgres")
    )
    with pytest.raises(WarehouseError, match="a superuser or a member of the owner"):
        superuser.explain("select 1")


def test_explain_reads_nothing_but_the_served_marts(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    run_id = published(postgres_warehouse)
    with psycopg.connect(postgres_warehouse.url) as connection:
        connection.execute("create schema raw_sample_ecommerce")
        connection.execute(
            "create table raw_sample_ecommerce.customers as"
            " select 'ada@example.com'::text as email"
        )
        connection.execute("create table public.private_canary as select 700123 as pin")
    for relation in (
        "raw_sample_ecommerce.customers",
        f"{run_schema(run_id)}.fct_orders",
        "serving.served_run",
        "public.private_canary",
    ):
        # A cast error would print the value it could not cast.
        query = f"select cast(min(t::text) as integer) from {relation} as t"
        with pytest.raises(psycopg.errors.InsufficientPrivilege) as refused:
            postgres_warehouse.explain(query)
        assert "ada@example.com" not in str(refused.value)
    # The reader is a member of no role, so a query cannot take the owner's on.
    escape = (
        "select set_config('role', 'warehouse', true), query_to_xml("
        "'select cast(email as integer) from raw_sample_ecommerce.customers',"
        " true, false, '')"
    )
    plan = postgres_warehouse.explain(escape)
    assert "ada@example.com" not in plan.plan
    assert "Actual Rows" not in plan.plan


@pytest.mark.parametrize(
    "sql",
    [
        "insert into marts.fct_orders values ('o2', 2)",
        "delete from serving.served_run",
        "copy marts.fct_orders to stdout",
        "copy (select 1) to program 'id'",
        "select 1; select 2",
        "select 1; commit",
        "select 1; commit; drop schema marts cascade",
        "set role warehouse",
        "not sql at all",
    ],
)
def test_explain_refuses_anything_but_one_query_before_connecting(sql: str) -> None:
    # Nothing listens on port 1, so a connection attempt would fail otherwise.
    nowhere = PostgresWarehouse(url="postgresql://warehouse@127.0.0.1:1/warehouse")
    with pytest.raises(WarehouseError, match="explain takes exactly one query"):
        nowhere.explain(sql)


def test_explain_cancels_a_query_that_plans_past_the_timeout(
    postgres_warehouse: PostgresWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(postgres, "EXPLAIN_TIMEOUT_MS", 100)
    with pytest.raises(psycopg.errors.QueryCanceled, match="statement timeout"):
        postgres_warehouse.explain("select length(md5(repeat('x', 300000000)))")


def test_query_explain_is_read_only_during_constant_folding(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    published(postgres_warehouse)
    with psycopg.connect(postgres_warehouse.url) as connection:
        before = connection.execute(
            "select count(*) from pg_largeobject_metadata"
        ).fetchone()
        connection.execute(
            "create function marts.plan_write() returns oid language sql "
            "immutable security definer as $$ select lo_create(0) $$"
        )
        connection.execute(
            "grant execute on function marts.plan_write() to warehouse_reader"
        )
    with pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
        postgres_warehouse.explain("select marts.plan_write()")
    with psycopg.connect(postgres_warehouse.url) as connection:
        assert (
            connection.execute(
                "select count(*) from pg_largeobject_metadata"
            ).fetchone()
            == before
        )


def test_the_reader_selects_every_served_mart_and_not_the_run_list(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    url = postgres_warehouse.url
    run_id = str(uuid.uuid4())
    write_postgres_run(url, run_id, net_sales=1)
    with psycopg.connect(url) as connection:
        connection.execute(
            SQL(
                "create table {}.dim_customers as select 'c1'::text as customer_id"
            ).format(Identifier(run_schema(run_id)))
        )
    with psycopg.connect(url) as connection:
        connection.execute(
            SQL("create table {}.operator_private(id integer)").format(
                Identifier(run_schema(run_id))
            )
        )
    manifest = {
        **PUBLISH_MANIFEST,
        "nodes": {
            **PUBLISH_MANIFEST["nodes"],
            "model.acme.dim_customers": mart_node(
                "dim_customers", (("customer_id", "text"),), materialized="table"
            ),
        },
    }
    postgres_warehouse.publish(run_id, export_models=(), manifest=manifest)

    with psycopg.connect(postgres_warehouse.reader_url) as connection:
        served = connection.execute(
            "select relname, relkind from pg_class"
            " where relnamespace = 'marts'::regnamespace order by relname"
        ).fetchall()
        assert served == [("dim_customers", "v"), ("fct_orders", "v")]
        for name, _ in served:
            connection.execute(SQL("select * from marts.{}").format(Identifier(name)))
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            connection.execute("select run_id from serving.served_run")
