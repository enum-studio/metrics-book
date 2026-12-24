import metrics_book.dlt_json  # noqa: F401

# isort: split
import json
import os
import re
from collections import defaultdict
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, closing, contextmanager
from dataclasses import replace
from datetime import datetime
from typing import Any, Literal, Protocol

import dlt
import snowflake.connector
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from dlt.common.destination import Destination, TLoaderFileFormat
from dlt.destinations.impl.snowflake.configuration import SnowflakeCredentials
from psycopg.sql import SQL, Identifier

from metrics_book.project import WarehouseConfig
from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner.warehouses import (
    ChildEnvironment,
    OrphanAnswer,
    PrunePlan,
    QueryPlan,
    StoragePart,
    StorageReport,
    WarehouseChildMonitor,
    WarehouseError,
    WarehouseRefusal,
    environment,
    plain_setting,
    refuse_unknown_settings,
    threads,
)
from metrics_book_runner.warehouses import cloud_sql as sql
from metrics_book_runner.warehouses.diagnostics import bounded_plan, validate_sql
from metrics_book_runner.warehouses.pruning import (
    Catalog,
    PruneBlockerError,
    PruningWarehouse,
    Relation,
)
from metrics_book_runner.warehouses.resource_policy import reserve
from metrics_book_runner.warehouses.run_schemas import run_schema

OWNER_VARIABLE = "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"
DBT_KEY_NAME = "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY"
PLATFORM_DETECTION = "SNOWFLAKE_DISABLE_PLATFORM_DETECTION"
PRUNE_SHOW_LIMIT = 10_000
SETTINGS = frozenset(
    {
        "account",
        "database",
        "warehouse",
        "owner_user",
        "owner_role",
        "statement_timeout_seconds",
        "max_chain_runs_per_day",
        "threads",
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
        statement_timeout_seconds: int,
        max_chain_runs_per_day: int,
        threads: int = 4,
    ) -> None:
        self.account, self.database, self.warehouse = account, database, warehouse
        self.owner_user, self.owner_role = owner_user, owner_role
        self.statement_timeout_seconds, self.threads = (
            statement_timeout_seconds,
            threads,
        )

    def _driver(self) -> SnowflakeDriver:
        connection = self._run_connection

        def admit_query() -> None:
            if connection is not None:
                reserve(connection, self.type, max(60, self.statement_timeout_seconds))

        os.environ[PLATFORM_DETECTION] = "true"
        key = private_key(OWNER_VARIABLE)
        return ConnectorDriver(
            snowflake.connector.connect(
                account=self.account,
                user=self.owner_user,
                role=self.owner_role,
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
        with self._owner_session() as driver:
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
        with closing(self._driver()) as driver:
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

    def dbt_catalog_environment(self, run_id: str) -> dict[str, str]:
        """The environment for a catalog of run_id's marts, which the caller names:
        no record of the served run is kept in Snowflake."""
        return {"MB_RUN_ID": run_id, **self.dbt_environment(run_id)}

    def refuse_unsafe_build_file(self) -> None:
        # The build is on the warehouse's servers, not a file a step can plant at.
        pass

    def explain_model(self, sql: str) -> QueryPlan:
        validate_sql(sql, self.sql_dialect)
        try:
            with closing(self._driver()) as driver:
                rows = driver.explain(sql)
        except snowflake.connector.Error:
            raise WarehouseError("diagnostics_failed") from None
        return QueryPlan(sql, "json", bounded_plan(json.dumps(rows)))

    def storage(self) -> StorageReport:
        sizes: dict[str, int] = defaultdict(int)
        with closing(self._driver()) as driver:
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
            suggestion="Run mb ops bench on a duckdb copy of this project.",
        )

    @contextmanager
    def _owner_session(self) -> Iterator[SnowflakeDriver]:
        self._guards()
        with closing(self._driver()) as driver:
            driver.execute("USE WAREHOUSE IDENTIFIER(%s)", (self.warehouse,))
            yield driver

    def _owned(self, owner: object) -> bool:
        return isinstance(owner, str) and owner.upper() == self.owner_role.upper()

    def drop_run_schemas(self, kept: Collection[str]) -> None:
        """Drops each run schema the build role owns whose run is not in kept."""
        schemas = {run_schema(run_id).upper() for run_id in kept}
        with self._owner_session() as driver:
            for schema, owner in driver.execute(
                "select schema_name,schema_owner from information_schema.schemata"
            ):
                if (
                    self._owned(owner)
                    and re.fullmatch(r"MARTS__[0-9A-F]{12}", schema)
                    and schema not in schemas
                ):
                    self.confirm_prune_locks()
                    driver.execute("drop schema IDENTIFIER(%s) cascade", (schema,))

    @contextmanager
    def prune_session(self, *, write: bool) -> Iterator[PruneConnection]:
        """DDL autocommits, so an interrupted apply can leave partial drops."""
        self._guards()
        with closing(self._driver()) as driver:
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


def warehouse(config: WarehouseConfig) -> SnowflakeWarehouse:
    refuse_unknown_settings(config, SETTINGS)
    plain_setting(
        config,
        "account",
        r"[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*",
        code="warehouse_unsafe_setting",
    )
    for name in ("database", "warehouse", "owner_role"):
        plain_setting(
            config, name, r"[A-Za-z_][A-Za-z0-9_$]*", code="warehouse_unsafe_setting"
        )
    plain_setting(
        config, "owner_user", r"[A-Za-z0-9_@.+-]+", code="warehouse_unsafe_setting"
    )
    settings: Any = dict(config.settings)
    settings["threads"] = threads(config)
    return SnowflakeWarehouse(**settings)
