"""Native operations on files the step identity can write."""

import json
import os
import sys
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from typing import Any

import duckdb

from metrics_book import duckdb_open
from metrics_book_runner.warehouses import WarehouseError, native, raw_copies
from metrics_book_runner.warehouses.pruning import Catalog, PruneBlockerError


def catalog_data(catalog: Catalog) -> list[object]:
    return [
        [
            [
                schema,
                name,
                kind,
                [
                    list(item)
                    for item in sorted(catalog.dependencies.get((schema, name), ()))
                ],
                catalog.definitions.get((schema, name)),
            ]
            for (schema, name), kind in sorted(catalog.relations.items())
        ],
        sorted(catalog.schemas),
    ]


def read_catalog(value: Any) -> Catalog:
    if not isinstance(value, list) or len(value) != 2 or not isinstance(value[0], list):
        raise native.malformed(value)
    relations, dependencies, definitions = {}, {}, {}
    schemas = frozenset(native.strings(value[1]))
    for row in value[0]:
        if (
            not isinstance(row, list)
            or len(row) != 5
            or any(type(item) is not str for item in row[:3])
            or row[2] not in {"table", "view", "other"}
            or not isinstance(row[3], list)
            or (row[4] is not None and type(row[4]) is not str)
        ):
            raise native.malformed(value)
        relation = (row[0], row[1])
        if relation in relations:
            raise native.malformed(value)
        relations[relation] = row[2]
        found = set()
        for dependency in row[3]:
            pair = native.strings(dependency)
            if len(pair) != 2:
                raise native.malformed(value)
            found.add((pair[0], pair[1]))
        dependencies[relation] = frozenset(found)
        if row[4] is not None:
            definitions[relation] = row[4]
    if any(item not in relations for found in dependencies.values() for item in found):
        raise native.malformed(value)
    return Catalog(relations, dependencies, schemas, definitions)


class RemoteConnection:
    def __init__(self, session: native.NativeSession) -> None:
        self.session = session
        self.rows: list[tuple[Any, ...]] = []

    def execute(self, sql: str, parameters: object = None) -> "RemoteConnection":
        value = self.session.call("execute", sql, parameters)
        if not isinstance(value, list) or any(
            not isinstance(row, list)
            or any(
                item is not None and type(item) not in {str, int, bool, float}
                for item in row
            )
            for row in value
        ):
            raise native.malformed(value)
        self.rows = [tuple(row) for row in value]
        return self

    def fetchall(self) -> list[tuple[Any, ...]]:
        return self.rows

    def fetchone(self) -> tuple[Any, ...] | None:
        return self.rows[0] if self.rows else None


