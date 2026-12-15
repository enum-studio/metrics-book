"""How the score judges a model's key and its foreign keys."""

from pathlib import Path
from typing import Any

from metrics_book.quality.build import quality_document


def model(
    name: str, layer: str, columns: list[str], *reads: str
) -> tuple[str, dict[str, Any]]:
    return f"model.p.{name}", {
        "resource_type": "model",
        "name": name,
        "package_name": "p",
        "fqn": ["p", "shop", layer, name],
        "columns": {column: {"name": column} for column in columns},
        "depends_on": {"nodes": [f"model.p.{read}" for read in reads]},
    }


def proof(kind: str, name: str, *columns: str) -> tuple[str, dict[str, Any]]:
    combined = kind == "unique_combination_of_columns"
    return f"test.p.{kind}.{name}.{'.'.join(columns)}", {
        "resource_type": "test",
        "attached_node": f"model.p.{name}",
        "column_name": None if combined else columns[0],
        "test_metadata": {
            "name": kind,
            "kwargs": {"combination_of_columns": list(columns)} if combined else {},
        },
    }


def key(name: str, column: str) -> list[tuple[str, dict[str, Any]]]:
    return [proof("unique", name, column), proof("not_null", name, column)]


def checks(
    root: Path, *nodes: tuple[str, dict[str, Any]]
) -> dict[tuple[str, str], dict[str, Any]]:
    document = quality_document(
        root, {"metadata": {"project_name": "p"}, "nodes": dict(nodes), "sources": {}}
    )
    return {
        (resource["name"], check["check"]): check
        for resource in document["resources"]
        for check in resource["checks"]
    }


def test_a_key_of_several_columns_counts_when_their_combination_is_tested(
    tmp_path: Path,
) -> None:
    found = checks(
        tmp_path,
        model("fct_days", "marts", ["line_id", "day"]),
        proof("unique_combination_of_columns", "fct_days", "line_id", "day"),
        model("fct_loose", "marts", ["line_id", "day"]),
        proof("not_null", "fct_loose", "line_id"),
        proof("unique", "fct_loose", "day"),
    )
    for name in ("primary_key_named", "key_tested"):
        assert found["fct_days", name]["earned"] == 1.0
        assert found["fct_days", name]["detail"] == (
            "line_id, day are tested unique together"
        )
        assert found["fct_loose", name]["earned"] == 0.0


def test_a_foreign_key_is_asked_of_marts_and_tested_once_on_the_way(
    tmp_path: Path,
) -> None:
    customers = [
        model("dim_customers", "marts", ["customer_id"]),
        *key("dim_customers", "customer_id"),
    ]
    orders = ["order_id", "customer_id", "shipping_customer_id", "session_id"]
    found = checks(
        tmp_path,
        *customers,
        model("stg_orders", "staging", orders),
        model("int_orders", "intermediate", orders, "stg_orders"),
        proof("relationships", "int_orders", "customer_id"),
        model("fct_orders", "marts", orders, "int_orders"),
        *key("fct_orders", "order_id"),
        model("fct_returns", "marts", ["customer_id"], "stg_orders"),
    )

    def foreign(name: str) -> tuple[float, str]:
        check = found[name, "foreign_keys_tested"]
        return check["earned"], check["detail"]

    # Staging and intermediate models only pass the key on.
    assert foreign("stg_orders")[0] == 1.0
    assert foreign("int_orders")[0] == 1.0
    # The intermediate model's test covers the mart. session_id is no mart's key.
    assert foreign("fct_orders") == (
        0.5,
        "1 of 2 foreign keys are tested here or where they come from; "
        "not shipping_customer_id",
    )
    # A test on another branch says nothing about these rows.
    assert foreign("fct_returns")[0] == 0.0
    assert foreign("dim_customers") == (1.0, "no column points at a mart's key")


def test_a_column_that_changes_name_on_the_way_is_not_covered(tmp_path: Path) -> None:
    found = checks(
        tmp_path,
        model("dim_customers", "marts", ["customer_id"]),
        *key("dim_customers", "customer_id"),
        model("stg_orders", "staging", ["buyer_customer_id"]),
        proof("relationships", "stg_orders", "buyer_customer_id"),
        model("int_orders", "intermediate", ["customer_id"], "stg_orders"),
        model("fct_orders", "marts", ["customer_id"], "int_orders"),
    )
    assert found["fct_orders", "foreign_keys_tested"]["earned"] == 0.0


def test_a_project_without_layer_folders_is_asked_of_every_model(
    tmp_path: Path,
) -> None:
    found = checks(
        tmp_path,
        model("customers", "shop", ["customer_id"]),
        *key("customers", "customer_id"),
        model("orders", "shop", ["customer_id"]),
    )
    assert found["orders", "foreign_keys_tested"]["earned"] == 0.0
