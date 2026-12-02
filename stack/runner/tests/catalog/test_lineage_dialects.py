import json
from pathlib import Path

import pytest
from testkit.dbt import run_dbt

from metrics_book.dbt_profile import stand_in_target, write_profile
from metrics_book_runner.catalog.dbt import DbtRead, read_dbt
from metrics_book_runner.catalog.graph import Graph, Node


def compiled_lineage(root: Path, dialect: str) -> DbtRead:
    root.mkdir()
    target = dict(stand_in_target(dialect))
    # The parse-only profile uses hyphens that an unquoted relation cannot use.
    for field, value in (("database", "warehouse"), ("schema", "marts")):
        if field in target:
            target[field] = value
    write_profile(root, target, "lineage")
    (root / "dbt_project.yml").write_text(
        "name: lineage_fixture\nversion: '1.0'\nconfig-version: 2\n"
        "profile: metrics_book\n"
    )
    models = root / "models"
    models.mkdir()
    (models / "sources.yml").write_text(
        "version: 2\nsources:\n  - name: shop\n    schema: raw_shop\n"
        "    tables:\n      - name: orders\n"
    )
    (models / "stg_orders.sql").write_text(
        'with orders as (select * from {{ source("shop", "orders") }})\n'
        "select order_id, order_id as order_key, total * 2 as double_total\n"
        "from orders\n"
    )
    (models / "fct_orders.sql").write_text(
        'with orders as (select * from {{ ref("stg_orders") }})\nselect * from orders\n'
    )
    result = run_dbt(
        "compile",
        "--no-introspect",
        "--no-populate-cache",
        "--no-partial-parse",
        "--select",
        "stg_orders+",
        "--project-dir",
        str(root),
        "--profiles-dir",
        str(root),
        environment={
            "HOME": str(root),
            "HTTPS_PROXY": "http://127.0.0.1:9",
            "HTTP_PROXY": "http://127.0.0.1:9",
            "ALL_PROXY": "http://127.0.0.1:9",
            "NO_PROXY": "",
            "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
        },
        check=False,
        timeout=120,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    manifest = json.loads((root / "target/manifest.json").read_text())
    assert manifest["metadata"]["adapter_type"] == dialect
    source = next(iter(manifest["sources"].values()))
    if dialect == "bigquery":
        assert source["relation_name"] == "`stand-in`.`raw_shop`.`orders`"
    spelling = str.upper if dialect == "snowflake" else str.lower
    # Hand-written from https://docs.getdbt.com/reference/artifacts/catalog-json.
    # This proves the documented shape, not a real adapter's catalog query.
    catalog_nodes: dict[str, object] = {}
    catalog = {"nodes": catalog_nodes, "sources": {}, "errors": None}
    for unique_id, model in manifest["nodes"].items():
        catalog_nodes[unique_id] = {
            "unique_id": unique_id,
            "metadata": {
                "database": model["database"],
                "schema": spelling(model["schema"]),
                "name": spelling(model["alias"]),
                "type": "VIEW",
                "comment": None,
                "owner": None,
            },
            "columns": {
                spelling(name): {
                    "name": spelling(name),
                    "type": "INTEGER",
                    "index": index,
                    "comment": None,
                }
                for index, name in enumerate(
                    ("order_id", "order_key", "double_total"), start=1
                )
            },
            "stats": {},
        }
    catalog_path = root / "target/catalog.json"
    catalog_path.write_text(json.dumps(catalog))
    raw = Graph([Node("raw_table:raw_shop.orders", "raw_table", "raw", "orders")])
    for name in ("order_id", "total"):
        raw.add_node(
            Node(
                f"raw_column:raw_shop.orders.{name}",
                "raw_column",
                "raw",
                name,
                attrs={"dlt_type": "bigint"},
            )
        )
    return read_dbt(manifest, json.loads(catalog_path.read_text()), raw, dialect)


def column_edges(read: DbtRead) -> set[tuple[str, str, str]]:
    # Physical column spelling differs; compare the logical lineage graph.
    return {
        (edge.child_id.lower(), edge.parent_id.lower(), edge.edge_type)
        for edge in read.graph.edges
        if edge.level == "column" and edge.edge_type != "contains"
    }


@pytest.fixture(scope="module")
def baseline(tmp_path_factory: pytest.TempPathFactory) -> DbtRead:
    return compiled_lineage(tmp_path_factory.mktemp("lineage") / "baseline", "duckdb")


@pytest.mark.parametrize("dialect", ["snowflake", "bigquery", "postgres"])
def test_compiled_manifest_and_catalog_trace_the_same_columns(
    tmp_path: Path, dialect: str, baseline: DbtRead
) -> None:
    read = compiled_lineage(tmp_path / "dialect", dialect)

    assert baseline.unresolved == []
    assert read.unresolved == []
    spelling = str.upper if dialect == "snowflake" else str.lower
    assert {
        node.name for node in read.graph.nodes.values() if node.kind == "dbt_column"
    } == {spelling(name) for name in ("order_id", "order_key", "double_total")}
    assert column_edges(baseline) == {
        (
            "dbt_column:stg_orders.order_id",
            "raw_column:raw_shop.orders.order_id",
            "pass_through",
        ),
        (
            "dbt_column:stg_orders.order_key",
            "raw_column:raw_shop.orders.order_id",
            "rename",
        ),
        (
            "dbt_column:stg_orders.double_total",
            "raw_column:raw_shop.orders.total",
            "transformation",
        ),
        *(
            (
                f"dbt_column:fct_orders.{name}",
                f"dbt_column:stg_orders.{name}",
                "pass_through",
            )
            for name in ("order_id", "order_key", "double_total")
        ),
    }
    assert column_edges(read) == column_edges(baseline)