def main(configuration: list[str]) -> None:
    from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

    warehouse = DuckdbWarehouse(
        build_path=Path(configuration[0]),
        marts=Path(configuration[1]),
        anfra_config=Path(configuration[2]),
    )
    from metrics_book_runner.warehouses import diagnostics, lake

    diagnostics.TIMEOUT_MS = int(configuration[3])
    os.environ[lake.EXTENSION_DIRECTORY] = configuration[4]
    # DuckDB's C progress output bypasses redirect_stdout and must not enter JSON.
    with os.fdopen(os.dup(sys.stdout.fileno()), "wb") as replies, ExitStack() as stack:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        # Started: the parent's deadline for this session begins here.
        replies.write(native.READY + b"\n")
        replies.flush()
        connection = None
        while line := sys.stdin.buffer.readline(native.MAX_BYTES + 1):
            if len(line) > native.MAX_BYTES:
                return
            request = json.loads(line)
            try:
                # dlt's progress output must never enter the reply channel.
                with redirect_stdout(sys.stderr):
                    operation, *args = request
                    result: Any
                    if operation == "open":
                        connection = stack.enter_context(
                            warehouse._prune_session(write=args[0])
                        )
                        result = None
                    elif operation == "execute":
                        assert connection is not None
                        result = connection.execute(*args).fetchall()
                    elif operation == "commit":
                        stack.close()
                        result = None
                    elif operation == "catalog":
                        result = catalog_data(
                            warehouse.prune_catalog(
                                connection, resolve_dependencies=args[0]
                            )
                        )
                    elif operation == "tables":
                        result = sorted(
                            warehouse.stored_dlt_tables(
                                connection, args[0], query=args[1]
                            )
                        )
                    elif operation == "columns":
                        with duckdb_open.connect() as reader:
                            result = [
                                [
                                    [row[0], row[1]]
                                    for row in reader.execute(
                                        "describe select * from read_parquet(?)", [path]
                                    ).fetchall()
                                ]
                                for path in args[0]
                            ]
                    elif operation == "sources":
                        result = warehouse._source_tables(args[0])
                    elif operation == "dlt_columns":
                        result = raw_copies.made_by_dlt(args[0])
                    elif operation == "raw_held":
                        result = warehouse._raw_held(args[0])
                    elif operation == "raw_lake_schemas":
                        warehouse._refuse_unsafe_build_paths()
                        result = sorted(warehouse.raw_lake.schemas())
                    elif operation == "raw_lake_unlisted":
                        warehouse._refuse_unsafe_build_paths()
                        with warehouse.raw_lake.connect() as reader:
                            listed = warehouse.stored_dlt_tables(reader, args[0])
                            # A view or a macro holds the entry, as in the build
                            # file: the drop's cascade would take it silently.
                            database = reader.execute(
                                "select system.main.current_database()"
                            ).fetchone()
                            assert database is not None
                            result = [
                                name
                                for (name, kind) in reader.execute(
                                    "select table_name, 'table' "
                                    "from system.main.duckdb_tables() "
                                    "where database_name = $2 "
                                    "and schema_name = $1 union all "
                                    "select view_name, 'view' "
                                    "from system.main.duckdb_views() "
                                    "where database_name = $2 "
                                    "and schema_name = $1 and not internal "
                                    "union all select function_name, 'macro' "
                                    "from system.main.duckdb_functions() "
                                    "where database_name = $2 "
                                    "and schema_name = $1 and not internal "
                                    "order by 1",
                                    [args[0], *database],
                                ).fetchall()
                                if kind != "table" or name not in listed
                            ]
                    elif operation == "raw_lake_settle":
                        warehouse._refuse_unsafe_build_paths()
                        warehouse.raw_lake.settle()
                        result = None
                    elif operation == "raw_lake_drop":
                        warehouse._refuse_unsafe_build_paths()
                        warehouse.raw_lake.drop(args[0])
                        result = None
                    elif operation == "orphans":
                        answer = warehouse._orphaned_keys(*args)
                        result = [answer.count, answer.keys]
                    elif operation in {"model_preview", "model_profile"}:
                        if len(args) != (3 if operation == "model_profile" else 2):
                            raise native.malformed(args)
                        result = warehouse._read_model_preview(*args)
                    elif operation in {"sample_preview", "sample_profile"}:
                        if len(args) != (4 if operation == "sample_profile" else 2):
                            raise native.malformed(args)
                        result = warehouse._read_sample(*args)
                    elif operation == "functions":
                        result = warehouse._defined_functions()
                    elif operation in {"explain", "explain_model"}:
                        plan = (
                            warehouse._explain(args[0], Path(args[1]), Path(args[2]))
                            if operation == "explain"
                            else warehouse._explain_model(args[0])
                        )
                        result = [plan.sql, plan.format, plan.plan]
                    else:
                        return
                reply = {"result": result}
            except PruneBlockerError as error:
                reply = {"error": ["blocker", str(error) + ":" + error.object]}
            except duckdb.DependencyException:
                reply = {"error": ["dependency", ""]}
            except duckdb.ParserException:
                reply = {"error": ["parser", ""]}
            except duckdb.CatalogException:
                reply = {"error": ["catalog", ""]}
            except duckdb.Error:
                if operation != "columns":
                    raise
                reply = {"error": ["parquet", ""]}
            except WarehouseError as error:
                reply = {
                    "error": ["build_file_unsafe", ""]
                    if str(error).startswith("build_file_unsafe")
                    else ["warehouse", str(error)]
                }
            encoded = json.dumps(reply, allow_nan=False).encode() + b"\n"
            if len(encoded) > native.MAX_BYTES:
                # A bounded prefix still lets the parent measure an oversized reply.
                replies.write(b" " * (native.MAX_BYTES + 1))
                replies.flush()
                return
            replies.write(encoded)
            replies.flush()


if __name__ == "__main__":
    main(sys.argv[1:])
