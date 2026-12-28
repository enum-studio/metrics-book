"""Compare the marts of two kept builds with exact schemas and decimal values.

Each folder is one `dev_build.sh --keep` kept: build.duckdb and, beside it, the
lake its marts are tables of (lake/). Both lakes are read only, at their latest
snapshot.
"""

import argparse
import json
from pathlib import Path

import duckdb

from metrics_book import duckdb_open, lake


def marts(db: duckdb.DuckDBPyConnection, root: Path, alias: str) -> set[str]:
    """The marts of the lake a kept build holds, attached read only as alias."""
    folder = root / lake.FOLDER
    if not lake.catalog_of(folder).is_file():
        return set()
    lake.attach(db, folder, read_only=True, alias=alias)
    return {
        name
        for (name,) in db.execute(
            "select table_name from duckdb_tables() "
            "where database_name = ? and schema_name = ?",
            [alias, lake.SCHEMA],
        ).fetchall()
    }


def table(
    db: duckdb.DuckDBPyConnection, alias: str, name: str
) -> duckdb.DuckDBPyRelation:
    quoted = ".".join(
        '"' + part.replace('"', '""') + '"' for part in (alias, lake.SCHEMA, name)
    )
    return db.sql(f"select * from {quoted}")


def differences(
    db: duckdb.DuckDBPyConnection,
    a: duckdb.DuckDBPyRelation,
    b: duckdb.DuckDBPyRelation,
) -> tuple[int, int]:
    a.create_view("mart_a")
    b.create_view("mart_b")
    return (
        len(db.sql("select * from mart_a except all select * from mart_b")),
        len(db.sql("select * from mart_b except all select * from mart_a")),
    )


def projection(
    relation: duckdb.DuckDBPyRelation, excluded: set[str], raw: str | None = None
) -> duckdb.DuckDBPyRelation:
    columns = []
    for name, data_type in zip(relation.columns, relation.types, strict=True):
        if name in excluded and name != raw:
            continue
        expression = duckdb.ColumnExpression(name)
        if str(data_type) == "DOUBLE" and name != raw:
            expression = duckdb.FunctionExpression(
                "round", expression, duckdb.ConstantExpression(12)
            ).alias(name)
        columns.append(expression)
    # Preserve multiplicities even when every column is excused.
    return relation.select(*(columns or [duckdb.ConstantExpression(1).alias("row")]))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dir_a", type=Path)
    parser.add_argument("dir_b", type=Path)
    parser.add_argument("--json", action="store_true")
    parser.add_argument(
        "--unstable",
        action="append",
        default=[],
        metavar="MART.COLUMN",
        help="Excuse a named column and report its differences. Repeatable.",
    )
    args = parser.parse_args()
    requested = set(args.unstable)
    seen: set[str] = set()
    results: list[dict[str, object]] = []
    failed = False
    with duckdb_open.connect(config=lake.config()) as db:
        first, second = marts(db, args.dir_a, "a"), marts(db, args.dir_b, "b")
        for name in sorted(first | second):
            a = table(db, "a", name) if name in first else None
            b = table(db, "b", name) if name in second else None
            rows_a, rows_b = (
                len(a) if a is not None else None,
                len(b) if b is not None else None,
            )
            excused: list[dict[str, object]] = []
            result: dict[str, object] = dict(
                mart=name,
                rows_a=rows_a,
                rows_b=rows_b,
                only_a=rows_a or 0,
                only_b=rows_b or 0,
                excused=excused,
            )
            results.append(result)
            if a is None or b is None:
                failed = True
                continue
            excluded = {
                column
                for column in a.columns
                if column in b.columns and f"{name}.{column}" in requested
            }
            seen.update(f"{name}.{column}" for column in excluded)
            schemas = [
                list(zip(r.columns, map(str, r.types), strict=True)) for r in (a, b)
            ]
            if schemas[0] != schemas[1]:
                result.update(schema_a=schemas[0], schema_b=schemas[1])
                failed = True
                continue
            only_a, only_b = differences(
                db, projection(a, excluded), projection(b, excluded)
            )
            result.update(only_a=only_a, only_b=only_b)
            failed |= bool(only_a or only_b)
            for column, data_type in schemas[0]:
                unstable = column in excluded
                if not unstable and data_type != "DOUBLE":
                    continue
                raw_a, raw_b = differences(
                    db,
                    projection(a, excluded, column),
                    projection(b, excluded, column),
                )
                count_a, count_b = raw_a - only_a, raw_b - only_b
                if unstable or count_a or count_b:
                    excused.append(
                        dict(
                            column=column,
                            reason="unstable" if unstable else "double_rounding",
                            differing_rows=max(count_a, count_b),
                            only_a=count_a,
                            only_b=count_b,
                            rounding=None if unstable else 12,
                        )
                    )
    errors: list[dict[str, object]] = [
        dict(
            code="comparison.column_missing",
            field=column,
            value=column,
            rule="The unstable column must exist in this mart on both sides.",
            suggestion="Remove this --unstable argument or name an existing column.",
        )
        for column in sorted(requested - seen)
    ]
    if not results:
        errors.append(
            dict(
                code="comparison.no_marts",
                field="marts",
                value=0,
                rule="No marts were compared.",
                suggestion="Pass two folders dev_build.sh --keep kept, each "
                "with its lake/ of marts.",
            )
        )
    settings = dict(double_decimal_places=12, decimal_comparison="exact")
    payload = dict(**settings, marts=results, errors=errors)
    if args.json:
        print(json.dumps(payload))
    else:
        if results:
            print(f"rounding=12: {json.dumps(settings)}")
        for record in [*results, *errors]:
            print(f"{record.get('mart', record.get('code'))}: {json.dumps(record)}")
    return int(failed or bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
