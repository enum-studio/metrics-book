"""Helpers the warehouse tests share: marts as dbt would write them, a dbt
manifest naming them, a build run in the run ledger, a reader that keeps
querying during a switch, and a comparison of two loads of the same rows."""

import json
import os
import shutil
import sys
import threading
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

import psycopg
import pytest
import yaml
from psycopg.conninfo import make_conninfo
from psycopg.sql import SQL, Identifier
from runner_support import REPOSITORY
from testkit.dbt import run_dbt
from testkit.postgres import PASSWORDS, Database

from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import run_schema

DBT = Path(sys.executable).with_name("dbt")
ORDER_COLUMNS = (("order_id", "varchar"), ("net_sales", "decimal(18, 4)"))
# The folder that holds the sample source's package, sample_ecommerce.
SAMPLE_DATA = REPOSITORY / "templates" / "ecommerce" / "sample_data"
# dlt's own ids, which every load of the same rows gives new values.
DLT_IDS = frozenset({"_dlt_load_id", "_dlt_id", "_dlt_parent_id", "_dlt_root_id"})


def planning_query() -> str:
    relations = SQL(" cross join ").join(
        SQL("(values (1)) as {}").format(Identifier(f"planning_{index}"))
        for index in range(40)
    )
    return SQL("select 1 as result from {}").format(relations).as_string()


def recorded_run(context: JobContext) -> str:
    """A passed build run in the run ledger, as the chain that built a run
    leaves it, for a test to build and publish. Publish records its intent only
    for a run the ledger holds (publish_intent_record, migration 0100). The
    run's lock is released, as its runner's session would be, while the
    context's own locks stay held."""
    run_id = records.start_run(
        context.connection, job="chain", trigger="manual", git_sha=context.git_sha
    )
    records.finish_run(context.connection, run_id, "passed", None, release_locks=False)
    context.connection.execute(
        "select pg_advisory_unlock(hashtext(%s), hashtext(%s))",
        (records.RUN_LOCK, run_id),
    )
    return run_id


def served_path(warehouse: DuckdbWarehouse) -> Path:
    """The catalog the manifest names: what anfra opens."""
    document = yaml.safe_load((warehouse.anfra_config / "data_sources.yml").read_text())
    return Path(document["data_sources"]["serve"]["connection"]["path"].split("?")[0])


def views_path(warehouse: DuckdbWarehouse, run: str) -> Path:
    """The run's catalog of views over its sealed Parquet."""
    return warehouse.anfra_config / f"serve-{run}.duckdb"


def tables_path(warehouse: DuckdbWarehouse, run: str) -> Path:
    """The run's marts as DuckDB tables, sealed in its generation."""
    return warehouse.marts.resolve() / run / ".serve" / "serve.duckdb"


def forget_tables(warehouse: DuckdbWarehouse) -> None:
    """Leaves every published generation as a runner did before publish wrote
    tables: no table file, no record of one, and the manifest on the run's views."""
    for record in warehouse.marts.glob("*/.publication.json"):
        document = json.loads(record.read_text())
        if document.pop("served_tables", None) is not None:
            record.write_text(json.dumps(document))
            shutil.rmtree(record.parent / ".serve")
    if (run := warehouse.current_run()) is not None:
        warehouse._activate(run)


def write_duckdb_run(warehouse: DuckdbWarehouse, run_id: str, net_sales: int) -> None:
    """One build into the lake: fct_orders with one order of this net sales, as a
    dbt build leaves it after lake_prepare and before lake_maintain's compaction
    has anything to do. `run_id` names the run the test goes on to publish; the
    lake holds only the latest state, so publish serves what was written last."""
    from warehouses.lake_support import built_lake, orders

    built_lake(warehouse, orders(net_sales))


