import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
import logging
import os
import re
import uuid
from collections import defaultdict
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, closing, contextmanager
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from typing import Any, Literal, Protocol

import dlt
import snowflake.connector
import sqlglot
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from dlt.common.destination import Destination, TLoaderFileFormat
from dlt.destinations.impl.snowflake.configuration import SnowflakeCredentials
from psycopg.sql import SQL, Identifier
from sqlglot import exp
from sqlglot.errors import SqlglotError

from metrics_book.output.codes import SYNC_WAREHOUSE_UNSUPPORTED
from metrics_book.project import WarehouseConfig
from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.warehouses import (
    SERVED_SCHEMA,
    ChildEnvironment,
    OrphanAnswer,
    PrunedGenerations,
    PrunePlan,
    QueryPlan,
    StoragePart,
    StorageReport,
    WarehouseChildMonitor,
    WarehouseError,
    WarehouseRefusal,
    environment,
    manifest_marts,
    plain_setting,
    refuse_credential_in_image_build,
    refuse_unknown_settings,
    refuse_unless_run_id,
    require_export_models,
    threads,
)
from metrics_book_runner.warehouses import cloud_sql as sql
from metrics_book_runner.warehouses.diagnostics import bounded_plan, validate_sql
from metrics_book_runner.warehouses.export import (
    SYNC_UNSUPPORTED,
    PublishedInput,
    PublishedReader,
    ReadLease,
)
from metrics_book_runner.warehouses.pruning import (
    Catalog,
    PruneBlockerError,
    PruningWarehouse,
    Relation,
)
from metrics_book_runner.warehouses.resource_policy import (
    refuse_unmetered,
    reserve,
)
from metrics_book_runner.warehouses.run_schemas import (
    ServedRun,
    check_rollback,
    kept_after,
    newest_nonempty,
    replay_publications,
    run_schema,
    write_credentialed_data_source,
    write_outbound_hosts,
)

# Use the job id so concurrent publications never share a staging schema.
STAGED_PREFIX = "MARTS__STAGED__"
STAGED_SCHEMA = re.compile(rf"{STAGED_PREFIX}[0-9A-F]{{32}}")
MARKER_ALIAS = "_mb_served_run"
OWNER_VARIABLE = "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"
READER_VARIABLE = "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY"
READER_CREDENTIAL = ("private_key", READER_VARIABLE)
DBT_KEY_NAME = "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY"
PLATFORM_DETECTION = "SNOWFLAKE_DISABLE_PLATFORM_DETECTION"
BENCHMARK_ENVIRONMENT: frozenset[str] = frozenset()
PRUNE_SHOW_LIMIT = 10_000
SETTINGS = frozenset(
    {
        "account",
        "database",
        "warehouse",
        "owner_user",
        "owner_role",
        "reader_user",
        "reader_role",
        "statement_timeout_seconds",
        "max_chain_runs_per_day",
        "threads",
        "extra_outbound_hosts",
    }
)


def child_environment(kind: str, declared: set[str]) -> ChildEnvironment:
    if kind == "dlt_pipeline":
        return ChildEnvironment(inherited=frozenset({OWNER_VARIABLE}))
    return ChildEnvironment(supplied=frozenset({DBT_KEY_NAME, PLATFORM_DETECTION}))


class SnowflakeDriver(Protocol):
    def execute(
        self, sql: str, parameters: Sequence[object] = ()
    ) -> list[tuple[Any, ...]]: ...
    def show(
        self, sql: str, parameters: Sequence[object] = ()
    ) -> list[dict[str, Any]]: ...
    def swap_schemas(self, a: str, b: str) -> None: ...
    def explain(self, sql: str) -> list[tuple[Any, ...]]: ...
    def warehouse_guards(self, warehouse: str) -> tuple[int, str | None]: ...
    def close(self) -> None: ...


class ConnectorDriver:
    def __init__(
        self, connection: Any, *, admit_query: Callable[[], None] | None = None
    ) -> None:
        self.connection = connection
        self.admit_query = admit_query

    def execute(
        self, sql: str, parameters: Sequence[object] = ()
    ) -> list[tuple[Any, ...]]:
        if self.admit_query is not None:
            self.admit_query()
        with self.connection.cursor() as cursor:
            cursor.execute(sql, tuple(parameters))
            return list(cursor.fetchall())

    def swap_schemas(self, a: str, b: str) -> None:
        self.execute(sql.snowflake_swap(a.lower(), b.lower()))

    def show(self, sql: str, parameters: Sequence[object] = ()) -> list[dict[str, Any]]:
        if self.admit_query is not None:
            self.admit_query()
        with self.connection.cursor() as cursor:
            cursor.execute(sql, tuple(parameters))
            columns = [column[0].lower() for column in cursor.description]
            return [dict(zip(columns, row, strict=True)) for row in cursor.fetchall()]

    def explain(self, query: str) -> list[tuple[Any, ...]]:
        return self.execute(sql.snowflake_explain(query))

    def warehouse_guards(self, warehouse: str) -> tuple[int, str | None]:
        seconds = self.execute(sql.SNOWFLAKE_TIMEOUT, (warehouse,))[0][1]
        rows = self.show(sql.SNOWFLAKE_WAREHOUSES, (warehouse,))
        monitor = next(
            (
                row["resource_monitor"]
                for row in rows
                if row["name"].upper() == warehouse.upper()
            ),
            None,
        )
        if monitor and monitor.lower() == "null":
            monitor = None
        return int(seconds), monitor or None

    def close(self) -> None:
        self.connection.close()


