import os
import re
import signal
import socket
import subprocess
import time
import uuid
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
import snowflake.connector
import sqlglot
from psycopg.sql import SQL, Identifier
from warehouses.warehouses_support import recorded_run

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built, record_cleanup
from metrics_book_runner.warehouses import cloud_sql
from metrics_book_runner.warehouses.run_schemas import run_schema
from metrics_book_runner.warehouses.snowflake import (
    ConnectorDriver,
    SnowflakeWarehouse,
    staged_schema,
)

SETTINGS = {
    "account": "sample-org",
    "database": "analytics",
    "warehouse": "compute_wh",
    "owner_user": "loader",
    "owner_role": "builder",
    "reader_user": "reader",
    "reader_role": "served_reader",
    "statement_timeout_seconds": 60,
    "max_chain_runs_per_day": 24,
}
RUN_ID = "0f8fad5b-d9cb-469f-a165-70867728950e"


class GuardDriver(ConnectorDriver):
    def __init__(self, seconds: int = 60, monitor: str | None = "budget") -> None:
        self.guards = seconds, monitor

    def warehouse_guards(self, warehouse: str) -> tuple[int, str | None]:
        return self.guards

    def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
        assert statement == cloud_sql.SNOWFLAKE_ROLE_GRANTS
        return []

    def explain(self, sql: str) -> list[tuple[Any, ...]]:
        return [("plan",)]

    def close(self) -> None:
        return None


class GuardWarehouse(SnowflakeWarehouse):
    def __init__(self, seconds: int = 60, monitor: str | None = "budget") -> None:
        super().__init__(**SETTINGS)
        self.driver = GuardDriver(seconds, monitor)
        self.logins: list[tuple[str, str, str]] = []

    def driver_for(self, user: str, role: str, key_variable: str) -> GuardDriver:
        self.logins.append((user, role, key_variable))
        return self.driver

    def current_run(self) -> str | None:
        return RUN_ID


@contextmanager
def start_fakesnow() -> Iterator[Any]:
    os.environ["SNOWFLAKE_DISABLE_PLATFORM_DETECTION"] = "true"
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    state = Path(".metrics_book/state/snowflake")
    state.mkdir(parents=True, exist_ok=True)
    with (state / "server.log").open("w") as log:
        process = subprocess.Popen(
            [
                "uv",
                "tool",
                "run",
                "--python",
                "3.13",
                "--from",
                "fakesnow[server]==0.12.1",
                "--with",
                "snowflake-connector-python==4.8.1",
                "fakesnow",
                "-s",
                "-p",
                str(port),
            ],
            start_new_session=True,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 90
            while True:
                if process.poll() is not None or time.monotonic() >= deadline:
                    pytest.fail("fakesnow failed to start; see worktree server.log")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                        break
                except OSError:
                    time.sleep(0.1)
            with snowflake.connector.connect(
                host="127.0.0.1",
                port=port,
                protocol="http",
                account="fakesnow",
                user="fake",
                password="fake",
                database="ANALYTICS",
                schema="PUBLIC",
                network_timeout=5,
                socket_timeout=5,
            ) as connection:
                connection.cursor().execute(
                    cloud_sql.snowflake_statement(
                        "create database if not exists ANALYTICS"
                    )
                )
                yield connection
        finally:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=10)


FAKESNOW = pytest.StashKey[Any]()


@pytest.fixture(scope="session")
def fakesnow(request: pytest.FixtureRequest) -> Any:
    # Jobs import this helper as warehouses.snowflake_support, while warehouse
    # tests use snowflake_support. Both fixture registrations share one server.
    from warehouses.snowflake_support import FAKESNOW

    if FAKESNOW not in request.session.stash:
        stack = ExitStack()
        request.session.addfinalizer(stack.close)
        request.session.stash[FAKESNOW] = stack.enter_context(start_fakesnow())
    return request.session.stash[FAKESNOW]


