"""Helpers the catalog reader tests share: pipeline packages loaded into the
warehouse under test, and a snapshot of what the warehouse holds."""

import shutil
import textwrap
from pathlib import Path

import duckdb
import psycopg
from jobs.jobs_support import FIXTURE, Runs
from psycopg.sql import SQL, Identifier

from metrics_book_runner.catalog.dbt import (
    Artifact,
    read_artifacts,
)
from metrics_book_runner.catalog.graph import Graph
from metrics_book_runner.jobs import load, publish, transform
from metrics_book_runner.jobs.catalog import generate_artifacts
from metrics_book_runner.warehouses import Warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse

# Two resources; orders nests a list, which dlt writes as the child table
# orders__lines.
SHOP = """
import dlt


@dlt.source(name="shop")
def source():
    @dlt.resource(name="orders", write_disposition="replace")
    def orders():
        yield {
            "order_id": "o1",
            "total": 1.5,
            "lines": [{"sku": "a", "quantity": 1}, {"sku": "b", "quantity": 2}],
        }

    @dlt.resource(name="customers", write_disposition="replace")
    def customers():
        yield {"customer_id": 7}

    return orders, customers
"""

SYSTEM_SCHEMAS = ("information_schema", "pg_catalog")


def write_package(project_root: Path, name: str, source: str) -> None:
    package = project_root / "pipelines" / name
    package.mkdir(parents=True, exist_ok=True)
    (package / "__init__.py").write_text(textwrap.dedent(source))


def load_packages(runs: Runs) -> None:
    """Loads the fixture pipeline fixture_orders and the package shop."""
    pipelines = runs.project.root / "pipelines"
    shutil.copytree(
        FIXTURE.parent / "pipelines" / "fixture_orders", pipelines / "fixture_orders"
    )
    write_package(runs.project.root, "shop", SHOP)
    load.run(runs.start("load"))


def built_artifacts(runs: Runs, out_dir: Path) -> tuple[Artifact, Artifact]:
    """Builds and publishes the fixture dbt project in one run, then has dbt
    write its manifest and catalog into out_dir and reads them."""
    context = runs.start("chain")
    transform.run(context)
    publish.run(context)
    generate_artifacts(context, out_dir)
    return read_artifacts(out_dir)


def edges_of(graph: Graph) -> set[tuple[str, str, str]]:
    return {(e.child_id, e.parent_id, e.edge_type) for e in graph.edges}


def snapshot(warehouse: Warehouse) -> dict[str, object]:
    """Every schema and table the warehouse holds with the rows of each, and for
    duckdb the build file's size and modification time."""
    if isinstance(warehouse, DuckdbWarehouse):
        if not warehouse.build_path.exists():
            return {}
        stat = warehouse.build_path.stat()
        with duckdb.connect(str(warehouse.build_path), read_only=True) as duck:
            schemas = duck.execute(
                "select schema_name from information_schema.schemata"
                " where schema_name <> all(?) order by 1",
                [list(SYSTEM_SCHEMAS)],
            ).fetchall()
            tables = duck.execute(
                "select schema_name, table_name, estimated_size from duckdb_tables()"
                " order by 1, 2"
            ).fetchall()
        return {
            "file": (stat.st_size, stat.st_mtime_ns),
            "schemas": schemas,
            "tables": tables,
        }
    assert isinstance(warehouse, PostgresWarehouse)
    with psycopg.connect(warehouse.url) as connection:
        schemas = connection.execute(
            "select nspname from pg_namespace where nspname <> all(%s)"
            " and nspname not like 'pg\\_%%' order by 1",
            (list(SYSTEM_SCHEMAS),),
        ).fetchall()
        found = connection.execute(
            "select table_schema, table_name from information_schema.tables"
            " where table_schema <> all(%s) order by 1, 2",
            (list(SYSTEM_SCHEMAS),),
        ).fetchall()
        tables = [
            (
                schema,
                table,
                connection.execute(
                    SQL("select count(*) from {}.{}").format(
                        Identifier(schema), Identifier(table)
                    )
                ).fetchone(),
            )
            for schema, table in found
        ]
    return {"schemas": schemas, "tables": tables}