def finishes(action: Callable[[], object], fifo: Path) -> BaseException | None:
    """What action raised, or None. Fails the test if it blocks opening fifo,
    which no interrupt reaches, by opening the other end to let it go."""
    outcome: list[BaseException | None] = []

    def attempt() -> None:
        try:
            action()
        except Exception as error:
            outcome.append(error)
        else:
            outcome.append(None)

    thread = threading.Thread(target=attempt, daemon=True)
    thread.start()
    thread.join(20)
    if thread.is_alive():
        os.close(os.open(fifo, os.O_WRONLY | os.O_NONBLOCK))
        thread.join(20)
        pytest.fail(f"blocked opening the FIFO at {fifo}")
    return outcome[0]


def mart_node(
    name: str,
    columns: Sequence[tuple[str, str]],
    *,
    package: str = "acme",
    folder: str = "marts",
    materialized: str = "table",
) -> dict[str, object]:
    return {
        "resource_type": "model",
        "package_name": package,
        "name": name,
        "alias": name,
        "database": "lake",
        "schema": "marts",
        "fqn": [package, "orders_base", folder, name],
        "config": {"materialized": materialized},
        "columns": {
            column: {"name": column, "data_type": kind} for column, kind in columns
        },
    }


PUBLISH_MANIFEST = {
    "metadata": {"project_name": "acme"},
    "nodes": {"model.acme.fct_orders": mart_node("fct_orders", ORDER_COLUMNS)},
}


def write_manifest(path: Path, nodes: Mapping[str, Mapping[str, object]]) -> Path:
    """A dbt manifest with these nodes, a staging model and another package's
    marts table beside them, neither of which is served."""
    others = {
        "model.acme.stg_orders": mart_node(
            "stg_orders", ORDER_COLUMNS, folder="staging", materialized="view"
        ),
        "model.dbt_project_evaluator.fct_model_naming": mart_node(
            "fct_model_naming",
            (("resource_name", "varchar"),),
            package="dbt_project_evaluator",
            materialized="table",
        ),
    }
    path.write_text(
        json.dumps({"metadata": {"project_name": "acme"}, "nodes": {**others, **nodes}})
    )
    return path


def orders_manifest(path: Path) -> Path:
    return write_manifest(
        path, {"model.acme.fct_orders": mart_node("fct_orders", ORDER_COLUMNS)}
    )