class PruneConnection:
    def __init__(self, driver: SnowflakeDriver) -> None:
        self.driver = driver
        self.rows: list[tuple[Any, ...]] = []

    def execute(
        self, statement: str, parameters: Sequence[object] = ()
    ) -> "PruneConnection":
        self.rows = self.driver.execute(statement, parameters)
        return self

    def fetchall(self) -> list[tuple[Any, ...]]:
        rows, self.rows = self.rows, []
        return rows


class SnowflakeWarehouse(PruningWarehouse):
    type = "snowflake"
    sql_dialect = "snowflake"
    dlt_loader_file_format: TLoaderFileFormat = "jsonl"
    prune_driver_errors = (snowflake.connector.errors.Error,)
    prune_transactional = False
    prune_keep_schemas = True

    def __init__(
        self,
        *,
        account: str,
        database: str,
        warehouse: str,
        owner_user: str,
        owner_role: str,
        reader_user: str,
        reader_role: str,
        statement_timeout_seconds: int,
        max_chain_runs_per_day: int,
        threads: int = 4,
        extra_outbound_hosts: Sequence[str] = (),
    ) -> None:
        self.account, self.database, self.warehouse = account, database, warehouse
        self.owner_user, self.owner_role = owner_user, owner_role
        self.reader_user, self.reader_role = reader_user, reader_role
        self.statement_timeout_seconds, self.threads = (
            statement_timeout_seconds,
            threads,
        )
        self.extra_outbound_hosts = extra_outbound_hosts
        for field, owner, reader in (
            ("reader_user", owner_user, reader_user),
            ("reader_role", owner_role, reader_role),
        ):
            if owner.upper() == reader.upper():
                raise WarehouseRefusal(
                    "warehouse_reader_is_owner",
                    field=f"warehouse.settings.{field}",
                    value=reader,
                    rule="Reader and owner identities must differ.",
                    suggestion="Create a separate user and role for served marts only.",
                )

    def driver_for(self, user: str, role: str, key_variable: str) -> SnowflakeDriver:
        connection = self._run_connection

        def admit_query() -> None:
            if connection is not None:
                reserve(connection, self.type, max(60, self.statement_timeout_seconds))

        os.environ[PLATFORM_DETECTION] = "true"
        refuse_shared_keys()
        key = private_key(key_variable)
        return ConnectorDriver(
            snowflake.connector.connect(
                account=self.account,
                user=user,
                role=role,
                database=self.database,
                private_key=key,
                network_timeout=2 * self.statement_timeout_seconds,
                session_parameters=self._session_parameters(),
            ),
            admit_query=admit_query if connection is not None else None,
        )

    def _session_parameters(self) -> dict[str, object]:
        return {
            "STATEMENT_TIMEOUT_IN_SECONDS": self.statement_timeout_seconds,
            "STATEMENT_QUEUED_TIMEOUT_IN_SECONDS": self.statement_timeout_seconds,
            "QUERY_TAG": "metrics_book",
        }

    def monitor_child(self, kind: str) -> WarehouseChildMonitor | None:
        from metrics_book_runner.warehouses.snowflake_pipeline import (
            monitor_snowflake_child,
        )

        return monitor_snowflake_child(self, kind)

    def dlt_destination(self, held_bytes: int = 0) -> Destination[Any, Any]:
        os.environ[PLATFORM_DETECTION] = "true"
        self._guards()
        credentials = SnowflakeCredentials()
        credentials.update(
            {
                "host": self.account,
                "username": self.owner_user,
                "role": self.owner_role,
                "database": self.database,
                "warehouse": self.warehouse,
                "private_key": environment(OWNER_VARIABLE),
                "query": {"session_parameters": self._session_parameters()},
            }
        )
        credentials.resolve()
        return dlt.destinations.snowflake(
            credentials=credentials, query_tag="metrics_book"
        )

    def dlt_read_destination(self) -> Destination[Any, Any]:
        return self.dlt_destination()

    def orphaned_keys(
        self, record_table: str, model: str, column: str, limit: int
    ) -> OrphanAnswer:
        self.confirm_prune_locks()
        raw = sql.snowflake_relation("raw_records", record_table)
        entity = sql.snowflake_relation(run_schema(self._run_id), model)
        key = Identifier(sql.refuse_name(column).upper()).as_string()
        with self._serving_session() as driver:
            (row,) = driver.execute(
                SQL(
                    'with orphan as (select distinct r."_ENTITY_KEY" value from {} r '
                    'where r."_ENTITY_KEY" is not null and not exists '
                    "(select 1 from {} e "
                    'where cast(e.{} as varchar)=r."_ENTITY_KEY")), '
                    "total as (select count(*) as n from orphan), "
                    "keys as (select value from orphan "
                    "order by value limit %s) "
                    "select total.n, array_agg(keys.value) within group "
                    "(order by keys.value) from total left join keys on true "
                    "group by total.n"
                )
                .format(SQL(raw), SQL(entity), SQL(key))
                .as_string(),
                (limit,),
            )
        keys = json.loads(row[1]) if isinstance(row[1], str) else row[1]
        return OrphanAnswer(int(row[0]), tuple(keys))

    def dbt_target(self) -> dict[str, object]:
        return {
            "type": self.type,
            "account": self.account,
            "user": self.owner_user,
            "role": self.owner_role,
            "database": self.database,
            "warehouse": self.warehouse,
            "schema": "public",
            "threads": self.threads,
            "query_tag": "metrics_book",
            "private_key": "{{ env_var('DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY') }}",
        }

    def _guards(self) -> None:
        try:
            self._check_guards()
        except snowflake.connector.Error:
            raise WarehouseRefusal(
                "warehouse_guards_failed",
                field="warehouse.settings.owner_role",
                value=None,
                rule="Warehouse spend guards and role grants must be readable.",
                suggestion="Grant the owner role visibility of its spend guards.",
            ) from None

    def _check_guards(self) -> None:
        with closing(
            self.driver_for(self.owner_user, self.owner_role, OWNER_VARIABLE)
        ) as driver:
            seconds, monitor = driver.warehouse_guards(self.warehouse)
            roles, checked = [self.owner_role, "PUBLIC"], set()
            while roles:
                role = roles.pop()
                if role.upper() in checked:
                    continue
                checked.add(role.upper())
                for grant in driver.show(sql.SNOWFLAKE_ROLE_GRANTS, (role,)):
                    kind, privilege, name = (
                        grant["granted_on"].upper(),
                        grant["privilege"].upper(),
                        grant["name"],
                    )
                    if kind == "ROLE":
                        roles.append(name)
                    if kind == "WAREHOUSE" and (
                        (
                            privilege == "USAGE"
                            and name.upper() != self.warehouse.upper()
                        )
                        or (
                            privilege in {"MODIFY", "OWNERSHIP"}
                            and name.upper() == self.warehouse.upper()
                        )
                    ):
                        raise WarehouseRefusal(
                            "warehouse_unsafe_grants",
                            field="warehouse.settings.owner_role",
                            value=f"{privilege} on {name}",
                            rule="The build role must use only its guarded warehouse."
                            " It cannot modify its guards.",
                            suggestion="Revoke other warehouse USAGE. Revoke this"
                            " warehouse's MODIFY and OWNERSHIP from the role,"
                            " inherited roles and PUBLIC.",
                        )
        if seconds <= 0 or seconds > self.statement_timeout_seconds:
            raise WarehouseRefusal(
                "warehouse_no_statement_timeout",
                field="warehouse.settings.warehouse",
                value=seconds,
                rule="Warehouse timeout must be positive and within its limit.",
                suggestion=f"Set the warehouse statement timeout to "
                f"{self.statement_timeout_seconds} seconds.",
            )
        if not monitor or monitor.lower() == "null":
            raise WarehouseRefusal(
                "warehouse_no_resource_monitor",
                field="warehouse.settings.warehouse",
                value=monitor,
                rule="The warehouse must have a resource monitor.",
                suggestion="Attach a resource monitor before running dbt.",
            )

    def dbt_environment(self, run_id: str) -> dict[str, str]:
        self._guards()
        return {DBT_KEY_NAME: environment(OWNER_VARIABLE), PLATFORM_DETECTION: "true"}

    def dbt_catalog_environment(self, run_id: str | None = None) -> dict[str, str]:
        run_id = run_id or self.current_run()
        if run_id is None:
            raise WarehouseRefusal(
                "warehouse_no_served_run",
                field="warehouse",
                value=None,
                rule="A catalog requires a published run.",
                suggestion="Publish a successful build first.",
            )
        return {"MB_RUN_ID": run_id, **self.dbt_environment(run_id)}

    def refuse_unsafe_build_file(self) -> None:
        # The build is on the warehouse's servers, not a file a step can plant at.
        pass

    def anfra_data_source(self) -> dict[str, object]:
        return {
            "type": self.type,
            "settings": {"statement_timeout_ms": self.statement_timeout_seconds * 1000},
            "connection": {
                "host": self.account + ".snowflakecomputing.com",
                "authenticator": "SNOWFLAKE_JWT",
                "port": 443,
                "user": self.reader_user,
                "dbname": self.database,
                "warehouse": self.warehouse,
            },
        }

    def prepare_serving(self, manifest_path: Path, out_dir: Path) -> None:
        write_credentialed_data_source(
            out_dir, self.anfra_data_source(), *READER_CREDENTIAL
        )
        write_outbound_hosts(
            out_dir,
            {
                self.account + ".snowflakecomputing.com",
                "ocsp.snowflakecomputing.com",
                *self.extra_outbound_hosts,
            },
        )

    def explain(self, sql: str) -> QueryPlan:
        try:
            statements = sqlglot.parse(sql, read=self.sql_dialect)
        except SqlglotError:
            raise WarehouseError("explain_sql") from None
        if len(statements) != 1 or not isinstance(statements[0], exp.Query):
            raise WarehouseError("explain_sql")
        with closing(
            self.driver_for(self.reader_user, self.reader_role, READER_VARIABLE)
        ) as driver:
            return QueryPlan(sql, "json", bounded_plan(json.dumps(driver.explain(sql))))

    def explain_model(self, sql: str) -> QueryPlan:
        validate_sql(sql, self.sql_dialect)
        try:
            with closing(
                self.driver_for(self.owner_user, self.owner_role, OWNER_VARIABLE)
            ) as driver:
                rows = driver.explain(sql)
        except snowflake.connector.Error:
            raise WarehouseError("diagnostics_failed") from None
        return QueryPlan(sql, "json", bounded_plan(json.dumps(rows)))

    def storage(self) -> StorageReport:
        sizes: dict[str, int] = defaultdict(int)
        with closing(
            self.driver_for(self.owner_user, self.owner_role, OWNER_VARIABLE)
        ) as driver:
            for row in driver.show(sql.SNOWFLAKE_TABLES, (self.database,)):
                sizes[row["schema_name"]] += int(row["bytes"] or 0)
        return StorageReport(
            tuple(
                StoragePart("schema", name, size)
                for name, size in sorted(sizes.items())
            )
        )

    def benchmark_environment(
        self, run_id: str
    ) -> AbstractContextManager[Mapping[str, str]]:
        raise self._benchmark_refusal()

    def benchmark_size_bytes(self) -> int:
        raise self._benchmark_refusal()

    def _benchmark_refusal(self) -> WarehouseRefusal:
        return WarehouseRefusal(
            "benchmark_warehouse_bills",
            field="warehouse.type",
            value=self.type,
            rule="Cloud benchmarks spend money.",
            suggestion="Run sample benchmarks on a local warehouse.",
        )

    def _staged_schemas(self, driver: SnowflakeDriver) -> list[str]:
        return [
            schema
            for schema, owner in driver.execute(
                "select schema_name,schema_owner from information_schema.schemata "
                "where schema_name like %s",
                ("MARTS__STAGED__%",),
            )
            if STAGED_SCHEMA.fullmatch(schema) and self._owned(owner)
        ]

    def _drop_schema(self, driver: SnowflakeDriver, schema: str) -> None:
        self.confirm_prune_locks()
        driver.execute("drop schema IDENTIFIER(%s) cascade", (schema,))

    def _remove_stale_staging(self, driver: SnowflakeDriver, own: str) -> None:
        for schema in self._staged_schemas(driver):
            if schema != own:
                self._drop_schema(driver, schema)

    def _cleanup_staging(self, driver: SnowflakeDriver, own: str) -> None:
        try:
            if own in self._staged_schemas(driver):
                self._drop_schema(driver, own)
        except WarehouseError:
            logging.getLogger(__name__).warning(
                "Leave staging for the next lock holder"
            )

    @contextmanager
    def _serving_session(self, *, write: bool = False) -> Iterator[SnowflakeDriver]:
        own = staged_schema(self._run_id) if write else ""
        self._guards()
        with closing(
            self.driver_for(self.owner_user, self.owner_role, OWNER_VARIABLE)
        ) as driver:
            if write:
                # Treat the switch as a single operation at admission.
                refuse_unmetered(self._run_connection, self.type, "publish or rollback")
                if isinstance(driver, ConnectorDriver):
                    driver.admit_query = None
            driver.execute("USE WAREHOUSE IDENTIFIER(%s)", (self.warehouse,))
            if write:
                self._current(driver)
                self._remove_stale_staging(driver, own)
            try:
                yield driver
            except BaseException:
                if write:
                    self._cleanup_staging(driver, own)
                raise

    def _relations(self, driver: SnowflakeDriver, schema: str) -> list[str]:
        return [
            row[0]
            for row in driver.execute(
                "select table_name from information_schema.tables "
                "where table_schema=%s union select table_name "
                "from information_schema.views where table_schema=%s "
                "order by table_name",
                (schema, schema),
            )
        ]

    def _foreign_marts(self, schema: str = "MARTS") -> WarehouseRefusal:
        return WarehouseRefusal(
            "publish_foreign_marts",
            field="schema",
            value=schema,
            rule=f"{schema} needs the configured owner and MARTS a single run marker.",
            suggestion=f"Rename the foreign {schema} schema before publishing.",
        )

    def _owned(self, owner: object) -> bool:
        return isinstance(owner, str) and owner.upper() == self.owner_role.upper()

    def _own_schema_exists(self, driver: SnowflakeDriver, schema: str) -> bool:
        rows = driver.execute(
            "select schema_name,schema_owner from information_schema.schemata "
            "where schema_name=%s",
            (schema,),
        )
        if rows and not self._owned(rows[0][1]):
            raise self._foreign_marts(schema)
        return bool(rows)

    def _current(self, driver: SnowflakeDriver) -> str | None:
        if not self._own_schema_exists(driver, SERVED_SCHEMA.upper()):
            return None
        try:
            rows = driver.execute('select RUN_ID from "MARTS"."_MB_SERVED_RUN"')
        except snowflake.connector.Error as error:
            if error.errno == 2003 or error.sqlstate == "42S02":
                raise self._foreign_marts() from None
            raise WarehouseRefusal(
                "publish_marker_read_failed",
                field="MARTS._MB_SERVED_RUN",
                value=type(error).__name__,
                rule="The served marker could not be read.",
                suggestion="Check warehouse availability and permissions, then retry.",
            ) from None
        if len(rows) != 1 or not isinstance(rows[0][0], str):
            raise self._foreign_marts()
        try:
            run_id = uuid.UUID(rows[0][0])
        except ValueError:
            raise self._foreign_marts() from None
        if str(run_id) != rows[0][0] or run_id.version not in range(1, 9):
            raise self._foreign_marts()
        return str(run_id)

    def _served(self, driver: SnowflakeDriver, actual: str) -> ServedRun:
        if not self._own_schema_exists(driver, run_schema(actual).upper()):
            return ServedRun(actual, False, ())
        names = tuple(
            name.lower()
            for name in self._relations(driver, "MARTS")
            if name != "_MB_SERVED_RUN"
        )
        return ServedRun(actual, not names, names)

    def served_marts(self) -> ServedRun | None:
        with self._serving_session() as driver:
            actual = self._current(driver)
            return self._served(driver, actual) if actual is not None else None

    def _history(self, driver: SnowflakeDriver, actual: str | None) -> list[ServedRun]:
        assert self._run_connection is not None
        return replay_publications(
            self._run_connection, self._served(driver, actual) if actual else None
        )

    def _stage(self, driver: SnowflakeDriver, run: ServedRun) -> None:
        staged = staged_schema(self._run_id)
        schema = run_schema(run.run_id).upper()
        built = self._relations(driver, schema)
        names = tuple(name.upper() for name in run.marts)
        if run.empty and built:
            raise WarehouseRefusal(
                "publish_marts_mismatch",
                field="empty",
                value=built,
                rule="empty manifest disagrees with built marts.",
                suggestion="Rebuild this run with no marts or publish its manifest.",
            )
        if not run.empty and (not built or not names):
            raise WarehouseRefusal(
                "publish_no_marts",
                field="schema",
                value=schema,
                rule="The run schema and manifest must hold marts.",
                suggestion="Build and publish a successful run first.",
            )
        missing = sorted(set(names) - set(built))
        if missing:
            raise WarehouseRefusal(
                "publish_marts_mismatch",
                field="marts",
                value=missing,
                rule=f"missing marts {', '.join(missing)}.",
                suggestion="Restore the manifest's built marts.",
            )
        if self._own_schema_exists(driver, staged):
            self._drop_schema(driver, staged)
        driver.execute(SQL("create schema {}").format(Identifier(staged)).as_string())
        for name in names:
            columns = [
                row[0]
                for row in driver.execute(
                    "select column_name from information_schema.columns "
                    "where table_schema=%s and table_name=%s order by ordinal_position",
                    (schema, name),
                )
            ]
            for column in columns:
                if column != column.upper():
                    raise WarehouseRefusal(
                        "publish_column_case",
                        field="column_name",
                        value=column,
                        rule="Built mart columns must be upper case.",
                        suggestion="Build marts with unquoted column names.",
                    )
            driver.execute(
                SQL("create view {}.{} ({}) as select {} from {}.{}")
                .format(
                    Identifier(staged),
                    Identifier(name),
                    SQL(", ").join(Identifier(column.lower()) for column in columns),
                    SQL(", ").join(Identifier(column) for column in columns),
                    Identifier(schema),
                    Identifier(name),
                )
                .as_string()
            )
        driver.execute(
            SQL('CREATE VIEW {}."_MB_SERVED_RUN" AS SELECT %s AS RUN_ID')
            .format(Identifier(staged))
            .as_string(),
            (run.run_id,),
        )
        driver.execute(
            SQL("grant usage on schema {} to role IDENTIFIER(%s)")
            .format(Identifier(staged))
            .as_string(),
            (self.reader_role,),
        )
        driver.execute(
            SQL("grant select on all views in schema {} to role IDENTIFIER(%s)")
            .format(Identifier(staged))
            .as_string(),
            (self.reader_role,),
        )

    def _switch(self, driver: SnowflakeDriver) -> None:
        staged = staged_schema(self._run_id)
        exists = self._own_schema_exists(driver, SERVED_SCHEMA.upper())
        self.confirm_prune_locks()
        if exists:
            driver.swap_schemas("MARTS", staged)
        else:
            driver.execute(
                SQL('alter schema {} rename to "MARTS"')
                .format(Identifier(staged))
                .as_string()
            )

    def publish(
        self,
        run_id: str,
        *,
        empty: bool = False,
        manifest: Mapping[str, object] | None = None,
        export_models: Collection[str],
        tables_later: bool = False,  # Only duckdb serves tables.
        replace_served: bool = False,  # And only duckdb builds part of a project.
    ) -> None:
        # No export is read on this warehouse, so export_models is ignored.
        require_export_models(export_models)
        refuse_unmetered(self._run_connection, self.type, "publish")
        refuse_unless_run_id(run_id)
        try:
            names = () if empty else manifest_marts(manifest)
        except WarehouseError:
            raise WarehouseRefusal(
                "publish_manifest_invalid",
                field="manifest.nodes.alias",
                value=None,
                rule="The manifest must identify valid mart aliases.",
                suggestion="Use distinct lower snake case aliases in the dbt manifest.",
            ) from None
        for name in names:
            if not is_mart_alias(name):
                raise WarehouseRefusal(
                    "publish_manifest_invalid",
                    field="manifest.nodes.alias",
                    value=name,
                    rule="A mart alias must match [a-z_][a-z0-9_]*, which keeps two "
                    f"aliases from folding to one view, and cannot be {MARKER_ALIAS}.",
                    suggestion="Rename the model's alias, for example fct_orders.",
                )
        with self._serving_session(write=True) as driver:
            self._stage(driver, ServedRun(run_id, empty, names))
            self._switch(driver)

    def read_published(
        self,
        source: PublishedInput,
        lease: ReadLease,
        *,
        preflight_seconds: int = 60,
        batch_rows: int = 128,
    ) -> AbstractContextManager[PublishedReader]:
        raise WarehouseRefusal(
            SYNC_WAREHOUSE_UNSUPPORTED,
            field=SYNC_UNSUPPORTED[0],
            value=self.type,
            rule=SYNC_UNSUPPORTED[1],
            suggestion=SYNC_UNSUPPORTED[2],
        )

    def prune_published(self, *, dry_run: bool = False) -> PrunedGenerations:
        # retain() removes old run schemas after each recorded publish.
        return PrunedGenerations()

    def remove_stale_staging(self) -> int:
        # Publish removes stale staged schemas while it holds the publication lock.
        return 0

    def retain(self, run_id: str) -> None:
        with self._serving_session() as driver:
            actual = self._current(driver)
            history = self._history(driver, actual)
            kept = {*kept_after(history), run_id}
            schemas = {run_schema(keep).upper() for keep in kept}
            for schema, owner in driver.execute(
                "select schema_name,schema_owner from information_schema.schemata"
            ):
                if self._owned(owner) and (
                    STAGED_SCHEMA.fullmatch(schema)
                    or (
                        re.fullmatch(r"MARTS__[0-9A-F]{12}", schema)
                        and schema not in schemas
                    )
                ):
                    self._drop_schema(driver, schema)

    def cleanup_stage(self) -> None:
        with self._serving_session() as driver:
            own = staged_schema(self._run_id)
            if own in self._staged_schemas(driver):
                self._drop_schema(driver, own)

    def current_run(self) -> str | None:
        with self._serving_session() as driver:
            return self._current(driver)

    def rollback_target(self) -> tuple[str, str]:
        with self._serving_session() as driver:
            actual = self._current(driver)
            history = self._history(driver, actual)
            previous = newest_nonempty(history) if actual else None
            if previous is None or actual is None:
                raise WarehouseError(
                    "rollback_no_nonempty_run: build and publish a successful run first"
                )
            return actual, previous

    def rollback(self, *, expected: tuple[str, str] | None = None) -> str:
        refuse_unmetered(self._run_connection, self.type, "rollback")
        with self._serving_session(write=True) as driver:
            actual = self._current(driver)
            history = self._history(driver, actual)
            _, previous = check_rollback(history, actual, expected)
            if actual != previous:
                target = next(run for run in history if run.run_id == previous)
                try:
                    self._stage(driver, target)
                except WarehouseRefusal:
                    raise WarehouseError("rollback_empty_target") from None
                self._switch(driver)
            return previous

    @contextmanager
    def prune_session(self, *, write: bool) -> Iterator[PruneConnection]:
        """DDL autocommits, so an interrupted apply can leave partial drops."""
        self._guards()
        with closing(
            self.driver_for(self.owner_user, self.owner_role, OWNER_VARIABLE)
        ) as driver:
            # SHOW needs no compute; reading dlt's version table does.
            try:
                driver.execute("USE WAREHOUSE IDENTIFIER(%s)", (self.warehouse,))
            except snowflake.connector.Error as error:
                raise PruneBlockerError(
                    "prune_privilege"
                    if error.errno == 3001
                    else "prune_unresolved_dependent",
                    "USE WAREHOUSE IDENTIFIER(%s)",
                ) from error
            yield PruneConnection(driver)

    def prune_schema_exists(self, connection: PruneConnection, schema: str) -> bool:
        return any(
            row["name"].lower() == schema
            for row in self._prune_show(connection, "SHOW SCHEMAS")
        )

    def prune_clock(self, connection: PruneConnection) -> datetime:
        rows = connection.execute("SELECT CURRENT_TIMESTAMP()").fetchall()
        if not rows or not rows[0] or not isinstance(rows[0][0], datetime):
            raise WarehouseError("prune_time_unreadable")
        return rows[0][0]

    def prune_created_at(
        self, connection: PruneConnection, relation: Relation
    ) -> datetime | None:
        return self.prune_catalog(
            connection, resolve_dependencies=False
        ).created_at.get(relation)

    def _prune_show(
        self, connection: PruneConnection, statement: str
    ) -> list[dict[str, Any]]:
        try:
            rows = connection.driver.show(statement)
        except snowflake.connector.errors.Error as error:
            raise PruneBlockerError(
                "prune_privilege"
                if error.errno == 3001
                else "prune_unresolved_dependent",
                statement,
            ) from error
        # SHOW can silently truncate. A full page cannot authorize deletion.
        if len(rows) >= PRUNE_SHOW_LIMIT:
            raise PruneBlockerError("prune_unresolved_dependent", statement)
        return rows

    def prune_catalog(
        self, connection: PruneConnection, *, resolve_dependencies: bool = True
    ) -> Catalog:
        def name(value: str) -> str:
            return value.lower() if value.isupper() else value

        objects = self._prune_show(connection, "SHOW TERSE OBJECTS IN DATABASE")
        created_at = {
            (name(row["schema_name"]), name(row["name"])): row.get("created_on")
            for row in objects
        }
        if any(
            created is not None and not isinstance(created, datetime)
            for created in created_at.values()
        ):
            raise WarehouseError("prune_time_unreadable")
        relations = {
            (name(row["schema_name"]), name(row["name"])): {
                "TABLE": "table",
                "VIEW": "view",
            }.get(row["kind"], "other")
            for row in objects
        }
        schemas = frozenset(
            name(row["name"]) for row in self._prune_show(connection, "SHOW SCHEMAS")
        )
        definitions: dict[tuple[str, str], str] = {}
        if resolve_dependencies:
            for statement in (
                "SHOW USER FUNCTIONS IN DATABASE",
                "SHOW USER PROCEDURES IN DATABASE",
                "SHOW STREAMS IN DATABASE",
                "SHOW TASKS IN DATABASE",
                "SHOW DYNAMIC TABLES IN DATABASE",
            ):
                rows = self._prune_show(connection, statement)
                if rows:
                    raise PruneBlockerError(
                        "prune_unresolved_dependent",
                        rows[0]["schema_name"] + "." + rows[0]["name"],
                    )
            for row in self._prune_show(connection, "SHOW VIEWS IN DATABASE"):
                if row["schema_name"] == "INFORMATION_SCHEMA":
                    continue
                view = name(row["schema_name"]), name(row["name"])
                text = (row.get("text") or "").strip()
                if not text:
                    raise PruneBlockerError(
                        "prune_unresolved_dependent", ".".join(view)
                    )
                definitions[view] = text
        return Catalog(relations, {}, schemas, definitions, created_at)

    def make_prune_plan(
        self,
        connection: PruneConnection,
        entry: DropEntry,
        current: Mapping[str, object],
        active_pipelines: frozenset[str],
    ) -> PrunePlan:
        self.confirm_prune_locks()
        # Quoted lowercase names can equal a reviewed name but DROP targets uppercase.
        for row in self._prune_show(connection, "SHOW TERSE OBJECTS IN DATABASE"):
            schema, name = row["schema_name"], row["name"]
            targeted = (schema.lower(), name.lower()) in entry.relations or (
                schema.lower() in entry.schemas
            )
            if targeted and (schema != schema.upper() or name != name.upper()):
                raise PruneBlockerError("prune_case_mismatch", schema + "." + name)
        for row in self._prune_show(connection, "SHOW SCHEMAS"):
            if (
                row["name"].lower() in entry.schemas
                and row["name"] != row["name"].upper()
            ):
                raise PruneBlockerError("prune_case_mismatch", row["name"])
        plan = super().make_prune_plan(connection, entry, current, active_pipelines)
        return replace(
            plan,
            retained_schemas=tuple(
                schema
                for schema in entry.schemas
                if self.prune_schema_exists(connection, schema)
            ),
        )

    def prune_drop_statement(
        self, kind: Literal["view", "table", "schema"], relation: tuple[str, ...]
    ) -> str:
        template = {
            "view": SQL("DROP VIEW IF EXISTS {}"),
            "table": SQL("DROP TABLE IF EXISTS {} RESTRICT"),
        }[kind]
        return template.format(SQL(sql.snowflake_relation(*relation))).as_string()

    def dlt_version_query(self, schema: str) -> str:
        return (
            SQL('SELECT "SCHEMA" FROM {} ORDER BY "VERSION" DESC LIMIT 1')
            .format(SQL(sql.snowflake_relation(schema, "_dlt_version")))
            .as_string()
        )

    def prune_drop(self, connection: PruneConnection, statement: str) -> None:
        try:
            connection.execute(statement)
        except snowflake.connector.DatabaseError as error:
            raise WarehouseError(
                "prune_privilege" if error.errno == 3001 else "prune_apply_dependency"
            ) from error


