"""A run schema is dropped only when the build role owns it, no caller keeps its
run, and the run still holds its locks."""

import pytest
import snowflake.connector
from snowflake_support import SETTINGS, FakesnowWarehouse, built
from snowflake_support import builds as builds
from snowflake_support import fakesnow as fakesnow

from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.run_schemas import run_schema
from metrics_book_runner.warehouses.snowflake import SnowflakeWarehouse


def exists(adapter: FakesnowWarehouse, schema: str) -> bool:
    return bool(
        adapter.driver.execute(
            "select schema_name from information_schema.schemata where schema_name=%s",
            (schema,),
        )
    )


def test_only_the_runs_the_caller_names_are_kept(builds: FakesnowWarehouse) -> None:
    abandoned, kept = built(builds, 1), built(builds, 2)
    for near in ("MARTS", "MARTS__ABC", "MARTS__ABCDEF012345_COPY"):
        builds.driver.execute(f"create schema {near}")
    builds.drop_run_schemas({kept})
    assert not exists(builds, run_schema(abandoned).upper())
    assert exists(builds, run_schema(kept).upper())
    for near in ("MARTS", "MARTS__ABC", "MARTS__ABCDEF012345_COPY"):
        assert exists(builds, near)


def test_a_schema_of_another_role_is_kept(builds: FakesnowWarehouse) -> None:
    driver = builds.driver
    driver.execute("create schema MARTS__ABCDEF012345")
    driver.execute("create table MARTS__ABCDEF012345.FOREIGN_TABLE as select 7 as ID")
    driver.schema_owners["MARTS__ABCDEF012345"] = "FOREIGN_OWNER"
    builds.drop_run_schemas(())
    assert driver.execute("select * from MARTS__ABCDEF012345.FOREIGN_TABLE") == [(7,)]


def test_a_lock_lost_after_the_listing_stops_the_drop(
    builds: FakesnowWarehouse, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    orphan = built(builds)
    execute = builds.driver.execute
    lost = False

    def lose_after_read(statement: str, parameters: tuple = ()) -> list[tuple]:
        nonlocal lost
        rows = execute(statement, parameters)
        if (
            statement
            == "select schema_name,schema_owner from information_schema.schemata"
        ):
            context.connection.execute("select pg_advisory_unlock_all()")
            lost = True
        return rows

    monkeypatch.setattr(builds.driver, "execute", lose_after_read)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        builds.drop_run_schemas(())
    assert lost
    assert exists(builds, run_schema(orphan).upper())


def test_a_warehouse_outside_a_run_drops_nothing(
    builds: FakesnowWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    orphan = built(builds)
    unbound = SnowflakeWarehouse(**SETTINGS)
    monkeypatch.setattr(unbound, "_driver", builds._driver)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        unbound.drop_run_schemas(())
    assert exists(builds, run_schema(orphan).upper())


def test_a_failed_drop_is_raised_and_the_next_one_finishes(
    builds: FakesnowWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    orphan = built(builds)
    execute = builds.driver.execute

    def fail_drop(statement: str, parameters: tuple = ()) -> list[tuple]:
        if statement.startswith("drop schema IDENTIFIER"):
            raise snowflake.connector.ProgrammingError("stand-in", errno=3001)
        return execute(statement, parameters)

    with monkeypatch.context() as patched:
        patched.setattr(builds.driver, "execute", fail_drop)
        with pytest.raises(snowflake.connector.ProgrammingError):
            builds.drop_run_schemas(())
    assert exists(builds, run_schema(orphan).upper())
    builds.drop_run_schemas(())
    assert not exists(builds, run_schema(orphan).upper())


def test_the_guards_are_checked_before_the_configured_compute_is_used(
    builds: FakesnowWarehouse,
) -> None:
    builds.warehouse = "isolated_compute"
    builds.drop_run_schemas(())
    assert builds.driver.compute == [("isolated_compute",)]
    statements = builds.driver.statements
    assert statements.index("check_guards") < statements.index(
        "USE WAREHOUSE IDENTIFIER(%s)"
    )
