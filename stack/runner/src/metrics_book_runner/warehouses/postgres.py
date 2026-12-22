"""The postgres warehouse: a database and role of its own on the stack's server.

dlt and dbt build in the database WAREHOUSE_DATABASE_URL names. dbt builds a
run's marts as tables in marts__<first 12 hex of the run id>
(transform/macros/generate_schema_name.sql, which mb init writes). Publishing
replaces the views of schema marts to select from that run's schema in one
transaction, so a reader sees the old marts or the new ones, never neither.
serving.served_run lists the kept runs; the newest is the one served. Schema
marts holds those views and nothing else, and they are all warehouse_reader
may read; anfra and explain log in as that role through
WAREHOUSE_READER_DATABASE_URL.
"""

import json
import os
import threading
import time
import uuid
from collections.abc import Collection, Iterator, Mapping
from contextlib import AbstractContextManager, contextmanager
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol
from urllib.parse import quote

import psycopg
import sqlglot
from psycopg.conninfo import conninfo_to_dict
from psycopg.sql import SQL, Identifier, Literal, Placeholder
from sqlglot import exp
from sqlglot.errors import ParseError

from metrics_book.project import WarehouseConfig
from metrics_book_runner.artifacts import ArtifactError, raised_by_caller, read_file
from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import (
    KEPT_RUNS,
    ORPHAN_QUERY,
    SERVED_SCHEMA,
    ChildEnvironment,
    OrphanAnswer,
    PrunedGenerations,
    PrunePlan,
    QueryPlan,
    ServingRefusalError,
    StoragePart,
    StorageReport,
    WarehouseError,
    WarehouseRefusal,
    ddl,
    diagnostics,
    environment,
    local_file_uri,
    manifest_marts,
    refuse_unknown_settings,
    refuse_unless_run_id,
    refuse_unsafe_serving_directory,
    require_export_models,
    threads,
    write_data_sources,
)
from metrics_book_runner.warehouses.export import (
    CAPTURED_MARTS_RULE,
    NEW_PUBLICATION,
    PublishedInput,
    PublishedReader,
    ReadLease,
    eligible_marts,
    input_publication,
    publication,
    selected_model,
)
from metrics_book_runner.warehouses.model_preview import (
    COLUMNS as PROFILE_BATCH_COLUMNS,
)
from metrics_book_runner.warehouses.model_preview import (
    ModelPreviewRelation,
    PreviewRows,
    preview_query,
    preview_rows,
)
from metrics_book_runner.warehouses.model_profile import (
    ModelProfile,
    profile_kinds,
    profile_query,
    profile_result,
    profile_types_query,
)
from metrics_book_runner.warehouses.pruning import (
    Catalog,
    PruneBlockerError,
    PruningWarehouse,
)

if TYPE_CHECKING:
    # dlt is imported where a load uses it: reading a module constant, as the
    # lane environment does, must not pay for importing dlt.
    from dlt.common.destination import Destination, TLoaderFileFormat
    from dlt.destinations.impl.postgres.configuration import PostgresCredentials

SETTINGS = frozenset({"threads", "benchmark_run_id", "benchmark_deadline"})
# The longest one of anfra's queries may run, for when anfra cannot cancel it. It
# equals the api's own deadline (ANFRA_TIMEOUT_MS in apps/api/src/services/
# ops-runtime.ts), which starts earlier, so it never ends a query somebody still
# waits for
# (docs/decisions/anfra.md, "Postgres ends a query nobody can cancel").
READ_TIMEOUT_MS = 30_000
URL_VARIABLE = "WAREHOUSE_DATABASE_URL"
READER_URL_VARIABLE = "WAREHOUSE_READER_DATABASE_URL"
DIAGNOSTICS_URL_VARIABLE = "WAREHOUSE_DIAGNOSTICS_DATABASE_URL"
EXPORT_URL_VARIABLE = "WAREHOUSE_EXPORT_READER_DATABASE_URL"
# The only login that may seal or prune a generation (04_publication.sql). The
# worker alone holds it: child_environment never hands it to a dbt or dlt step.
PUBLISHER_URL_VARIABLE = "WAREHOUSE_PUBLISHER_DATABASE_URL"
PUBLISHER = "warehouse_publisher"
EXPORT_READER = Identifier("warehouse_export_reader")
BENCHMARK_URL_VARIABLE = "BENCHMARK_WAREHOUSE_DATABASE_URL"
BENCHMARK_ENVIRONMENT = frozenset({BENCHMARK_URL_VARIABLE})
# The project login owns the database, so `alter database ... set` reaches every
# session. The first six decide how a value reaches the reader. The last two keep
# rows in table order: a covering index is the only other plan this query has, and
# a synchronized scan starts wherever an earlier scan stopped.
EXPORT_READER_SETTINGS = {
    "client_encoding": "UTF8",
    "DateStyle": "ISO, YMD",
    "IntervalStyle": "postgres",
    "TimeZone": "UTC",
    "extra_float_digits": "1",
    "bytea_output": "hex",
    "enable_indexonlyscan": "off",
    "synchronize_seqscans": "off",
}
# Startup options outrank `alter database ... set`, so a database default cannot end
# the reader before it sets its own limits inside its transaction.
EXPORT_READER_OPTIONS = (
    "-c statement_timeout=0 -c lock_timeout=0 "
    "-c idle_in_transaction_session_timeout=0 -c transaction_timeout=0 "
    "-c idle_session_timeout=0"
)
# Publish and prune set their own limits on top of these, and write.
PINNED_SESSION = f"{EXPORT_READER_OPTIONS} -c default_transaction_read_only=off"
# The publisher may run nothing the project controls: catalog names only, and no
# database default may make its writes fail or its session another role's.
PUBLISHER_OPTIONS = f"{PINNED_SESSION} -c search_path=pg_catalog"


class Rows(Protocol):
    def fetchone(self) -> tuple[Any, ...] | None: ...


class Session(Protocol):
    """What reading a catalog answer and ending the transaction need of a
    connection."""

    def execute(self, query: str, params: tuple[str, ...], /) -> Rows: ...

    def commit(self) -> None: ...


# What a URL may hold: each reaches dlt, dbt and anfra alike, so none is lost.
URL_KEYS = frozenset({"host", "port", "user", "password", "dbname"})
# The startup option of a connection that may read and not write.
READ_ONLY_OPTION = "-c default_transaction_read_only=on"
RUN_SCHEMA_PREFIX = "marts__"
RUN_SCHEMA = "^marts__[0-9a-f]{12}$"  # the names run_schema gives
# Trusted setup's own functions (stack/postgres/init/04_publication.sql). A project
# login can neither create a function in this schema nor give one to this owner, so
# prune may skip them; every project function is still scanned.
PUBLICATION_FUNCTION = SQL(
    "(n.nspname='publication_control' and exists("
    "select from pg_roles r where r.oid=p.proowner "
    "and r.rolname='warehouse_publication'))"
)
MARTS = Identifier(SERVED_SCHEMA)
# The role publish grants the served views to, and nothing else
# (stack/postgres/init/01_roles_and_databases.sh).
READER = Identifier("warehouse_reader")
# Planning can evaluate immutable functions, so it still needs a deadline.
EXPLAIN_TIMEOUT_MS = 120_000
# A server backend holds about 50 times an INSERT statement's size while it
# parses it. dlt's defaults, statements of 16 MiB and up to 20 load jobs at
# once, cost about 800 MiB a backend with 11 at once, and the stack's 1 GiB
# container was killed at scale 1. With 1 MiB statements, 4 at once, it peaks
# at 261 to 268 MiB (docs/decisions/runner.md, "The postgres server's memory").
INSERT_STATEMENT_BYTES = 2**20
# The load jobs follow the server's memory: each costs it about 64 MiB, and
# together they take at most its shared_buffers, which mb sizing makes a
# quarter of its limit. 4 at the 1 GiB floor or unsized, at most dlt's 20.
LOAD_JOB_SERVER_BYTES = 64 * 2**20
LOAD_JOBS = 4
LOAD_JOBS_MAX = 20


