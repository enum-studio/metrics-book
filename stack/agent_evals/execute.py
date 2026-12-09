import json
import shutil
import sys
from graphlib import TopologicalSorter
from pathlib import Path
from typing import Any

import duckdb

from metrics_book import lake
from metrics_book.dbt_rules.harness import HarnessError, dev_harness


def execute_capture(
    capture: dict[str, Any],
    database: Path,
    *,
    models_only: bool = False,
    portal: Path = Path("/seed/imports/sample_wholesale_portal.csv"),
) -> None:
    from metrics_book_runner.warehouses.ddl import allow_only_directory, create_schema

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
    # Marts go to the lake beside the database, as the profile builds them; a
    # lake left from an earlier capture there would hold its tables.
    folder = lake.folder_of(database)
    if not models_only and folder.exists():
        shutil.rmtree(folder)
    lake.prepare(folder)
    with duckdb.connect(str(database), config=lake.config()) as connection:
        lake.attach(connection, folder)
        schemas = {
            r[0]
            for r in connection.execute(
                "select schema_name from information_schema.schemata"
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
                # The lake's marts schema is made when the lake is prepared.
                if node.get("database") != lake.ALIAS and node["schema"] not in schemas:
                    create_schema(connection, node["schema"])
                    schemas.add(node["schema"])
                relation.create(node["relation_name"])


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