class SwapStandInDriver(ConnectorDriver):
    """Rebuild served views to prove the state machine, not atomic SWAP or grants."""

    def __init__(self, connection: Any) -> None:
        super().__init__(connection)
        self.statements: list[str] = []
        self.crash = ""
        self.swaps = 0
        self.compute: list[tuple] = []
        self.grant_calls: list[tuple[str, tuple]] = []
        self.schema_owners: dict[str, str] = {}
        self.just_swapped = False

    def execute(self, statement: str, parameters: tuple = ()) -> list[tuple]:
        self.statements.append(statement)
        rename = re.fullmatch(
            r'alter schema "(MARTS__STAGED__[0-9A-F]{32})" rename to "MARTS"', statement
        )
        if rename:
            self.swap_schemas("MARTS", rename[1])
            return []
        if statement == "USE WAREHOUSE IDENTIFIER(%s)":
            self.compute.append(parameters)
            return []
        if statement.startswith("grant "):
            self.grant_calls.append((statement, parameters))
            return []
        if (
            self.crash == "swap_drop"
            and self.just_swapped
            and statement == "drop schema IDENTIFIER(%s) cascade"
            and parameters[0].startswith("MARTS__STAGED__")
        ):
            self.crash = ""
            raise RuntimeError("swap_drop")
        rows = (
            self.drop_schema_shim(statement, parameters)
            if statement.lower().startswith("drop schema")
            else super().execute(statement, parameters)
        )
        if statement == "drop schema IDENTIFIER(%s) cascade":
            self.just_swapped = False
        if "information_schema.schemata" in statement and "schema_owner" in statement:
            rows = [(row[0], self.schema_owners.get(row[0], "BUILDER")) for row in rows]
        return rows

    def drop_schema_shim(self, statement: str, parameters: tuple = ()) -> list[tuple]:
        # Fakesnow 0.12.1 drops first, then fails while DESCRIBE-ing DROP's result.
        try:
            return super().execute(statement, parameters)
        except snowflake.connector.ProgrammingError as error:
            if error.errno != 1003 or "DESCRIBE DROP SCHEMA" not in str(error):
                raise
            schema = (
                parameters[0]
                if parameters
                else sqlglot.parse_one(statement, read="snowflake").this.name
            )
            if super().execute(
                "select schema_name from information_schema.schemata "
                "where schema_name=%s",
                (schema,),
            ):
                raise
            return []

    def _replace_schema(self, schema: str, definitions: list[tuple]) -> None:
        self.execute(
            SQL("drop schema if exists {} cascade")
            .format(Identifier(schema))
            .as_string()
        )
        self.execute(SQL("create schema {}").format(Identifier(schema)).as_string())
        for (definition,) in definitions:
            query = sqlglot.parse_one(definition, read="snowflake")
            table = query.find(sqlglot.exp.Table)
            assert table is not None
            table.set("db", sqlglot.exp.to_identifier(schema, quoted=True))
            self.execute(query.sql(dialect="snowflake"))

    def swap_schemas(self, a: str, b: str) -> None:
        if self.crash == "before":
            raise RuntimeError("before")
        # Fakesnow has no SWAP: a missing stage must fail before our rebuild,
        # otherwise the stand-in would empty MARTS instead of refusing.
        if not self.execute(
            "select schema_name from information_schema.schemata where schema_name=%s",
            (b,),
        ):
            raise snowflake.connector.ProgrammingError("Swap staging schema is missing")
        select = (
            "select view_definition from information_schema.views "
            "where table_schema=%s order by table_name"
        )
        old, staged = self.execute(select, (a,)), self.execute(select, (b,))
        self._replace_schema(a, staged)
        self._replace_schema(b, old)
        self.swaps += 1
        self.just_swapped = True
        if self.crash == "after":
            raise RuntimeError("after")

    def warehouse_guards(self, warehouse: str) -> tuple[int, str | None]:
        self.statements.append("check_guards")
        return 60, "budget"

    def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
        if statement == cloud_sql.SNOWFLAKE_ROLE_GRANTS:
            return []
        return super().show(statement, parameters)

    def close(self) -> None:
        # The fixture owns the connection across the warehouse's short sessions.
        return None


class PublishingWarehouse(SnowflakeWarehouse):
    context: JobContext

    def __init__(self, connection: Any) -> None:
        super().__init__(**SETTINGS)
        self.driver = SwapStandInDriver(connection)

    def driver_for(self, user: str, role: str, key_variable: str) -> SwapStandInDriver:
        return self.driver


@pytest.fixture
def serving(fakesnow: Any, context: JobContext) -> Iterator[PublishingWarehouse]:
    # The fakesnow server is shared by the session, and other tests leave
    # schemas in ANALYTICS. A database of its own makes every catalog query
    # here see only what this test published. fakesnow cannot drop a
    # database; the session's server goes with it.
    database = f"SERVING_{uuid.uuid4().hex[:12].upper()}"
    cursor = fakesnow.cursor()
    cursor.execute("CREATE DATABASE IDENTIFIER(%s)", (database,))
    try:
        cursor.execute("USE DATABASE IDENTIFIER(%s)", (database,))
        # Fakesnow does not expand IDENTIFIER in CREATE SCHEMA.
        cursor.execute("CREATE SCHEMA PUBLIC")
        cursor.execute("USE SCHEMA PUBLIC")
        adapter = PublishingWarehouse(fakesnow)
        adapter.database = database
        adapter.context = context
        context._warehouse = adapter
        assert context.warehouse is adapter
        yield adapter
    finally:
        cursor.execute("USE DATABASE ANALYTICS")
        cursor.execute("USE SCHEMA PUBLIC")


def manifest(*names: str) -> dict:
    return {
        "metadata": {"project_name": "sample"},
        "nodes": {
            name: {
                "resource_type": "model",
                "package_name": "sample",
                "fqn": ["sample", "marts", name],
                "alias": name,
                "config": {"materialized": "table"},
            }
            for name in names
        },
    }


def built(
    adapter: PublishingWarehouse,
    value: int = 1,
    *,
    run: str | None = None,
    names: tuple[str, ...] = ("FCT", "DIM"),
) -> str:
    run = run or recorded_run(adapter.context)
    schema = Identifier(run_schema(run).upper())
    adapter.driver.execute(
        SQL("create schema if not exists {}").format(schema).as_string()
    )
    for name in names:
        adapter.driver.execute(
            SQL("create or replace table {}.{} as select %s as ORDER_ID")
            .format(schema, Identifier(name))
            .as_string(),
            (value,),
        )
    return run


def staged_rows(adapter: PublishingWarehouse, name: str = "FCT") -> list[tuple]:
    return adapter.driver.execute(
        SQL("select * from {}.{}")
        .format(Identifier(staged_schema(adapter._run_id)), Identifier(name))
        .as_string()
    )


def publish(
    adapter: PublishingWarehouse,
    run: str,
    *,
    empty: bool = False,
    marts: dict | None = None,
) -> None:
    publish_built(
        adapter.context, run, empty=empty, manifest=marts or manifest("fct", "dim")
    )


def rollback(
    adapter: PublishingWarehouse, *, expected: tuple[str, str] | None = None
) -> str:
    target = adapter.rollback(expected=expected)
    adapter.context.record_step(
        "rollback",
        "rollback",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
        detail={"run_id": target},
    )
    record_cleanup(adapter.context, "rollback_cleanup", target, adapter.cleanup_stage)
    return target