def dbt_debug(tmp_path: Path, target: Mapping[str, object]) -> str:
    """Runs dbt debug on a project with no models and a profile holding target."""
    project = tmp_path / "dbt_project"
    project.mkdir()
    (project / "dbt_project.yml").write_text(
        yaml.safe_dump(
            {
                "name": "warehouse_test",
                "version": "1.0.0",
                "config-version": 2,
                "profile": "metrics_book",
            }
        )
    )
    profiles = {"metrics_book": {"target": "run", "outputs": {"run": dict(target)}}}
    (project / "profiles.yml").write_text(yaml.safe_dump(profiles))
    completed = run_dbt(
        "debug",
        "--project-dir",
        str(project),
        "--profiles-dir",
        str(project),
        check=False,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    return completed.stdout


class Reader(threading.Thread):
    """Runs read() until stopped, keeping every answer and every error."""

    def __init__(self, read: Callable[[], object]) -> None:
        super().__init__(daemon=True)
        self.read = read
        self.answers: list[object] = []
        self.errors: list[str] = []
        self.stopped = threading.Event()

    def run(self) -> None:
        while not self.stopped.is_set():
            # Kept, not swallowed: an error during a switch is what the test
            # looks for.
            try:
                self.answers.append(self.read())
            except Exception as error:
                self.errors.append(str(error))

    def stop(self) -> None:
        self.stopped.set()
        self.join()


def warehouse_url(server: Database, role: str = "warehouse") -> str:
    """A warehouse role on the warehouse database of this checkout's test server."""
    password = PASSWORDS[role]
    return f"postgresql://{role}:{password}@127.0.0.1:{server.port}/warehouse"


def publisher_of(url: str) -> str:
    """The publisher's login on the same server and database as url."""
    password = PASSWORDS["warehouse_publisher"]
    return make_conninfo(url, user="warehouse_publisher", password=password)


def empty_warehouse(url: str) -> None:
    """Drops every schema the warehouse role made, every sealed run schema, and its
    routines in public, so each test starts bare. A routine left in public refuses
    every later prune."""
    with psycopg.connect(url, autocommit=True) as connection:
        sealed = connection.execute(
            "select n.nspname from pg_namespace n join pg_roles r on r.oid=n.nspowner"
            " where r.rolname = 'warehouse_publication'"
            " and n.nspname ~ '^marts__[0-9a-f]{12}$'"
        ).fetchall()
        owned = connection.execute(
            "select nspname from pg_namespace"
            " where nspowner = 'warehouse'::regrole and nspname <> 'public'"
        ).fetchall()
        # The serving views go first: prune refuses a generation they read.
        for (schema,) in owned:
            connection.execute(SQL("drop schema {} cascade").format(Identifier(schema)))
        # Only the publisher's own login may prune. It connects only when
        # there is something to prune, so a bare warehouse needs no publisher.
        if sealed:
            with psycopg.connect(publisher_of(url), autocommit=True) as publisher:
                for (schema,) in sealed:
                    publisher.execute("select publication_control.prune(%s)", (schema,))
        routines = connection.execute(
            "select p.proname from pg_proc p"
            " join pg_namespace n on n.oid = p.pronamespace"
            " where n.nspname = 'public' and p.proowner = 'warehouse'::regrole"
        ).fetchall()
        for (routine,) in routines:
            connection.execute(
                SQL("drop routine public.{}").format(Identifier(routine))
            )


def write_postgres_run(url: str, run_id: str, net_sales: int) -> None:
    """One run's fct_orders mart in its own schema, as dbt-postgres builds it."""
    schema = Identifier(run_schema(run_id))
    with psycopg.connect(url) as connection:
        connection.execute(SQL("create schema {}").format(schema))
        connection.execute(
            SQL(
                "create table {}.fct_orders as"
                " select 'o1'::text as order_id, %s::numeric(18, 4) as net_sales"
            ).format(schema),
            (net_sales,),
        )


def column_types(url: str, schema: str) -> dict[str, list[tuple[str, str, bool]]]:
    """Each data table of schema: its columns in order, as name, the type as
    Postgres prints it, and whether it is not null."""
    with psycopg.connect(url) as connection:
        found = connection.execute(
            "select c.relname, a.attname, format_type(a.atttypid, a.atttypmod),"
            " a.attnotnull"
            " from pg_attribute as a"
            " inner join pg_class as c on a.attrelid = c.oid"
            " inner join pg_namespace as n on c.relnamespace = n.oid"
            " where n.nspname = %s and c.relkind = 'r' and a.attnum > 0"
            " and not a.attisdropped and not starts_with(c.relname, '_dlt_')"
            " order by c.relname, a.attnum",
            (schema,),
        ).fetchall()
    tables: dict[str, list[tuple[str, str, bool]]] = {}
    for table, column, kind, not_null in found:
        tables.setdefault(table, []).append((column, kind, not_null))
    return tables


def compare_rows(url: str, schema: str, other: str) -> dict[str, tuple[int, int]]:
    """Each data table of schema: its rows, and the rows that are in only one of
    schema and other, dlt's own ids aside."""
    compared = {}
    with psycopg.connect(url) as connection:
        for table, columns in column_types(url, schema).items():
            names = SQL(", ").join(
                Identifier(name) for name, _, _ in columns if name not in DLT_IDS
            )
            mine = SQL("select {} from {}").format(names, Identifier(schema, table))
            theirs = SQL("select {} from {}").format(names, Identifier(other, table))
            [(rows, differing)] = connection.execute(
                SQL(
                    "select (select count(*) from {table}), (select count(*) from"
                    " (({mine} except all {theirs}) union all"
                    " ({theirs} except all {mine})) as only_in_one)"
                ).format(table=Identifier(schema, table), mine=mine, theirs=theirs)
            ).fetchall()
            compared[table] = (rows, differing)
    return compared