def load_jobs(shared_buffers_bytes: int) -> int:
    """The INSERT statements a load sends at once to a server with these
    shared_buffers."""
    return max(
        LOAD_JOBS, min(LOAD_JOBS_MAX, shared_buffers_bytes // LOAD_JOB_SERVER_BYTES)
    )


RELATIONS = """
    select c.relname
    from pg_class as c
    inner join pg_namespace as n on c.relnamespace = n.oid
    where n.nspname = %s and c.relkind = any(%s)
    order by c.relname
"""


def child_environment(kind: str, declared: set[str]) -> ChildEnvironment:
    if kind == "sync":
        if EXPORT_URL_VARIABLE not in declared:
            raise WarehouseError("export_credential_required")
        return ChildEnvironment(inherited=frozenset({EXPORT_URL_VARIABLE}))
    if kind == "dlt_pipeline":
        credentials = {
            name
            for name in declared
            if name == URL_VARIABLE
            or name.startswith("DESTINATION__POSTGRES__CREDENTIALS__")
        }
        return ChildEnvironment(inherited=frozenset(credentials))
    return ChildEnvironment(
        supplied=frozenset({"DBT_ENV_SECRET_WAREHOUSE_PASSWORD", "PGOPTIONS"})
    )


def write_image_data_source(config: WarehouseConfig, out_dir: Path) -> None:
    write_data_sources(out_dir, image_data_source(config))


def image_data_source(config: WarehouseConfig) -> dict[str, object]:
    """Build the password-free Postgres reader configuration for an image."""
    reader_url = environment(READER_URL_VARIABLE)
    if "password" in url_parts(reader_url, READER_URL_VARIABLE, "warehouse_reader"):
        raise WarehouseError(
            f"{READER_URL_VARIABLE} must not hold a password in an image build"
        )
    return PostgresWarehouse(url=None, reader_url=reader_url).anfra_data_source()


def resolved_credentials(url: str) -> "PostgresCredentials":
    # dlt fills fields the URL leaves out from DESTINATION__POSTGRES__CREDENTIALS__*
    # unless the credentials arrive resolved, so a project value could reach the load.
    import metrics_book.dlt_json  # noqa: F401

    # isort: split
    from dlt.destinations.impl.postgres.configuration import PostgresCredentials

    credentials = PostgresCredentials.from_init_value(url)
    credentials.resolve()
    return credentials


class PostgresWarehouse(PruningWarehouse):
    type = "postgres"
    sql_dialect = "postgres"
    # Not csv, which streams through COPY: dlt 1.31.0's csv writer counts a
    # table's fields as its rows, and load records those counts.
    dlt_loader_file_format: "TLoaderFileFormat" = "insert_values"

    def __init__(
        self,
        *,
        url: str | None,
        reader_url: str | None = None,
        export_reader_url: str | None = None,
        publisher_url: str | None = None,
        threads: int = 4,
        benchmark_run_id: str | None = None,
    ) -> None:
        # Each container holds only the logins it uses: serve_init the reader's,
        # since it writes anfra's data-source file and nothing else.
        self.export_reader_url = export_reader_url
        self.publisher_url = publisher_url
        if url is None and reader_url is None and export_reader_url is None:
            raise WarehouseError(
                f"neither {URL_VARIABLE} nor {READER_URL_VARIABLE} is set; the "
                "warehouse reads them from the container's environment"
            )
        self.benchmark_run_id = benchmark_run_id
        self.url = url
        self.threads = threads
        self.user: str | None = None
        self.reader_url = reader_url
        self.reader_user: str | None = None
        if url is not None:
            owner = url_parts(url, URL_VARIABLE, "warehouse")
            self.host, self.port, self.dbname = server(owner)
            self.user = owner["user"]
        if reader_url is not None:
            reader = url_parts(reader_url, READER_URL_VARIABLE, "warehouse_reader")
            if url is None:
                self.host, self.port, self.dbname = server(reader)
            if server(reader) != (self.host, self.port, self.dbname):
                raise WarehouseError(
                    f"{READER_URL_VARIABLE} must name the host, port and database "
                    f"{URL_VARIABLE} names: {self.host}, {self.port} and "
                    f"{self.dbname}"
                )
            if reader["user"] == self.user:
                raise WarehouseError(
                    f"{READER_URL_VARIABLE} logs in as {self.user}, the owner; "
                    "explain and anfra must log in as a role that can read only "
                    "the marts, such as warehouse_reader"
                )
            self.reader_user = reader["user"]

        if export_reader_url is not None:
            parts = url_parts(
                export_reader_url, EXPORT_URL_VARIABLE, "warehouse_export_reader"
            )
            if url is None and reader_url is None:
                self.host, self.port, self.dbname = server(parts)
            if parts["user"] != "warehouse_export_reader" or server(parts) != (
                self.host,
                self.port,
                self.dbname,
            ):
                raise WarehouseError("export_reader_role")

    def dlt_destination(self, held_bytes: int = 0) -> "Destination[Any, Any]":
        from metrics_book.dlt_json import dlt

        url, _ = self._owner()
        with psycopg.connect(url, connect_timeout=10) as connection:
            row = connection.execute(
                "select pg_size_bytes(current_setting('shared_buffers'))"
            ).fetchone()
        jobs = load_jobs(int(row[0]) if row else 0)
        return dlt.destinations.postgres(
            credentials=resolved_credentials(
                f"{url}?options={quote(diagnostics.connection_options())}&connect_timeout=30"
                if self.benchmark_run_id
                else url
            ),
            # dlt sends statements of up to half of max_query_length.
            max_query_length=2 * INSERT_STATEMENT_BYTES,
            max_parallel_load_jobs=jobs,
        )

    def read_model_previews(
        self,
        relations: Mapping[str, ModelPreviewRelation],
        milliseconds: dict[str, int] | None = None,
    ) -> dict[str, PreviewRows]:
        values = self._read_model_values(relations, milliseconds=milliseconds)
        return {
            model_id: decoded
            for model_id, value in values.items()
            if (decoded := preview_rows(value, len(relations[model_id].columns)))
            is not None
        }

    def defined_functions(self) -> frozenset[str] | None:
        try:
            with psycopg.connect(
                self._owner()[0], options=EXPORT_READER_OPTIONS, connect_timeout=2
            ) as connection:
                connection.read_only = True
                connection.execute("set local statement_timeout='5s'")
                rows = connection.execute(
                    "select distinct p.proname::text from pg_catalog.pg_proc p "
                    "join pg_catalog.pg_namespace n on n.oid = p.pronamespace "
                    "where n.nspname not in ('pg_catalog', 'information_schema')"
                ).fetchall()
        except psycopg.Error:
            return None
        return frozenset(name for (name,) in rows)

    def profile_model(self, relation: ModelPreviewRelation) -> ModelProfile | None:
        # The anonymous demo admits only default DuckDB. Keep Postgres' real
        # profile path to a single read-only statement over at most 12 columns.
        if len(relation.columns) > PROFILE_BATCH_COLUMNS or (
            relation.raw and not relation.synthetic
        ):
            return None
        rows = self._read_model_values({relation.name: relation}, profile=True).get(
            relation.name
        )
        return (
            profile_result(
                rows[0],
                relation.columns,
                relation.profile_categories,
                relation.profile_identifiers,
            )
            if rows and len(rows) == 1
            else None
        )

    def _read_model_values(
        self,
        relations: Mapping[str, ModelPreviewRelation],
        *,
        profile: bool = False,
        milliseconds: dict[str, int] | None = None,
    ) -> dict[str, list[tuple[object, ...]]]:
        result: dict[str, list[tuple[object, ...]]] = {}
        deadline = time.monotonic() + 30
        with psycopg.connect(
            self._owner()[0], options=EXPORT_READER_OPTIONS, connect_timeout=2
        ) as connection:
            connection.read_only = True
            connection.execute("set local search_path='pg_catalog'")
            connection.execute("set local statement_timeout='1s'")
            connection.execute("set local lock_timeout='250ms'")
            for model_id, relation in relations.items():
                started = time.monotonic()
                if started >= deadline:
                    break
                schema = (
                    run_schema(relation.publication_run)
                    if relation.mart
                    else relation.schema
                )
                try:
                    with connection.transaction():
                        name = Identifier(schema, relation.alias)
                        if relation.raw:
                            connection.execute(
                                SQL("lock table only {} in access share mode").format(
                                    name
                                )
                            )
                        published = connection.execute(
                            "select c.relkind, c.relrowsecurity, c.relforcerowsecurity "
                            "from pg_catalog.pg_class c join pg_catalog.pg_namespace n "
                            "on c.relnamespace=n.oid "
                            "where n.nspname=%s and c.relname=%s",
                            (schema, relation.alias),
                        ).fetchone()
                        allowed = {"r", "m", "v"} if relation.synthetic else {"r", "m"}
                        if relation.raw:
                            allowed = {"r"}
                        if (
                            published is None
                            or published[0] not in allowed
                            or any(published[1:])
                        ):
                            continue
                        if profile:
                            types = profile_types_query(name, relation.columns)
                            kinds = profile_kinds(
                                connection.execute(types).fetchone(),
                                len(relation.columns),
                            )
                            if kinds is None:
                                continue
                            query = profile_query(
                                name,
                                relation.columns,
                                kinds,
                                relation.profile_categories,
                                relation.profile_identifiers,
                                only=relation.raw,
                            )
                            row = connection.execute(query).fetchone()
                            if row is not None:
                                result[model_id] = [(*kinds, *row)]
                        else:
                            query = preview_query(
                                name, relation.columns, only=relation.raw
                            )
                            result[model_id] = connection.execute(query).fetchall()
                except psycopg.Error:
                    # Never embed a query error carrying a source value or name.
                    continue
                finally:
                    if milliseconds is not None:
                        milliseconds[model_id] = round(
                            (time.monotonic() - started) * 1000
                        )
        return result

    def orphaned_keys(
        self, record_table: str, model: str, column: str, limit: int
    ) -> OrphanAnswer:
        self.confirm_prune_locks()
        with psycopg.connect(self._owner()[0], options=PINNED_SESSION) as connection:
            connection.read_only = True
            connection.execute("set local statement_timeout='2min'")
            row = connection.execute(
                SQL(ORPHAN_QUERY).format(
                    Identifier("raw_records", record_table),
                    Identifier(run_schema(self._run_id), model),
                    Identifier(column),
                    Placeholder(),
                ),
                (limit,),
            ).fetchone()
        assert row is not None
        return OrphanAnswer(int(row[0]), tuple(row[1]))

    def dlt_read_destination(self) -> "Destination[Any, Any]":
        from metrics_book.dlt_json import dlt

        # The owner's login is the one that can see the raw schemas. The session
        # option makes the server refuse a write on this connection, unless a
        # statement lifts it with SET; dlt's schema read sends none.
        url, _ = self._owner()
        options = READ_ONLY_OPTION
        if self.benchmark_run_id:
            options += " " + diagnostics.connection_options()
        suffix = "&connect_timeout=30" if self.benchmark_run_id else ""
        return dlt.destinations.postgres(
            credentials=resolved_credentials(f"{url}?options={quote(options)}{suffix}")
        )

    @contextmanager
    def prune_session(self, *, write: bool) -> Iterator[Any]:
        with (
            psycopg.connect(self._owner()[0], autocommit=True) as connection,
            connection.transaction(),
        ):
            if not write:
                connection.execute("set transaction read only")
            yield connection

    def prune_schema_exists(self, connection: Any, schema: str) -> bool:
        return bool(
            connection.execute(
                "select exists(select 1 from pg_namespace where nspname = %s)",
                (schema,),
            ).fetchone()[0]
        )

    def prune_catalog(
        self, connection: Any, *, resolve_dependencies: bool = True
    ) -> Catalog:
        """Pruning removes operator triggers, policies, statistics and constraints
        on a dlt table with the table, even under RESTRICT.
        """
        rows = connection.execute(
            "select n.nspname, c.relname, c.relkind from pg_class c"
            " join pg_namespace n on n.oid = c.relnamespace "
            "where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'"
            " and not exists(select 1 from pg_constraint k"
            " where c.relkind = 'i' and k.conindid = c.oid and k.contype in ('p','u'))"
            " union all select n.nspname, t.typname, 't' from pg_type t "
            "join pg_namespace n on n.oid=t.typnamespace "
            "where n.nspname !~ '^pg_' and n.nspname <> 'information_schema' "
            "and t.typrelid=0 and t.typelem=0 "
            "union all select n.nspname, p.proname, 'f' from pg_proc p "
            "join pg_namespace n on n.oid=p.pronamespace "
            "where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'"
        ).fetchall()
        relations = {
            (schema, name): {"r": "table", "v": "view"}.get(kind, "other")
            for schema, name, kind in rows
        }
        schemas = frozenset(
            row[0]
            for row in connection.execute(
                "select nspname from pg_namespace where nspname !~ "
                "'^pg_' and nspname <> 'information_schema'"
            ).fetchall()
        )
        if not resolve_dependencies:
            return Catalog(relations, {}, schemas)
        opaque_function = connection.execute(
            SQL(
                "select pg_describe_object('pg_proc'::regclass, p.oid, 0) "
                "from pg_proc p join pg_namespace n"
                " on n.oid = p.pronamespace where n.nspname not in"
                " ('pg_catalog', 'information_schema') and p.prosqlbody is null"
                " and not {}"
                " and not exists(select 1 from pg_depend d where"
                " d.classid = 'pg_proc'::regclass and d.objid = p.oid"
                " and d.deptype = 'e') order by n.nspname, p.proname, p.oid limit 1"
            ).format(PUBLICATION_FUNCTION)
        ).fetchone()
        if opaque_function is not None:
            raise PruneBlockerError("prune_unresolved_dependent", opaque_function[0])
        dependencies: dict[tuple[str, str], set[tuple[str, str]]] = {}
        rows = connection.execute(
            "select bn.nspname, b.relname, dn.nspname, dependent.relname,"
            " pg_describe_object(d.classid, d.objid, d.objsubid) "
            "from pg_depend d left join pg_type referenced_type on "
            "d.refclassid = 'pg_type'::regclass and referenced_type.oid=d.refobjid "
            "join pg_class b on b.oid = case "
            "when d.refclassid = 'pg_class'::regclass then d.refobjid "
            "else referenced_type.typrelid end "
            "join pg_namespace bn on bn.oid = b.relnamespace "
            "left join pg_rewrite w on d.classid = 'pg_rewrite'::regclass"
            " and d.objid = w.oid left join pg_class dependent on dependent.oid ="
            " case when d.classid = 'pg_class'::regclass then d.objid"
            " else w.ev_class end "
            "left join pg_namespace dn on dn.oid = dependent.relnamespace "
            "where d.deptype = 'n' and bn.nspname !~ '^pg_'"
            " and bn.nspname <> 'information_schema' "
            "and (dependent.oid is null or dependent.oid <> b.oid)"
        ).fetchall()
        for schema, name, dependent_schema, dependent_name, description in rows:
            dependent = (
                (dependent_schema, dependent_name)
                if dependent_schema
                else ("dependency", description)
            )
            dependencies.setdefault(dependent, set()).add((schema, name))
        definitions = connection.execute(
            SQL(
                "select n.nspname, c.relname, pg_get_viewdef(c.oid) from pg_class c "
                "join pg_namespace n on n.oid=c.relnamespace "
                "where c.relkind in ('v','m') "
                "and n.nspname !~ '^pg_' and n.nspname <> 'information_schema' "
                "union all select n.nspname, p.proname, "
                "string_agg(pg_get_functiondef(p.oid), chr(10) order by p.oid) "
                "from pg_proc p "
                "join pg_namespace n on n.oid=p.pronamespace where p.prokind <> 'a' "
                "and n.nspname !~ '^pg_' and n.nspname <> 'information_schema' "
                "and not {} "
                "and not exists(select 1 from pg_depend d where "
                "d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e') "
                "group by n.nspname, p.proname"
            ).format(PUBLICATION_FUNCTION)
        ).fetchall()
        return Catalog(
            relations,
            {key: frozenset(value) for key, value in dependencies.items()},
            schemas,
            {(schema, name): definition for schema, name, definition in definitions},
        )

    def prune_drop(self, connection: Any, statement: str) -> None:
        try:
            super().prune_drop(connection, statement)
        except psycopg.errors.InsufficientPrivilege as error:
            raise WarehouseError("prune_privilege") from error
        except (
            psycopg.errors.DependentObjectsStillExist,
            psycopg.errors.LockNotAvailable,
        ) as error:
            raise WarehouseError("prune_apply_dependency") from error

    def prune_lock(self, connection: Any, plan: PrunePlan) -> None:
        self.confirm_prune_locks()
        connection.execute("SET LOCAL lock_timeout = '1s'")
        targets = set(plan.relations)
        if targets:
            try:
                connection.execute(
                    SQL("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE").format(
                        SQL(", ").join(
                            Identifier(*relation) for relation in sorted(targets)
                        )
                    )
                )
            except psycopg.errors.InsufficientPrivilege as error:
                raise WarehouseError("prune_privilege") from error
            except psycopg.errors.UndefinedTable as error:
                raise WarehouseError("prune_changed") from error
            except psycopg.errors.LockNotAvailable as error:
                raise WarehouseError("prune_apply_dependency") from error

    def dbt_target(self) -> dict[str, object]:
        _, user = self._owner()
        return {
            "type": "postgres",
            "host": self.host,
            "port": self.port,
            "user": user,
            # dbt scrubs a DBT_ENV_SECRET_ value from its logs.
            "password": "{{ env_var('DBT_ENV_SECRET_WAREHOUSE_PASSWORD') }}",
            "dbname": self.dbname,
            "schema": "public",
            "threads": self.threads,
        }

    def dbt_environment(self, run_id: str) -> dict[str, str]:
        return self._dbt_login()

    def dbt_catalog_environment(self, run_id: str | None = None) -> dict[str, str]:
        if run_id is not None:
            # A run's own build before it is published: its marts schema is
            # named from the run id (docs/build/README.md, the dbt contract).
            refuse_unless_run_id(run_id)
            return {"MB_RUN_ID": run_id, **self._dbt_login()}
        with self._benchmark_connection() as connection:
            connection.read_only = True
            exists = connection.execute(
                "select to_regclass('serving.served_run')"
            ).fetchone()
            newest = (
                connection.execute(
                    "select run_id::text from serving.served_run"
                    " order by published_at desc limit 1"
                ).fetchone()
                if exists is not None and exists[0] is not None
                else None
            )
            if newest is None:
                newest = (str(uuid.UUID(int=0)),)
        return {"MB_RUN_ID": newest[0], **self._dbt_login()}

    def _dbt_login(self) -> dict[str, str]:
        # In dbt's environment only: the profile names the variable, so the
        # password is never written to a file, and dbt scrubs it from its logs.
        parts = url_parts(self._owner()[0], URL_VARIABLE, "warehouse")
        if "password" not in parts:
            raise WarehouseError(
                f"{URL_VARIABLE} holds no password; dbt logs in with the one it "
                "holds, as DBT_ENV_SECRET_WAREHOUSE_PASSWORD"
            )
        result = {"DBT_ENV_SECRET_WAREHOUSE_PASSWORD": parts["password"]}
        if self.benchmark_run_id:
            result["PGOPTIONS"] = diagnostics.connection_options()
        return result

    def refuse_unsafe_build_file(self) -> None:
        # The build is a database on the server, not a file a step can plant at.
        pass

    def anfra_data_source(self) -> dict[str, object]:
        # As the reader, with no password: anfra logs in with PGPASSWORD from
        # its own environment (docs/decisions/anfra.md), so the file holds no
        # secret.
        _, user = self._reader()
        connection = {
            "host": self.host,
            "port": self.port,
            "user": user,
            "dbname": self.dbname,
        }
        return {
            "type": "postgresql",
            "settings": {"statement_timeout_ms": READ_TIMEOUT_MS},
            "connection": connection,
        }

    def serving_catalog_missing(self) -> bool:
        return False

    def create_unpublished_views(self, manifest_path: Path) -> None:
        from dbt.adapters.postgres.column import PostgresColumn

        field, value = "manifest", str(manifest_path)
        try:
            with psycopg.connect(self._owner()[0], connect_timeout=10) as connection:
                connection.execute("set local lock_timeout = '5s'")
                connection.execute("set local statement_timeout = '10s'")
                lock_serving(connection)
                if connection.execute(
                    "select 1 from serving.served_run limit 1"
                ).fetchone():
                    return
                manifest = json.loads(read_file(manifest_path))
                manifest_marts(manifest)
                connection.execute("create schema if not exists marts")
                existing = {
                    name
                    for (name,) in connection.execute(
                        RELATIONS, (SERVED_SCHEMA, ["r", "v", "m", "p", "f"])
                    ).fetchall()
                }
                for model, node in manifest["nodes"].items():
                    if not manifest_marts({**manifest, "nodes": {model: node}}):
                        continue
                    field, value = "alias", node["alias"]
                    name = value
                    ddl.identifier(name.lower())
                    if name in existing:
                        continue
                    columns = []
                    for column in node["columns"].values():
                        field, value = "columns.name", column["name"]
                        column_name = value
                        ddl.identifier(column_name.lower())
                        field, value = "columns.data_type", column["data_type"]
                        # Guard the SQL that is written, while PostgreSQL
                        # validates the actual type. One list level, as on
                        # DuckDB. A non-ASCII letter whose lowercase is ASCII,
                        # the Kelvin sign, is not folded into passing.
                        # dbt's translate_type also maps some non-ASCII
                        # spellings (U+017F in "string") to TEXT, so refuse
                        # any non-ASCII type before translating.
                        if not value.isascii():
                            ddl.column_type(value)
                            raise AssertionError("a non-ASCII type passed")
                        written = PostgresColumn.translate_type(value)
                        ddl.column_type(written.lower())
                        columns.append(
                            SQL("cast(null as {}) as {}").format(
                                SQL(written),
                                Identifier(column_name),
                            )
                        )
                    connection.execute(
                        SQL("create view marts.{} as select {} where false").format(
                            Identifier(name), SQL(", ").join(columns)
                        )
                    )
                    connection.execute(
                        SQL("grant select on marts.{} to {}").format(
                            Identifier(name), self._serving_reader()
                        )
                    )
                connection.execute(
                    SQL("grant usage on schema marts to {}").format(
                        self._serving_reader()
                    )
                )
        except (
            ArtifactError,
            ValueError,
            KeyError,
            TypeError,
            AttributeError,
            WarehouseError,
            psycopg.Error,
            RecursionError,
        ) as error:
            code = "serving_contract_invalid"
            rule = (
                "Startup needs readable contracts with plain names "
                "and PostgreSQL types."
            )
            suggestion = (
                "Correct the manifest contracts and restart jobs, "
                "or publish a new chain."
            )
            if isinstance(
                error, (psycopg.errors.LockNotAvailable, psycopg.errors.QueryCanceled)
            ):
                code, field, value = (
                    "serving_bootstrap_timeout",
                    "warehouse",
                    type(error).__name__,
                )
                rule = (
                    "Bootstrap waits at most 5 seconds for a lock "
                    "and 10 seconds per statement."
                )
                suggestion = (
                    "Retry jobs startup after the database work finishes, "
                    "or publish a new chain."
                )
            elif isinstance(error, psycopg.OperationalError):
                code, field, value = (
                    "serving_database_unavailable",
                    "warehouse",
                    type(error).__name__,
                )
                rule = "The jobs owner connection must be available for bootstrap."
                suggestion = (
                    "Restore the warehouse database connection and restart jobs."
                )
            elif isinstance(error, ArtifactError):
                code = "serving_manifest_unreadable"
                rule = "The build-time manifest must be a readable regular file."
                suggestion = (
                    "Restore the build-time manifest and restart jobs, "
                    "or publish a new chain."
                )
            elif isinstance(error, (json.JSONDecodeError, RecursionError)):
                code = "serving_manifest_invalid"
                rule = "The build-time manifest must be JSON the parser can read."
                suggestion = (
                    "Regenerate the build-time manifest and restart jobs, "
                    "or publish a new chain."
                )
            raise ServingRefusalError(
                json.dumps(
                    {
                        "code": code,
                        "field": field,
                        "value": value[:256]
                        if isinstance(value, str)
                        else type(value).__name__,
                        "rule": rule,
                        "suggestion": suggestion,
                    }
                )
            ) from error

    def prepare_serving(self, manifest_path: Path, out_dir: Path) -> None:
        # Jobs creates unpublished views with the owner login. serve_init has
        # only the reader login, so it writes just the data-source file.
        refuse_unsafe_serving_directory(
            out_dir,
            marts=local_file_uri("MARTS_URI") if "MARTS_URI" in os.environ else None,
        )
        write_data_sources(out_dir, self.anfra_data_source())

    def remove_stale_staging(self) -> int:
        return 0

    def publish(
        self,
        run_id: str,
        *,
        empty: bool = False,
        manifest: Mapping[str, object] | None = None,
        export_models: Collection[str],
        tables_later: bool = False,  # Only duckdb serves tables.
    ) -> None:
        require_export_models(export_models)
        schema = run_schema(run_id)
        with self._publish_connection() as connection:
            # The seal refuses any other level, and the project login can change
            # the database's default.
            connection.isolation_level = psycopg.IsolationLevel.READ_COMMITTED
            connection.execute("set lock_timeout='30s'")
            if not self.benchmark_run_id:
                # The seal's own bound: a trigger a step plants on
                # serving.served_run cannot hold publish and its locks forever.
                connection.execute("set statement_timeout='2min'")
            if (
                not empty
                and not connection.execute(
                    RELATIONS, (schema, ["r", "v", "m", "p"])
                ).fetchone()
            ):
                raise WarehouseError(
                    "publish_no_marts: build and publish a successful run first"
                )
            connection.commit()
            # Sealed before it is served, in the publisher's own session: a view
            # holds a share lock on the run's tables, which the seal must move.
            sealed = not self.benchmark_run_id and self._seal(
                connection, run_id, manifest, export_models
            )
            lock_serving(connection)
            connection.execute("create schema if not exists marts")
            connection.execute(
                "alter table serving.served_run add column if not exists "
                "empty boolean not null default false"
            )
            connection.execute(
                "alter table serving.served_run add column if not exists marts text[]"
            )
            names = () if empty else manifest_marts(manifest)
            serve(
                connection,
                schema,
                reader=self._serving_reader(),
                empty=empty,
                marts=names,
            )
            connection.execute(
                "delete from serving.served_run where run_id = %s", (run_id,)
            )
            connection.execute(
                "insert into serving.served_run (run_id, empty, marts) "
                "values (%s, %s, %s)",
                (run_id, empty, list(names)),
            )
            connection.execute(
                "delete from serving.served_run where run_id not in ("
                " select run_id from serving.served_run"
                " order by published_at desc limit %s) and run_id not in ("
                " select run_id from serving.served_run where not empty"
                " order by published_at desc limit 1)",
                (KEPT_RUNS,),
            )
            if not sealed and not empty and manifest is not None:
                marker = publication(run_id, manifest)
                connection.execute(
                    SQL(
                        "create table if not exists {}(run_id uuid primary key, "
                        "manifest_digest text not null)"
                    ).format(Identifier(schema, "_metrics_book_publication"))
                )
                connection.execute(
                    SQL("insert into {} values(%s,%s) on conflict do nothing").format(
                        Identifier(schema, "_metrics_book_publication")
                    ),
                    (run_id, marker["manifest_digest"]),
                )
                if connection.execute(
                    SQL("select run_id::text,manifest_digest from {}").format(
                        Identifier(schema, "_metrics_book_publication")
                    )
                ).fetchall() != [(run_id, marker["manifest_digest"])]:
                    raise WarehouseError("export_unavailable")

    def _publish_connection(self) -> AbstractContextManager[Connection]:
        if self.benchmark_run_id:
            return self._benchmark_connection()
        return psycopg.connect(self._owner()[0], options=PINNED_SESSION)

    def _seal(
        self,
        owner: Session,
        run_id: str,
        manifest: Mapping[str, object] | None,
        export_models: Collection[str],
    ) -> bool:
        """Seals the run's generation as the publisher. False when the run has
        nothing a sync may read and was never sealed. Such a run never opens the
        publisher's session, so a project without syncs publishes without it."""
        if not eligible_marts(manifest, export_models):
            held = publication_owned(owner, run_schema(run_id))
            owner.commit()
            if not held:
                return False
        with self._publisher() as publisher:
            if not eligible_marts(manifest, export_models) and not publication_owned(
                publisher, run_schema(run_id)
            ):
                return False
            assert manifest is not None
            marker = publication(run_id, manifest)
            try:
                publisher.execute(
                    "select publication_control.freeze(%s,%s,%s)",
                    (
                        run_id,
                        marker["manifest_digest"],
                        list(eligible_marts(manifest, export_models)),
                    ),
                )
                publisher.commit()
            except psycopg.Error as error:
                raise WarehouseRefusal(
                    "export_protection_required",
                    field="run_id",
                    value={"class": type(error).__name__, "sqlstate": error.sqlstate},
                    rule="The seal must succeed in the publisher's session.",
                    suggestion=(
                        "replay 04_publication.sql and rebuild plain tables "
                        "under a new run UUID"
                    ),
                ) from None
        return True

    @contextmanager
    def _publisher(self) -> Iterator[psycopg.Connection[tuple[Any, ...]]]:
        url = self.publisher_url or os.environ.get(PUBLISHER_URL_VARIABLE)
        if not url:
            raise publisher_unavailable("missing")
        parts = url_parts(url, PUBLISHER_URL_VARIABLE, PUBLISHER)
        if parts["user"] != PUBLISHER or server(parts) != (
            self.host,
            self.port,
            self.dbname,
        ):
            raise publisher_role("user" if parts["user"] != PUBLISHER else "server")
        try:
            opened = psycopg.connect(url, connect_timeout=10, options=PUBLISHER_OPTIONS)
        except psycopg.OperationalError as error:
            # The message names the host and login; only the reason is reported.
            raise publisher_connect_refusal(error) from None
        with opened as connection:
            connection.isolation_level = psycopg.IsolationLevel.READ_COMMITTED
            # A database default role would run this session as another login.
            if connection.execute(
                "select session_user=current_user "
                "and current_setting('search_path')='pg_catalog' "
                "and current_setting('transaction_read_only')='off'"
            ).fetchone() != (True,):
                raise publisher_role("session")
            connection.execute("set statement_timeout='2min'")
            connection.execute("set lock_timeout='30s'")
            connection.commit()
            yield connection

    @contextmanager
    def read_published(
        self,
        source: PublishedInput,
        lease: ReadLease,
        *,
        preflight_seconds: int = 60,
        batch_rows: int = 128,
    ) -> Iterator[PublishedReader]:
        node = selected_model(source)
        schema, name = run_schema(source.run_id), str(node["alias"])
        url = self.export_reader_url or environment(EXPORT_URL_VARIABLE)
        parts = url_parts(url, EXPORT_URL_VARIABLE, "warehouse_export_reader")
        if parts["user"] != "warehouse_export_reader" or server(parts) != (
            self.host,
            self.port,
            self.dbname,
        ):
            raise WarehouseError("export_reader_role")
        lease.start(source, preflight_seconds)
        reader = None
        # What the caller raises inside its with passes through unchanged: the
        # handlers below map this reader's own opening and reading only.
        caller: BaseException | None = None
        try:
            with psycopg.connect(
                url, connect_timeout=2, options=EXPORT_READER_OPTIONS
            ) as connection:
                cancel_failed = threading.Event()

                def cancel() -> None:
                    try:
                        connection.cancel_safe(timeout=2)
                    except psycopg.Error:
                        cancel_failed.set()

                timer = threading.Timer(
                    min(preflight_seconds, lease.preflight_deadline - time.monotonic()),
                    cancel,
                )
                timer.start()
                try:
                    connection.read_only = True
                    connection.execute("set local search_path=pg_catalog")
                    connection.execute(
                        "select set_config(name, value, true) "
                        "from unnest(%s::text[], %s::text[]) as pin(name, value)",
                        (
                            list(EXPORT_READER_SETTINGS),
                            list(EXPORT_READER_SETTINGS.values()),
                        ),
                    )
                    remaining = str(
                        max(
                            1,
                            int(
                                min(
                                    preflight_seconds,
                                    lease.preflight_deadline - time.monotonic(),
                                )
                                * 1000
                            ),
                        )
                    )
                    connection.execute(
                        "select set_config('statement_timeout', %s, true), "
                        "set_config('transaction_timeout', %s, true)",
                        (remaining, remaining),
                    )
                    if connection.execute(
                        "select session_user=current_user and "
                        "current_user='warehouse_export_reader' "
                        "and not (rolsuper or rolinherit or rolcreatedb or "
                        "rolcreaterole or rolreplication or rolbypassrls) "
                        "and not exists(select from pg_auth_members where roleid=r.oid "
                        "or member=r.oid) "
                        "and not exists(select from pg_class c join pg_namespace n on "
                        "n.oid=c.relnamespace "
                        "where n.nspname not in ('pg_catalog','information_schema') "
                        "and n.nspname not like 'pg_toast%%' and c.relkind in "
                        "('r','p','v','m','f') "
                        "and (c.relowner=r.oid or "
                        "has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE,"
                        "TRUNCATE,REFERENCES,TRIGGER') "
                        "or (n.nspname !~ %s and "
                        "has_table_privilege(r.oid,c.oid,'SELECT')))) "
                        "from pg_roles r where rolname=current_user",
                        (RUN_SCHEMA,),
                    ).fetchone() != (True,):
                        raise WarehouseError("export_reader_role")

                    def confirm_publication() -> None:
                        marker = input_publication(source)
                        if connection.execute(
                            "select bool_and(c.relowner="
                            "'warehouse_publication'::regrole) "
                            "and bool_and(n.nspowner='warehouse_publication'::regrole) "
                            "from pg_class c join pg_namespace n "
                            "on n.oid=c.relnamespace where n.nspname=%s "
                            "and c.relname=any(%s)",
                            (schema, [name, "_metrics_book_publication"]),
                        ).fetchone() != (True,):
                            raise WarehouseRefusal(
                                "export_not_captured",
                                field=name,
                                value=0,
                                rule=CAPTURED_MARTS_RULE,
                                suggestion=NEW_PUBLICATION,
                            )
                        try:
                            recorded = connection.execute(
                                SQL(
                                    "select run_id::text,manifest_digest,marts from {}"
                                ).format(
                                    Identifier(schema, "_metrics_book_publication")
                                )
                            ).fetchall()
                        except psycopg.errors.UndefinedColumn:
                            raise WarehouseRefusal(
                                "export_protection_upgrade",
                                field=name,
                                value=0,
                                rule=CAPTURED_MARTS_RULE,
                                suggestion=NEW_PUBLICATION,
                            ) from None
                        if len(recorded) != 1 or recorded[0][:2] != (
                            source.run_id,
                            marker["manifest_digest"],
                        ):
                            raise WarehouseError("export_unavailable")
                        if name not in recorded[0][2]:
                            raise WarehouseRefusal(
                                "export_not_captured",
                                field=name,
                                value=len(recorded[0][2]),
                                rule=CAPTURED_MARTS_RULE,
                                suggestion=NEW_PUBLICATION,
                            )

                    confirm_publication()
                    relation = connection.execute(
                        "select c.oid from pg_class c join pg_namespace n on "
                        "n.oid=c.relnamespace "
                        "where n.nspname=%s and c.relname=%s and c.relkind='r'",
                        (schema, name),
                    ).fetchone()
                    if relation is None:
                        raise WarehouseError("sync.snapshot_unavailable")
                    with connection.cursor(name="published_input") as cursor:
                        columns = SQL(", ").join(
                            Identifier(column) for column in source.columns
                        )
                        guard = Identifier("_export_" + uuid.uuid4().hex)
                        size = SQL(" + ").join(
                            SQL("coalesce(octet_length(cast({} as text)),0)").format(
                                Identifier(column)
                            )
                            for column in source.columns
                        )
                        projected = SQL(", ").join(
                            SQL("case when {} then {} end").format(
                                guard, Identifier(column)
                            )
                            for column in source.columns
                        )
                        cursor.execute(
                            SQL(
                                "with selected as (select {} from {} limit %(rows)s), "
                                "sized as materialized (select {},({}) <= %(bytes)s "
                                "as {} from selected) "
                                "select {},{} from sized"
                            ).format(
                                columns,
                                Identifier(schema, name),
                                columns,
                                size,
                                guard,
                                guard,
                                projected,
                            ),
                            {"rows": lease.max_rows + 1, "bytes": lease.max_bytes},
                        )

                        def fetch(count: int) -> list[tuple[Any, ...]]:
                            if cancel_failed.is_set():
                                raise WarehouseError("export_unavailable")
                            try:
                                rows = cursor.fetchmany(count)
                            except psycopg.Error:
                                raise WarehouseError("export_unavailable") from None
                            if any(row[0] is not True for row in rows):
                                raise WarehouseError("export_bounds")
                            return [row[1:] for row in rows]

                        def confirm() -> None:
                            if cancel_failed.is_set():
                                raise WarehouseError("export_unavailable")
                            try:
                                confirm_publication()
                                if (
                                    connection.execute(
                                        "select c.oid from pg_class c "
                                        "join pg_namespace "
                                        "n on n.oid=c.relnamespace "
                                        "where n.nspname=%s and c.relname=%s and "
                                        "c.relkind='r'",
                                        (schema, name),
                                    ).fetchone()
                                    != relation
                                ):
                                    raise WarehouseError("export_unavailable")
                                cursor.close()
                                connection.rollback()
                            except psycopg.errors.InsufficientPrivilege:
                                raise WarehouseError("export_reader_role") from None
                            except psycopg.Error:
                                raise WarehouseError("export_unavailable") from None

                        reader = PublishedReader(
                            source,
                            lease,
                            fetch,
                            confirm,
                            preflight_seconds=preflight_seconds,
                            batch_rows=batch_rows,
                        )
                        try:
                            yield reader
                        except BaseException as error:
                            caller = error
                            raise
                        finally:
                            timer.cancel()
                            timer.join()
                            connection.close()
                finally:
                    if reader is not None:
                        reader.closed = True
                    timer.cancel()
                    timer.join()
                    connection.close()
        except psycopg.Error as error:
            if raised_by_caller(error, caller):
                raise
            if isinstance(
                error,
                (psycopg.errors.UndefinedTable, psycopg.errors.InvalidSchemaName),
            ):
                raise WarehouseError("sync.snapshot_unavailable") from None
            if isinstance(error, psycopg.errors.InsufficientPrivilege):
                raise WarehouseError("export_reader_role") from None
            raise WarehouseError("export_unavailable") from None

    def prune_published(self, *, dry_run: bool = False) -> PrunedGenerations:
        removed: list[str] = []
        leased: list[str] = []
        orphans: list[str] = []
        leased_orphans: list[str] = []
        with psycopg.connect(self._owner()[0], options=PINNED_SESSION) as connection:
            connection.isolation_level = psycopg.IsolationLevel.READ_COMMITTED
            connection.execute("set lock_timeout='100ms'")
            connection.execute("set statement_timeout='2s'")
            connection.commit()
            serving = connection.execute(
                "select to_regclass('serving.served_run')"
            ).fetchone()
            kept = (
                {
                    run_schema(str(row[0]))
                    for row in connection.execute(
                        "select run_id from serving.served_run"
                    )
                }
                if serving and serving[0] is not None
                else set()
            )
            built = connection.execute(
                "select nspname from pg_namespace where nspname ~ %s", (RUN_SCHEMA,)
            ).fetchall()
            for (schema,) in built:
                if schema in kept:
                    continue
                # The schema prefix is truncated, so recover exact published UUIDs
                # from the application's recorded runs rather than guessing one.
                jobs = self.confirm_prune_locks()
                runs = jobs.execute(
                    "select id::text from run where "
                    "left(replace(id::text,'-',''),12)=%s order by id",
                    (schema.removeprefix(RUN_SCHEMA_PREFIX),),
                ).fetchall()
                run_ids = tuple(str(row[0]) for row in runs)
                with self.generation_prune(run_ids) as allowed:
                    if not allowed:
                        leased.extend(run_ids)
                        if not run_ids:
                            leased_orphans.append(schema)
                        continue
                    if not dry_run:
                        try:
                            # Only a sealed generation needs the publisher.
                            if not (
                                publication_owned(connection, schema)
                                and self._prune_sealed(schema)
                            ):
                                connection.execute(
                                    SQL("drop schema {} cascade").format(
                                        Identifier(schema)
                                    )
                                )
                            # Commit before releasing lease exclusion.
                            connection.commit()
                        except (
                            psycopg.errors.LockNotAvailable,
                            psycopg.errors.ObjectInUse,
                        ):
                            connection.rollback()
                            leased.extend(run_ids)
                            if not run_ids:
                                leased_orphans.append(schema)
                            continue
                    if run_ids:
                        removed.extend(run_ids)
                    else:
                        orphans.append(schema)
        return PrunedGenerations(
            removed=tuple(removed),
            leased=tuple(leased),
            orphans=tuple(orphans),
            leased_orphans=tuple(leased_orphans),
        )

    def _prune_sealed(self, schema: str) -> bool:
        """Prunes a sealed generation as the publisher. False when it is not one."""
        with self._publisher() as publisher:
            publisher.execute("set lock_timeout='100ms'")
            publisher.execute("set statement_timeout='2s'")
            if not publication_owned(publisher, schema):
                return False
            publisher.execute("select publication_control.prune(%s)", (schema,))
            publisher.commit()
        return True

    def current_run(self) -> str | None:
        with psycopg.connect(self._owner()[0]) as connection:
            exists = connection.execute(
                "select to_regclass('serving.served_run')"
            ).fetchone()
            if exists is None or exists[0] is None:
                return None
            served = self._rollback_runs(connection)
        return served[0] if served else None

    def rollback_target(self) -> tuple[str, str]:
        with psycopg.connect(self._owner()[0]) as connection:
            served = self._rollback_runs(connection)
            previous = self._rollback_nonempty(connection) if served else None
        if not served or previous is None:
            raise WarehouseError(
                "rollback_no_nonempty_run: no kept non-empty run; "
                "build and publish a successful run first"
            )
        return served[0], previous

    def _rollback_nonempty(
        self, connection: psycopg.Connection[tuple[Any, ...]]
    ) -> str | None:
        rows = connection.execute(
            "select run_id::text, coalesce((to_jsonb(s)->>'empty')::boolean, false), "
            "to_jsonb(s)->'marts' from serving.served_run s order by published_at desc"
        ).fetchall()
        return next((row[0] for row in rows[1:] if not row[1] and row[2]), None)

    def _rollback_runs(
        self, connection: psycopg.Connection[tuple[Any, ...]]
    ) -> list[str]:
        exists = connection.execute(
            "select to_regclass('serving.served_run')"
        ).fetchone()
        if exists is None or exists[0] is None:
            return []
        return [
            str(row[0])
            for row in connection.execute(
                "select run_id from serving.served_run order by published_at desc"
            )
        ]

    def rollback(self, *, expected: tuple[str, str] | None = None) -> str:
        with psycopg.connect(self._owner()[0]) as connection, connection.transaction():
            served = self._rollback_runs(connection)
            if not served:
                raise WarehouseError(
                    "rollback_no_nonempty_run: build and publish a successful run first"
                )
            connection.execute("lock table serving.served_run in exclusive mode")
            served = self._rollback_runs(connection)
            previous = self._rollback_nonempty(connection)
            if expected is None:
                if previous is None:
                    raise WarehouseError(
                        "rollback_no_nonempty_run: build and publish "
                        "a successful run first"
                    )
                current = served[0]
            else:
                current, previous = expected
            if previous not in served or served[0] not in {current, previous}:
                raise WarehouseError("rollback_conflict")
            if served[0] == current and self._rollback_nonempty(connection) != previous:
                raise WarehouseError("rollback_conflict")
            row = connection.execute(
                "select empty,marts from serving.served_run where run_id=%s",
                (previous,),
            ).fetchone()
            if row is None or row[0] or not row[1]:
                raise WarehouseError("rollback_empty_target")
            if self._run_connection is not None:
                self.confirm_prune_locks()
            if served[0] != previous:
                try:
                    serve(
                        connection,
                        run_schema(previous),
                        reader=self._serving_reader(),
                        marts=tuple(row[1]),
                    )
                except WarehouseError:
                    raise WarehouseError("rollback_empty_target") from None
            connection.execute(
                "delete from serving.served_run where published_at > (select "
                "published_at from serving.served_run where run_id = %s)",
                (previous,),
            )
        return str(previous)

    def explain(self, sql: str) -> QueryPlan:
        try:
            statements = sqlglot.parse(sql, read="postgres")
        except ParseError as error:
            raise WarehouseError(
                f"explain takes exactly one query, and sqlglot cannot read this "
                f"as one: {error}"
            ) from error
        if len(statements) != 1 or not isinstance(statements[0], exp.Query):
            raise WarehouseError(
                "explain takes exactly one query: a select, with or without a "
                "with clause, or a union, intersect or except of selects"
            )
        reader_url, user = self._reader()
        statement = SQL("explain (format json) {}").format(SQL(sql))
        with psycopg.connect(reader_url) as connection:
            # Planning logs in as the reader, a member
            # of no role, it reaches the served marts and no raw schema or
            # other session; a read-only transaction that is rolled back
            # refuses every write; a prepared statement holds exactly one.
            connection.read_only = True
            with connection.transaction(force_rollback=True):
                if self.benchmark_run_id is None and elevated(connection):
                    raise WarehouseError(
                        f"{READER_URL_VARIABLE} logs in as {user}, a superuser or "
                        f"a member of the owner of {self.dbname}; explain must log "
                        "in as a role that can read only the marts"
                    )
                connection.execute(SQL("set local search_path = {}").format(MARTS))
                connection.execute(
                    SQL("set local statement_timeout = {}").format(
                        Literal(EXPLAIN_TIMEOUT_MS)
                    )
                )
                row = connection.execute(statement, prepare=True).fetchone()
        if row is None:
            raise WarehouseError(f"explain gave no plan for: {sql}")
        return QueryPlan(sql=sql, format="json", plan=json.dumps(row[0]))

    def _serving_reader(self) -> Identifier:
        return Identifier(self._owner()[1]) if self.benchmark_run_id else READER

    @contextmanager
    def benchmark_environment(self, run_id: str) -> Iterator[Mapping[str, str]]:
        refuse_unless_run_id(run_id)
        url = environment(BENCHMARK_URL_VARIABLE)
        with diagnostics.benchmark_directories(
            run_id, self.type, self.threads
        ) as overrides:
            benchmark_target(
                url, live=(self.host, self.port, self.dbname), live_user=self.user
            )
            claim_benchmark(url, run_id)
            from metrics_book_runner.context import BENCHMARK_DEADLINE

            bounded_overrides = dict(overrides)
            if BENCHMARK_DEADLINE.get() is not None:
                config = json.loads(overrides["MB_BENCHMARK_WAREHOUSE_CONFIG"])
                config["settings"]["benchmark_deadline"] = BENCHMARK_DEADLINE.get()
                bounded_overrides["MB_BENCHMARK_WAREHOUSE_CONFIG"] = json.dumps(config)
            try:
                yield bounded_overrides
            finally:
                try:
                    clean_benchmark(url, run_id)
                except BaseException:
                    diagnostics.fail_benchmark(overrides)
                    raise

    def benchmark_size_bytes(self) -> int:
        if self.benchmark_run_id is None:
            raise WarehouseError("benchmark_config")
        with self._benchmark_connection() as connection:
            row = connection.execute(
                "select pg_database_size(current_database())"
            ).fetchone()
        assert row is not None
        return int(row[0])

    def _benchmark_connection(self) -> AbstractContextManager[Connection]:
        if self.benchmark_run_id:
            return benchmark_connection(self._owner()[0])
        return psycopg.connect(self._owner()[0])

    def explain_model(self, sql: str) -> QueryPlan:
        diagnostics.validate_sql(sql, self.sql_dialect)
        url = environment(DIAGNOSTICS_URL_VARIABLE)
        parts = url_parts(url, DIAGNOSTICS_URL_VARIABLE, "warehouse_diagnostics")
        if server(parts) != (self.host, self.port, self.dbname):
            raise WarehouseError("diagnostics_role")
        try:
            with psycopg.connect(url, connect_timeout=30) as connection:
                connection.read_only = True
                with connection.transaction(force_rollback=True):
                    if elevated(connection):
                        raise WarehouseError("diagnostics_role")
                    connection.execute("set local search_path = pg_catalog")
                    connection.execute(
                        "select set_config('statement_timeout', %s, true)",
                        (str(diagnostics.TIMEOUT_MS),),
                    )
                    row = connection.execute(
                        SQL("explain (format json) {}").format(SQL(sql)),
                        prepare=True,
                    ).fetchone()
        except psycopg.errors.QueryCanceled:
            raise WarehouseError("diagnostics_timeout") from None
        except psycopg.Error:
            raise WarehouseError("diagnostics_failed") from None
        if row is None:
            raise WarehouseError("diagnostics_failed")
        return QueryPlan(sql, "json", diagnostics.bounded_plan(json.dumps(row[0])))

    def _reader(self) -> tuple[str, str]:
        if self.benchmark_run_id:
            return self._owner()
        if self.reader_url is None or self.reader_user is None:
            raise WarehouseError(
                f"{READER_URL_VARIABLE} is not set; anfra and explain log in as "
                "warehouse_reader through it"
            )
        return self.reader_url, self.reader_user

    def _owner(self) -> tuple[str, str]:
        if self.url is None or self.user is None:
            raise WarehouseError(
                f"{URL_VARIABLE} is not set; loading, transforming, publishing, "
                "rollback and storage log in as the warehouse owner through it"
            )
        return self.url, self.user

    def storage(self) -> StorageReport:
        with psycopg.connect(self._owner()[0]) as connection:
            rows = connection.execute(
                "select n.nspname, coalesce(sum(pg_total_relation_size(c.oid)), 0)"
                " from pg_namespace as n"
                " left join pg_class as c"
                "   on c.relnamespace = n.oid and c.relkind in ('r', 'm')"
                " where n.nspname <> 'information_schema'"
                "   and n.nspname not like 'pg\\_%'"
                " group by n.nspname order by n.nspname"
            ).fetchall()
        return StorageReport(
            tuple(StoragePart("schema", name, int(size)) for name, size in rows)
        )


def url_parts(url: str, variable: str, user: str) -> dict[str, str]:
    try:
        parts = conninfo_to_dict(url)
    except psycopg.ProgrammingError:
        # Not chained: psycopg's message quotes the text, password and all.
        raise WarehouseError(
            f"{variable} is not a connection URL psycopg can read, such as "
            f"postgresql://{user}:<password>@postgres:5432/warehouse"
        ) from None
    unknown = sorted(set(parts) - URL_KEYS)
    missing = sorted({"host", "user", "dbname"} - set(parts))
    if unknown or missing:
        raise WarehouseError(
            f"{variable} must name host, user and database, and may add port "
            f"and password only; it lacks {missing or 'nothing'} and adds "
            f"{unknown or 'nothing'}"
        )
    return {key: str(value) for key, value in parts.items()}


def server(parts: dict[str, str]) -> tuple[str, int, str]:
    """The host, port and database a URL's parts name."""
    return parts["host"], int(parts.get("port", "5432")), parts["dbname"]


def run_schema(run_id: str) -> str:
    """The schema dbt builds a run's marts in, as the project's macro names it."""
    refuse_unless_run_id(run_id)
    return f"{RUN_SCHEMA_PREFIX}{uuid.UUID(run_id).hex[:12]}"


PUBLISHER_PROVISION_STEPS = (
    "Run `mb secrets provision --host-env /etc/metrics-book/<stack>.env` "
    "(replace <stack> with the deployment's name; with provider env add "
    "`--compose-override /etc/metrics-book/<stack>.override.yml`; add "
    "`--postgres-host <host>` if the warehouse host is not postgres; with "
    "infisical, which provision refuses, set WAREHOUSE_PUBLISHER_PASSWORD "
    "in the host env file and WAREHOUSE_PUBLISHER_DATABASE_URL in its jobs "
    "folder with user warehouse_publisher on the warehouse URL's host, port "
    "and database, using the host file's WAREHOUSE_PUBLISHER_PASSWORD). "
)
DEPLOYMENT_COMPOSE_STEPS = (
    "Use `dc` from the VM guide, step 3, with this deployment's project name, "
    "host env file and overrides. "
)


def publisher_unavailable(measured: str) -> WarehouseRefusal:
    """A seal or prune that cannot open the publisher's own login."""
    return WarehouseRefusal(
        "publisher_login_unavailable",
        field=PUBLISHER_URL_VARIABLE,
        value=measured,
        rule=(
            "Sealing and pruning a published generation run only as "
            "warehouse_publisher, which needs its own password and LOGIN."
        ),
        # The password stays in the postgres container's environment: psql reads
        # it with \\getenv, so it reaches no command line, history or log.
        suggestion=(
            PUBLISHER_PROVISION_STEPS
            + DEPLOYMENT_COMPOSE_STEPS
            + "Recreate both with `dc up -d --wait --force-recreate postgres jobs`. "
            "On a volume made before this login existed, run "
            "`dc exec postgres psql --username=postgres --dbname=metrics_book "
            "--no-psqlrc`, "
            "then `\\getenv publisher_password WAREHOUSE_PUBLISHER_PASSWORD` and "
            "`alter role warehouse_publisher login password :'publisher_password';`. "
            "Keep values off command lines and out of history."
        ),
    )


# libpq gives a failed connect no SQLSTATE, so its message tells the causes
# apart. The first marker found names the reason.
CONNECT_FAILURES = (
    ("password authentication failed", "password_rejected"),
    ("is not permitted to log in", "login_not_permitted"),
    ("permission denied for database", "connect_privilege"),
    ("too many connections for role", "role_connection_limit"),
    ("too many connections", "connection_limit"),
    ("remaining connection slots are reserved", "connection_limit"),
    ("too many clients", "connection_limit"),
    ("pg_hba.conf", "hba_rejected"),
    ("Connection refused", "unreachable"),
    ("could not translate host name", "unreachable"),
    ("No route to host", "unreachable"),
    ("timeout expired", "unreachable"),
)
LOGIN_FAILURES = frozenset({"password_rejected", "login_not_permitted"})
CONNECT_STEPS = {
    "connect_privilege": (
        "The project login owns the warehouse database and can revoke the "
        "publisher's CONNECT. The postgres healthcheck's replay of "
        "04_publication.sql grants it again every few seconds: check that "
        "`dc ps postgres` shows it healthy, then rerun."
    ),
    "connection_limit": (
        "The warehouse database's connection limit or the server's "
        "max_connections is full. In `dc exec postgres psql "
        "--username=postgres --dbname=metrics_book --no-psqlrc`, find the sessions "
        "in pg_stat_activity and lift a limit with `alter database warehouse "
        "connection limit -1`, or free server slots, then rerun."
    ),
    "role_connection_limit": (
        "The publisher's role connection limit is full. In `dc exec postgres "
        "psql --username=postgres --dbname=metrics_book --no-psqlrc`, inspect "
        "pg_stat_activity and lift the role's limit with "
        "`alter role warehouse_publisher connection limit -1`, then rerun."
    ),
    "hba_rejected": (
        "The server's pg_hba.conf has no line for the publisher. Recreate postgres "
        "so it reads the stack's pg_hba.conf, which has one, then rerun."
    ),
    "unreachable": (
        "The server did not answer. Check that `dc ps postgres` shows "
        f"it healthy and that {PUBLISHER_URL_VARIABLE} names the same host, port "
        "and database as the warehouse URL. If the URL is wrong, follow the "
        "publisher URL repair in docs/decisions/ops.md, then rerun."
    ),
}


def publisher_connect_refusal(error: psycopg.OperationalError) -> WarehouseRefusal:
    """Why the publisher could not connect, read from libpq's message. Only the
    reason is reported: the message names the host and the login."""
    message = str(error)
    reason = next(
        (reason for marker, reason in CONNECT_FAILURES if marker in message),
        "unreachable"
        if isinstance(error, psycopg.errors.ConnectionTimeout)
        else type(error).__name__,
    )
    if reason in LOGIN_FAILURES:
        return publisher_unavailable(reason)
    return WarehouseRefusal(
        "publisher_connect_failed",
        field=PUBLISHER_URL_VARIABLE,
        value=reason,
        rule=(
            "Sealing and pruning a published generation run only as "
            "warehouse_publisher, which must reach the warehouse database."
        ),
        suggestion=DEPLOYMENT_COMPOSE_STEPS
        + CONNECT_STEPS.get(
            reason,
            "Run `dc logs postgres` to see why the server ended the "
            "connection, then rerun.",
        ),
    )


def publisher_role(measured: str) -> WarehouseRefusal:
    """A publisher URL or session that is not the publisher's own login on this
    warehouse's server."""
    return WarehouseRefusal(
        "publisher_role",
        field=PUBLISHER_URL_VARIABLE,
        value=measured,
        rule=(
            "The publisher URL names the user warehouse_publisher on the warehouse "
            "URL's host, port and database, and its session runs as that login "
            "with search_path pg_catalog and read-write transactions."
        ),
        suggestion=(
            DEPLOYMENT_COMPOSE_STEPS
            + "A database default changed the session's role: in `dc exec postgres "
            "psql --username=postgres --dbname=metrics_book --no-psqlrc`, list "
            "the defaults with `\\drds`, remove the warehouse database's with "
            "`alter database warehouse reset role`, then rerun."
            if measured == "session"
            else (
                "Remove the wrong URL before provisioning again. With sops, run "
                "`mb secrets remove WAREHOUSE_PUBLISHER_DATABASE_URL "
                "--container jobs`. "
                "With provider env, delete the JOBS_WAREHOUSE_PUBLISHER_DATABASE_URL "
                "line from the host env file. "
                + PUBLISHER_PROVISION_STEPS
                + DEPLOYMENT_COMPOSE_STEPS
                + "Recreate jobs with `dc up -d --wait --force-recreate jobs`. "
                "Keep values off command lines and out of history."
            )
        ),
    )


def publication_owned(connection: Session, schema: str) -> bool:
    """Whether the publication owner holds schema. Both the project login's
    session, which it could have given defaults, and the publisher's read it:
    every name and operator is qualified, so no search_path or planted operator
    decides it."""
    return connection.execute(
        "select exists(select from pg_catalog.pg_namespace n "
        "join pg_catalog.pg_roles r on r.oid operator(pg_catalog.=) n.nspowner "
        "where n.nspname operator(pg_catalog.=) %s::pg_catalog.name "
        "and r.rolname operator(pg_catalog.=) "
        "'warehouse_publication'::pg_catalog.name)",
        (schema,),
    ).fetchone() == (True,)


def lock_serving(connection: psycopg.Connection[Any]) -> None:
    # CREATE IF NOT EXISTS alone can race before there is a table to lock.
    connection.execute(
        "select pg_catalog.pg_advisory_xact_lock("
        "pg_catalog.hashtext('metrics_book.serving'))"
    )
    connection.execute("create schema if not exists serving")
    connection.execute(
        "create table if not exists serving.served_run ("
        " run_id uuid primary key,"
        " published_at timestamptz not null default now())"
    )
    connection.execute("lock table serving.served_run in exclusive mode")


def serve(
    connection: psycopg.Connection[tuple[Any, ...]],
    schema: str,
    *,
    reader: Identifier = READER,
    empty: bool = False,
    marts: tuple[str, ...] | None = None,
) -> None:
    """Points every view in marts at schema's relations and lets the reader
    select them, inside the caller's transaction: a reader waits for its
    commit, then reads the new views. A view reads with its owner's rights, so
    the reader needs nothing on the run's schema."""
    names = [
        row[0] for row in connection.execute(RELATIONS, (schema, ["r", "v", "m", "p"]))
    ]
    if empty and names:
        raise WarehouseError("empty manifest disagrees with built marts")
    if not names and not empty:
        raise WarehouseError(
            f"publish_no_marts: schema {schema} holds no marts; "
            "dbt builds a run's marts there "
            "when MB_RUN_ID is the run's id"
        )
    if marts is not None:
        if not empty and not marts:
            raise WarehouseError("publish_no_marts: manifest names no marts")
        missing = sorted(set(marts) - set(names))
        if missing:
            raise WarehouseError(
                f"publish_marts_mismatch: missing marts {', '.join(missing)}; "
                "restore the manifest's built marts"
            )
        names = list(marts)
    for (view,) in connection.execute(RELATIONS, (SERVED_SCHEMA, ["v"])).fetchall():
        connection.execute(SQL("drop view {}.{}").format(MARTS, Identifier(view)))
    for name in names:
        connection.execute(
            SQL("create view {}.{} as select * from {}.{}").format(
                MARTS, Identifier(name), Identifier(schema), Identifier(name)
            )
        )
        connection.execute(
            SQL("grant select on {}.{} to {}").format(MARTS, Identifier(name), reader)
        )
    connection.execute(SQL("grant usage on schema {} to {}").format(MARTS, reader))


def warehouse(config: WarehouseConfig) -> PostgresWarehouse:
    refuse_unknown_settings(config, SETTINGS)
    if (
        "benchmark_deadline" in config.settings
        and config.settings.get("benchmark_run_id") is None
    ):
        raise WarehouseError("benchmark_config")
    deadline = config.settings.get("benchmark_deadline")
    if isinstance(deadline, float):
        from metrics_book_runner.context import BENCHMARK_DEADLINE

        BENCHMARK_DEADLINE.set(deadline)
    run_id = config.settings.get("benchmark_run_id")
    if run_id is not None:
        diagnostics.benchmark_root(run_id)
        url = environment(BENCHMARK_URL_VARIABLE)
        benchmark_target(url)
        return PostgresWarehouse(
            url=url, threads=threads(config), benchmark_run_id=str(run_id)
        )
    return PostgresWarehouse(
        # serve_init holds only the reader's; jobs holds both.
        url=os.environ.get(URL_VARIABLE) or None,
        reader_url=os.environ.get(READER_URL_VARIABLE) or None,
        export_reader_url=os.environ.get(EXPORT_URL_VARIABLE) or None,
        publisher_url=os.environ.get(PUBLISHER_URL_VARIABLE) or None,
        threads=threads(config),
    )


@contextmanager
def benchmark_connection(url: str) -> Iterator[Connection]:
    connection = psycopg.connect(
        url, connect_timeout=30, options=diagnostics.connection_options()
    )
    try:
        yield connection
        connection.commit()
    finally:
        # A rollback after interruption could block past the total cap.
        connection.close()


def benchmark_target(
    url: str,
    *,
    live: tuple[str, int, str] | None = None,
    live_user: str | None = None,
) -> None:
    parts = url_parts(url, BENCHMARK_URL_VARIABLE, "benchmark_owner")
    if (
        parts["dbname"] != "warehouse_benchmark"
        or parts["user"] != "benchmark_owner"
        or (live is not None and server(parts) == live)
        or parts["user"] == live_user
    ):
        raise WarehouseError("benchmark_target")
    try:
        with benchmark_connection(url) as connection:
            actual = connection.execute(
                "select current_database() = 'warehouse_benchmark'"
                " and current_user = 'benchmark_owner'"
                " and not (rolsuper or rolcreaterole or rolcreatedb or rolreplication"
                " or rolbypassrls) and not exists("
                " select 1 from pg_auth_members where member = r.oid)"
                " from pg_roles r where rolname = current_user"
            ).fetchone()
            if live is not None and connection.execute(
                "select has_database_privilege(current_user, %s, 'CONNECT')", (live[2],)
            ).fetchone() != (False,):
                raise WarehouseError("benchmark_target")
            if actual != (True,):
                raise WarehouseError("benchmark_target")
    except psycopg.Error:
        raise WarehouseError("benchmark_target") from None


def claim_benchmark(url: str, run_id: str) -> None:
    try:
        with benchmark_connection(url) as connection:
            marker = connection.execute(
                "select to_regclass('benchmark_control.run')"
            ).fetchone()
            if marker and marker[0]:
                row = connection.execute(
                    "select run_id::text from benchmark_control.run"
                ).fetchall()
                if row != [(run_id,)]:
                    raise WarehouseError("benchmark_busy")
                return
            existing = connection.execute(
                "select exists(select 1 from pg_namespace where nspname !~ '^pg_'"
                " and nspname not in ('public', 'information_schema'))"
                " or exists(select 1 from pg_class"
                " where relnamespace = 'public'::regnamespace)"
                " or exists(select 1 from pg_proc"
                " where pronamespace = 'public'::regnamespace)"
            ).fetchone()
            if existing is None or existing[0]:
                raise WarehouseError("benchmark_busy")
            connection.execute("create schema benchmark_control")
            connection.execute(
                "create table benchmark_control.run ("
                " singleton boolean primary key default true check(singleton),"
                " run_id uuid not null)"
            )
            connection.execute(
                "insert into benchmark_control.run (run_id) values (%s)", (run_id,)
            )
    except psycopg.Error:
        raise WarehouseError("benchmark_failed") from None


def clean_benchmark(url: str, run_id: str) -> None:
    try:
        with benchmark_connection(url) as connection:
            marker = connection.execute(
                "select run_id::text from benchmark_control.run"
            ).fetchall()
            if marker != [(run_id,)]:
                raise WarehouseError("benchmark_busy")
            # Killing a client can leave its running statement holding schema locks.
            connection.execute(
                "select pg_terminate_backend(pid) from pg_stat_activity "
                "where datname = current_database() and pid <> pg_backend_pid()"
                " and usename = current_user"
            ).fetchall()
            schemas = connection.execute(
                "select nspname from pg_namespace where nspname !~ '^pg_'"
                " and nspname <> 'information_schema'"
            ).fetchall()
            for (name,) in schemas:
                connection.execute(
                    SQL("drop schema {} cascade").format(Identifier(name))
                )
            connection.execute("create schema public")
    except psycopg.Error:
        raise WarehouseError("benchmark_failed") from None


def elevated(connection: psycopg.Connection[tuple[Any, ...]]) -> bool:
    row = connection.execute(
        "select current_setting('is_superuser') = 'on'"
        " or pg_has_role(current_user, datdba, 'member')"
        " from pg_database where datname = current_database()"
    ).fetchone()
    return row is None or bool(row[0])
