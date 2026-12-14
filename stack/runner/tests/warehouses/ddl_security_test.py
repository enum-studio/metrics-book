"""ddl.py writes names and paths into DuckDB SQL text, so it must refuse any
name that is not a plain identifier, and keep any path inside its literal."""

import json
from pathlib import Path

import duckdb
import psycopg
import pytest
from warehouses_support import orders_manifest

from metrics_book_runner.warehouses import ServingRefusalError, WarehouseError, ddl
from metrics_book_runner.warehouses.postgres import PostgresWarehouse

HOSTILE_NAMES = [
    'fct_orders"',
    "fct_orders'",
    "marts.fct_orders",
    "fct orders",
    "fct_orders; drop table secrets",
    "FCT_ORDERS",
    "1fct_orders",
    "",
]
# Each would end a literal it were pasted into unescaped and run a statement.
HOSTILE_PATHS = [
    "o'clock.parquet",
    "x.parquet') to 'y.parquet'; create table pwned as select 1; --",
    "x'; attach 'pwned.duckdb' as pwned; --.parquet",
]


def tables(connection: duckdb.DuckDBPyConnection) -> list[str]:
    rows = connection.execute("select table_name from duckdb_tables()").fetchall()
    return [row[0] for row in rows]


@pytest.mark.parametrize("name", HOSTILE_NAMES)
def test_a_name_that_is_not_a_plain_identifier_is_refused(
    name: str, tmp_path: Path
) -> None:
    with duckdb.connect() as connection:
        connection.sql("select 1 as a").write_parquet(str(tmp_path / "a.parquet"))
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_view_over_parquet(
                connection, "main", name, tmp_path / "a.parquet"
            )
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_schema(connection, name)
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_empty_view(connection, "main", "empty", [(name, "varchar")])
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_empty_view(connection, name, "empty", [("a", "varchar")])
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_empty_view(connection, "main", name, [("a", "varchar")])
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_empty_table(connection, "main", "empty", [(name, "varchar")])
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_empty_table(connection, name, "empty", [("a", "varchar")])
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_empty_table(connection, "main", name, [("a", "varchar")])
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_view_as(connection, "main", name, "select 1 as a")
        with pytest.raises(WarehouseError, match="is not a name DuckDB SQL may use"):
            ddl.create_view_as(connection, name, "v", "select 1 as a")
        views = connection.execute(
            "select view_name from duckdb_views() where not internal"
        ).fetchall()
    assert views == []
    assert not (tmp_path / "b.parquet").exists()


@pytest.mark.parametrize(
    "kind",
    [
        "varchar); create table pwned (a int",
        "varchar --",
        "varchar'",
        # Arabic-Indic digits: \d matches them unless the pattern is ASCII.
        "decimal(\u0661\u0668)",
    ],
)
def test_a_column_type_that_is_not_a_plain_type_is_refused(
    kind: str, tmp_path: Path
) -> None:
    with duckdb.connect() as connection:
        with pytest.raises(WarehouseError, match="is not a column type"):
            ddl.create_empty_view(connection, "main", "empty", [("a", kind)])
        with pytest.raises(WarehouseError, match="is not a column type"):
            ddl.create_empty_table(connection, "main", "empty", [("a", kind)])
        with pytest.raises(WarehouseError, match="is not a column type"):
            ddl.cast_parameter(kind)
        assert tables(connection) == []


@pytest.mark.parametrize("file_name", HOSTILE_PATHS)
def test_a_path_with_a_quote_stays_inside_its_literal(
    file_name: str, tmp_path: Path
) -> None:
    directory = tmp_path / "it's here"
    directory.mkdir()
    parquet = directory / file_name
    duckdb.connect(str(tmp_path / "it's.duckdb")).close()
    with duckdb.connect() as connection:
        connection.sql("select 42 as answer").write_parquet(str(parquet))
        ddl.create_view_over_parquet(connection, "main", "answers", parquet)
        assert connection.execute("from answers").fetchall() == [(42,)]
        ddl.attach_read_only(connection, tmp_path / "it's.duckdb", "other")
        assert tables(connection) == []
        databases = connection.execute(
            "select database_name from duckdb_databases() where not internal"
        ).fetchall()
    assert sorted(row[0] for row in databases) == ["memory", "other"]
    assert parquet.exists()
    assert sorted(path.name for path in directory.iterdir()) == [file_name]


def test_a_path_with_a_nul_character_is_refused() -> None:
    with pytest.raises(WarehouseError, match="NUL"):
        ddl.string_literal("a\x00b")


def test_allow_only_directory_shuts_out_every_other_file(tmp_path: Path) -> None:
    allowed = tmp_path / "it's allowed"
    allowed.mkdir()
    outside = tmp_path / "outside.csv"
    outside.write_text("a\n1\n")
    (allowed / "inside.csv").write_text("a\n2\n")
    with duckdb.connect() as connection:
        ddl.allow_only_directory(connection, allowed)
        inside = connection.execute(
            "from read_csv($path)", {"path": str(allowed / "inside.csv")}
        ).fetchall()
        assert inside == [(2,)]
        with pytest.raises(duckdb.PermissionException):
            connection.execute("from read_csv($path)", {"path": str(outside)})
        with pytest.raises(duckdb.InvalidInputException, match="locked"):
            connection.execute("set enable_external_access = true")


@pytest.mark.parametrize(
    "kind",
    [
        "var\u212aar",
        "\u212aarchar",
        "varchar\u212a",
        "\u017ftring",
        "\u017fTRING",
    ],
)
def test_postgres_refuses_a_type_that_only_lowercases_to_ascii(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
) -> None:
    """A Kelvin sign lowercases to k, so a guard on the lowercased text would
    pass a value whose original case is the one written into the view."""
    assert postgres_warehouse.url is not None
    guarded: list[str] = []
    guard = ddl.column_type

    def spy(text: str) -> str:
        guarded.append(text)
        return guard(text)

    monkeypatch.setattr(ddl, "column_type", spy)
    manifest = orders_manifest(tmp_path / "manifest.json")
    data = json.loads(manifest.read_text())
    data["nodes"]["model.acme.fct_orders"]["columns"]["order_id"]["data_type"] = kind
    manifest.write_text(json.dumps(data))
    with pytest.raises(ServingRefusalError) as refused:
        postgres_warehouse.create_unpublished_views(manifest)
    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "serving_contract_invalid"
    # The guard saw the text that would be written, not a lowercased copy.
    assert guarded == [kind]
    with psycopg.connect(postgres_warehouse.url) as connection:
        assert connection.execute(
            "select to_regclass('marts.fct_orders')"
        ).fetchone() == (None,)
