import json
import shutil
import sys
from graphlib import TopologicalSorter
from pathlib import Path
from typing import Any

import duckdb

from metrics_book import duckdb_open, lake
from metrics_book.dbt_rules.harness import HarnessError, dev_harness

# The marts captured SQL builds: a plain DuckDB file beside the database,
# attached under the lake's alias so captured SQL reads `lake.marts.<mart>` as
# it compiled. Never a DuckLake: a SELECT on an attached lake could call
# ducklake_* functions that rewrite another mart, and the grader reads these
# marts. The unit-test step copies them into a lake afterwards, in this code.
MARTS_FILE = lake.PLAIN_FILE


def execute_capture(
    capture: dict[str, Any],
    database: Path,
    *,
    models_only: bool = False,
    portal: Path = Path("/seed/imports/sample_wholesale_portal.csv"),
) -> None:
    from metrics_book_runner.warehouses.ddl import (
        allow_only_directory,
        create_schema,
        identifier,
        string_literal,
    )

    nodes = {
        uid: n
        for uid, n in capture["nodes"].items()
        if n["package_name"] != "dbt_project_evaluator"
        and n["resource_type"]
        in ({"model", "snapshot"} if models_only else {"model", "snapshot", "test"})
    }
    graph = {
        uid: set(n["depends_on"]["nodes"]) & nodes.keys() for uid, n in nodes.items()
    }
    folder = lake.folder_of(database)
    marts = database.parent / MARTS_FILE
    marts.unlink(missing_ok=True)
    with duckdb_open.connect(str(database), config=dict(lake.CLOSED)) as connection:
        connection.execute(
            f"attach {string_literal(marts)} as {identifier(lake.ALIAS)}"
        )
        connection.execute(
            f"create schema {identifier(lake.ALIAS)}.{identifier(lake.SCHEMA)}"
        )
        row = connection.execute("select current_database()").fetchone()
        assert row is not None
        home = identifier(row[0])
        schemas = {
            r[0]
            for r in connection.execute(
                "select schema_name from information_schema.schemata "
                "where catalog_name = current_database()"
            ).fetchall()
        }
        if portal.is_file():
            for source in capture["sources"].values():
                if (
                    source["source_name"] == "wholesale_portal"
                    and source["name"] == "order_lines"
                ):
                    if source["schema"] not in schemas:
                        create_schema(connection, source["schema"])
                        schemas.add(source["schema"])
                    connection.read_csv(str(portal)).create(source["relation_name"])
        connection.execute("set temp_directory = ''")
        allow_only_directory(connection, database.parent)
        for uid in TopologicalSorter(graph).static_order():
            node = nodes[uid]
            if node["config"].get("materialized") == "ephemeral":
                continue
            sql = node.get("compiled_code") or ""
            statements = duckdb.extract_statements(sql)
            if (
                len(statements) != 1
                or statements[0].type != duckdb.StatementType.SELECT
            ):
                raise ValueError(f"eval_select_required: {uid}: require one SELECT")
            relation = connection.sql(sql)
            if node["resource_type"] == "test":
                count = relation.aggregate("count(*)").fetchone()
                assert count is not None
                if count[0] != 0:
                    raise ValueError(f"eval_data_test_failed: {uid}")
            else:
                # The marts schema is made above, in trusted code.
                in_lake = node.get("database") == lake.ALIAS
                if not in_lake and node["schema"] not in schemas:
                    create_schema(connection, node["schema"])
                    schemas.add(node["schema"])
                # create() places a table in the default catalog's schema, so a
                # mart is created with the lake's alias as the default.
                if in_lake:
                    connection.execute(f"use {identifier(lake.ALIAS)}")
                try:
                    relation.create(node["relation_name"])
                finally:
                    connection.execute(f"use {home}")
    if models_only:
        # Unit tests: the harness's own dbt reads its inputs' columns from the
        # lake it attaches, so the built marts are copied there once no
        # captured SQL runs. Nothing graded reads that lake.
        _copy_into_lake(marts, folder)


def _copy_into_lake(marts: Path, folder: Path) -> None:
    from metrics_book_runner.warehouses.ddl import identifier, string_literal

    lake.prepare(folder)
    with lake.connect(folder) as connection:
        connection.execute(f"attach {string_literal(marts)} as built (read_only)")
        names = connection.execute(
            "select table_name from information_schema.tables "
            "where table_catalog = 'built' and table_schema = ?",
            [lake.SCHEMA],
        ).fetchall()
        schema = f"{identifier(lake.ALIAS)}.{identifier(lake.SCHEMA)}"
        for (name,) in names:
            connection.execute(
                f"create or replace table {schema}.{identifier(name)} as "
                f"select * from built.{identifier(lake.SCHEMA)}.{identifier(name)}"
            )
    marts.unlink()


if __name__ == "__main__":
    capture = json.loads(Path(sys.argv[1]).read_text())
    raw = Path("/opt/eval-cache/raw.duckdb")
    try:
        if sys.argv[-1] == "--units":
            # Unit tests need input metadata, but own only this database. The
            # model SQL they compile reads no file, as in the capture compile.
            with dev_harness(Path(sys.argv[2]), catalog=raw, sealed=True) as harness:
                execute_capture(capture, harness.database, models_only=True)
                harness.dbt("test", "--select", "test_type:unit")
        else:
            database = Path(sys.argv[2])
            shutil.copyfile(raw, database)
            execute_capture(capture, database)
    except (duckdb.Error, ValueError, HarnessError) as error:
        print(error, file=sys.stderr)
        raise SystemExit(3) from error
