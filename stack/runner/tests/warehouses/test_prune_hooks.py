from typing import Literal

import psycopg
import pytest
from jobs.jobs_support import Runs
from psycopg.sql import SQL

from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.warehouses.postgres import PostgresWarehouse
from metrics_book_runner.warehouses.pruning import PruneMetadataError, PruningWarehouse


def test_prune_hooks_on_real_warehouses(
    runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = runs.start("chain").warehouse
    with warehouse.prune_session(write=True) as connection:
        connection.execute("create schema raw_hooks")
        connection.execute(
            "create table raw_hooks._dlt_version("
            'version integer, "schema" text, document text)'
        )
        connection.execute(
            "insert into raw_hooks._dlt_version values "
            '(1, \'{}\', \'{"tables":{"orders":{},"_dlt_version":{}}}\')'
        )
        connection.execute("create table raw_hooks.orders(id integer)")
        connection.execute("create schema staging")
        connection.execute("create view staging.old as select 1 as id")
    entry = DropEntry("hooks", "review", ("raw_hooks",), (("staging", "old"),))
    manifest = {"nodes": {}, "sources": {}, "macros": {}}
    assert warehouse.plan_prune(entry, manifest, frozenset()).exclusions
    monkeypatch.setattr(
        warehouse,
        "dlt_version_query",
        lambda schema: (
            'SELECT document FROM "raw_hooks"."_dlt_version" '
            "ORDER BY version DESC LIMIT 1"
        ),
    )
    plan = warehouse.plan_prune(entry, manifest, frozenset())
    assert not plan.exclusions
    assert plan.statements == (
        'DROP VIEW IF EXISTS "staging"."old" RESTRICT',
        'DROP TABLE IF EXISTS "raw_hooks"."orders" RESTRICT',
        'DROP TABLE IF EXISTS "raw_hooks"."_dlt_version" RESTRICT',
        'DROP SCHEMA IF EXISTS "raw_hooks" RESTRICT',
    )
    original = PruningWarehouse.prune_drop_statement

    def hook(
        kind: Literal["view", "table", "schema"], relation: tuple[str, ...]
    ) -> str:
        return (
            SQL("{} -- hook")
            .format(SQL(original(warehouse, kind, relation)))
            .as_string()
        )

    monkeypatch.setattr(warehouse, "prune_drop_statement", hook)
    hooked = warehouse.plan_prune(entry, manifest, frozenset())
    assert hooked.statements == tuple(s + " -- hook" for s in plan.statements)
    warehouse.apply_prune(hooked)
    assert not warehouse.plan_prune(entry, manifest, frozenset()).statements


def test_driver_error_hook(
    postgres_warehouse: PostgresWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = postgres_warehouse
    with warehouse.prune_session(write=True) as connection:
        connection.execute("create schema raw_hooks")
        connection.execute("create table raw_hooks._dlt_version(id integer)")
    for errors in ((psycopg.Error,), ()):
        monkeypatch.setattr(warehouse, "prune_driver_errors", errors)
        with (
            warehouse.prune_session(write=False) as connection,
            pytest.raises(
                PruneMetadataError if errors else psycopg.errors.UndefinedColumn
            ),
        ):
            warehouse.dlt_tables(
                connection, "raw_hooks", warehouse.prune_catalog(connection)
            )