def staged_schema(run_id: str) -> str:
    refuse_unless_run_id(run_id)
    return STAGED_PREFIX + uuid.UUID(run_id).hex.upper()


def is_mart_alias(value: object) -> bool:
    return (
        isinstance(value, str)
        and re.fullmatch(r"[a-z_][a-z0-9_]*", value) is not None
        and value != MARKER_ALIAS
    )


def private_key(key_variable: str) -> bytes:
    try:
        pem = environment(key_variable)
        key = serialization.load_pem_private_key(pem.encode(), password=None)
        if not pem.startswith("-----BEGIN PRIVATE KEY-----") or not isinstance(
            key, rsa.RSAPrivateKey
        ):
            raise ValueError
    except (ValueError, TypeError, UnsupportedAlgorithm):
        raise WarehouseRefusal(
            "warehouse_private_key",
            field=key_variable,
            value=None,
            rule=f"{key_variable} must hold an unencrypted PKCS#8 RSA PEM key.",
            suggestion="Set that variable through the secrets provider.",
        ) from None
    return key.private_bytes(
        serialization.Encoding.DER,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )


def refuse_shared_keys() -> None:
    if (
        OWNER_VARIABLE in os.environ
        and READER_VARIABLE in os.environ
        and private_key(OWNER_VARIABLE) == private_key(READER_VARIABLE)
    ):
        raise WarehouseRefusal(
            "warehouse_reader_is_owner",
            field=READER_VARIABLE,
            value=None,
            rule="The reader must have a different private key from the owner.",
            suggestion="Generate a separate key pair for the reader user.",
        )


def write_image_data_source(config: WarehouseConfig, out_dir: Path) -> None:
    write_credentialed_data_source(
        out_dir, image_data_source(config), *READER_CREDENTIAL
    )


def image_data_source(config: WarehouseConfig) -> dict[str, object]:
    """Build the credential-free anfra data source baked into an image."""
    refuse_credential_in_image_build((OWNER_VARIABLE, READER_VARIABLE))
    return warehouse(config).anfra_data_source()


def warehouse(config: WarehouseConfig) -> SnowflakeWarehouse:
    refuse_unknown_settings(config, SETTINGS)
    plain_setting(
        config,
        "account",
        r"[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*",
        code="warehouse_unsafe_setting",
    )
    for name in ("database", "warehouse", "owner_role", "reader_role"):
        plain_setting(
            config, name, r"[A-Za-z_][A-Za-z0-9_$]*", code="warehouse_unsafe_setting"
        )
    for name in ("owner_user", "reader_user"):
        plain_setting(
            config, name, r"[A-Za-z0-9_@.+-]+", code="warehouse_unsafe_setting"
        )
    refuse_shared_keys()
    settings: Any = dict(config.settings)
    settings["threads"] = threads(config)
    return SnowflakeWarehouse(**settings)
