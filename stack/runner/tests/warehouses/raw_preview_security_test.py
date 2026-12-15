from uuid import UUID

import psycopg

from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation
from metrics_book_runner.warehouses.postgres import PostgresWarehouse


def test_preview_reads_only_named_raw_table(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    assert postgres_warehouse.url is not None
    with psycopg.connect(postgres_warehouse.url) as database:
        database.execute("create schema raw_preview_proof")
        database.execute("create table raw_preview_proof.orders(status text)")
        database.execute(
            "create table raw_preview_proof.order_archive() "
            "inherits (raw_preview_proof.orders)"
        )
        database.execute("insert into raw_preview_proof.orders values ('open')")
        database.execute(
            "insert into raw_preview_proof.order_archive values ('archived')"
        )
    reviewed = ModelPreviewRelation(
        name="orders",
        schema="raw_preview_proof",
        alias="orders",
        columns=("status",),
        publication_run=str(UUID(int=60)),
        mart=False,
        synthetic=True,
        raw=True,
    )
    took: dict[str, int] = {}
    assert postgres_warehouse.read_model_previews({"orders": reviewed}, took) == {
        "orders": [["open"]]
    }
    assert list(took) == ["orders"] and type(took["orders"]) is int


def test_postgres_names_the_functions_a_schema_holds(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    with psycopg.connect(postgres_warehouse._owner()[0], autocommit=True) as database:
        database.execute("create schema function_proof")
        database.execute(
            "create function function_proof.lower(text) returns text "
            "language sql immutable as 'select $1'"
        )
    defined = postgres_warehouse.defined_functions()
    assert defined is not None
    assert "lower" in defined
    assert "upper" not in defined
