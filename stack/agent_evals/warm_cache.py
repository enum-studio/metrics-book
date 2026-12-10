import json
import shutil
from itertools import groupby
from pathlib import Path

import duckdb

from metrics_book import lake
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book_runner.warehouses import ddl


def write_shapes(built: Path, catalog: Path) -> None:
    """Writes built's schemas, tables, views, columns and types, without a row."""
    catalog.parent.mkdir()
    with duckdb.connect(str(catalog)) as connection:
        ddl.attach_read_only(connection, built, "built")
        columns = connection.execute(
            "select table_schema, table_name, table_type, column_name, data_type "
            "from information_schema.columns join information_schema.tables "
            "using (table_catalog, table_schema, table_name) "
            "where table_catalog = 'built' "
            "order by table_schema, table_name, ordinal_position"
        ).fetchall()
        for schema in {row[0] for row in columns} - {"main"}:
            ddl.create_schema(connection, schema)
        for (schema, name, kind), rows in groupby(columns, lambda row: row[:3]):
            if kind == "VIEW":
                # A view reads other relations, so its definition must not be copied.
                # column_type accepts words, so a list is spelled `varchar array`.
                shape = [(r[3], r[4].lower().replace("[]", " array")) for r in rows]
                ddl.create_empty_view(connection, schema, name, shape)
            else:
                relation = connection.table(f"built.{schema}.{name}")
                relation.limit(0).create(f"{schema}.{name}")
        connection.execute("detach built")
    # Marts live in the lake beside each database: empty tables of the same shape.
    shapes = lake.folder_of(catalog)
    lake.prepare(shapes)
    with lake.connect(shapes) as connection:
        lake.attach(connection, lake.folder_of(built), read_only=True, alias="built")
        names = connection.execute(
            "select table_name from information_schema.tables "
            "where table_catalog = 'built' and table_schema = ?",
            [lake.SCHEMA],
        ).fetchall()
        # create() places a table in the default catalog, whatever it names.
        connection.execute(f"use {lake.ALIAS}")
        for (name,) in names:
            connection.table(f"built.{lake.SCHEMA}.{name}").limit(0).create(
                f"{lake.SCHEMA}.{name}"
            )


with dev_harness(Path("transform"), state=Path("/opt/eval-cache/catalog")) as harness:
    harness.load_sample_rows()
    # wholesale_portal's project has its own webshop source over these rows.
    with duckdb.connect(str(harness.database)) as database:
        database.execute("create schema raw_webshop")
        for (table,) in database.execute(
            "select table_name from information_schema.tables "
            "where table_schema = 'raw_sample_ecommerce'"
        ).fetchall():
            database.table(f"raw_sample_ecommerce.{table}").create(
                f"raw_webshop.{table}"
            )
    # The chain loads raw_records before every build; with no chain here, each
    # declared source no loader made is created empty, as mb check's build does.
    harness.dbt("parse")
    harness.create_empty_sources(
        json.loads((harness.target / "manifest.json").read_text())
    )
    shutil.copyfile(harness.database, Path("/opt/eval-cache/raw.duckdb"))
    harness.dbt("build")
    lake.maintain(harness.lake)
    write_shapes(harness.database, Path("/opt/eval-cache/compile/build.duckdb"))
