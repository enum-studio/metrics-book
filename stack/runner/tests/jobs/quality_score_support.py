"""Test data for the quality job: one quality.json, the catalog it joins and the
dbt build whose results it measures. Infrastructure comes from the fixtures."""

import json
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import psycopg
from psycopg.types.json import Jsonb
from runner_support import GIT_SHA

from metrics_book_runner.artifacts import save_manifest
from metrics_book_runner.context import JobContext

AML = "semantic/datasets/shop.dataset.aml"
FAILING_MESSAGE = (
    "Got 1 result, configured to fail if != 0: select order_id from orders "
    "where email = 'ann.secret@example.com' and total = 4711.13"
)


def check(
    dimension: str,
    name: str,
    points: int,
    earned: float | None,
    *,
    who: str = "git",
    detail: str = "written",
) -> dict[str, Any]:
    measured = earned is None
    return {
        "dimension": dimension,
        "check": name,
        "points": points,
        "earned": earned,
        "who": who if not measured or who == "app" else "measured",
        "file": None if measured else AML,
        "detail": "measured by the runner" if measured else detail,
        "required": False,
        "origin": "core",
    }


def resource(
    kind: str, key: str, weight: int, checks: Sequence[Mapping[str, Any]], **values: Any
) -> dict[str, Any]:
    return {
        "kind": kind,
        "key": key,
        "name": key.partition(":")[2],
        "label": values.get("label", key.partition(":")[2]),
        "area": values.get("area"),
        "weight": weight,
        "template_file": "core",
        "checks": list(checks),
    }


def document(*extra: Mapping[str, Any]) -> dict[str, Any]:
    """A metric, a dataset, a model and a source, as `mb build` writes them."""
    return {
        "format": 1,
        "core_version": "0.1.0",
        "build_sha": GIT_SHA,
        "shares": {"metric": 0.4, "model": 0.25, "dataset": 0.2, "source": 0.15},
        "bands": {"good": 80, "fair": 50},
        "templates": {},
        "resources": [
            resource(
                "metric",
                "metric:shop.total_sales",
                3,
                [
                    check("documentation", "definition", 55, 1.0),
                    check("ownership", "business_owner", 10, None, who="app"),
                    check("ownership", "owning_team", 5, 1.0),
                    check("tests", "tests_pass", 15, None),
                    check("freshness", "inputs_fresh", 15, None),
                ],
                label="Total sales",
                area="sales",
            ),
            resource(
                "dataset",
                "dataset:shop",
                2,
                [
                    check("documentation", "description", 50, 1.0),
                    check("ownership", "owning_team", 10, 0.0, detail="no team"),
                    check("tests", "tests_pass", 20, None),
                    check("freshness", "inputs_fresh", 20, None),
                ],
            ),
            resource(
                "model",
                "dbt_model:fct_orders",
                2,
                [
                    check("documentation", "columns_described", 45, 0.5),
                    check("ownership", "owning_team", 10, 0.0, detail="no team"),
                    check("tests", "key_tested", 15, 1.0),
                    check("tests", "foreign_keys_tested", 5, 1.0),
                    check("tests", "tests_pass", 15, None),
                    check("freshness", "built_in_last_run", 10, None),
                ],
            ),
            resource(
                "source",
                "raw_table:raw.orders",
                2,
                [
                    check("documentation", "description", 35, 1.0),
                    check("ownership", "owning_team", 10, 1.0),
                    check("tests", "key_tested", 10, 1.0),
                    check("tests", "tests_pass", 10, None),
                    check("freshness", "freshness_declared", 10, 1.0),
                    check("freshness", "loaded_within_target", 25, None),
                ],
            ),
            *extra,
        ],
    }


def write_document(root: Path, value: Mapping[str, Any]) -> None:
    (root / "catalog").mkdir(exist_ok=True)
    (root / "catalog" / "quality.json").write_text(json.dumps(value))


NODES = (
    ("metric:shop.total_sales", "metric", "semantic"),
    ("dataset:shop", "dataset", "semantic"),
    ("dbt_model:fct_orders", "dbt_model", "mart"),
    ("raw_table:raw.orders", "raw_table", "raw"),
)
EDGES = (
    ("metric:shop.total_sales", "dbt_model:fct_orders", "uses"),
    ("dataset:shop", "dbt_model:fct_orders", "reads"),
    ("dbt_model:fct_orders", "raw_table:raw.orders", "depends_on"),
)


@contextmanager
def catalog(connection: psycopg.Connection[Any], hours_ago: float) -> Iterator[None]:
    """The catalog the job joins to, with the source loaded hours_ago."""
    loaded = datetime.now(UTC) - timedelta(hours=hours_ago)
    ids = [n[0] for n in NODES]
    # Other runner tests leave catalog rows with these ids in the shared
    # database (test_dbt.py writes dbt_model:fct_orders); start from none.
    connection.execute(
        "delete from catalog_edge where child_id = any(%s) or parent_id = any(%s)",
        (ids, ids),
    )
    connection.execute("delete from catalog_node where id = any(%s)", (ids,))
    for node, kind, layer in NODES:
        attrs = {"ingested_at": loaded.isoformat()} if kind == "raw_table" else {}
        connection.execute(
            "insert into catalog_node (id, kind, layer, name, attrs) "
            "values (%s, %s, %s, %s, %s)",
            (node, kind, layer, node.partition(":")[2], Jsonb(attrs)),
        )
    for child, parent, edge in EDGES:
        connection.execute(
            "insert into catalog_edge (child_id, parent_id, level, edge_type) "
            "values (%s, %s, 'table', %s)",
            (child, parent, edge),
        )
    try:
        yield
    finally:
        connection.execute(
            "delete from catalog_node where id = any(%s)", ([n[0] for n in NODES],)
        )


def _model(name: str) -> dict[str, Any]:
    return {
        "unique_id": f"model.p.{name}",
        "resource_type": "model",
        "name": name,
        "package_name": "p",
        "original_file_path": f"models/{name}.sql",
    }


def _test(name: str, **values: Any) -> dict[str, Any]:
    return {
        "unique_id": f"test.p.{name}",
        "resource_type": "test",
        "name": name,
        "package_name": "p",
        "original_file_path": "models/schema.yml",
        "compiled_code": "select order_id from orders where total = 4711.13",
        **values,
    }


def save_build(context: JobContext, directory: Path) -> None:
    """A failed dbt build of fct_orders whose not_null test failed with a message
    that holds SQL and data values, saved as transform saves its evidence."""
    directory.mkdir()
    manifest = {
        "metadata": {"project_name": "p", "invocation_id": "q1"},
        "nodes": {
            "model.p.fct_orders": _model("fct_orders"),
            "test.p.unique_order_id": _test(
                "unique_order_id", attached_node="model.p.fct_orders"
            ),
            "test.p.not_null_order_id": _test(
                "not_null_order_id", attached_node="model.p.fct_orders"
            ),
            "test.p.source_unique_id": _test(
                "source_unique_id",
                attached_node=None,
                depends_on={"nodes": ["source.p.raw.orders"]},
            ),
        },
        "sources": {
            "source.p.raw.orders": {
                "unique_id": "source.p.raw.orders",
                "name": "orders",
                "schema": "RAW",
                "identifier": "orders",
                "freshness": {"warn_after": {"count": 26, "period": "hour"}},
            }
        },
    }
    results = {
        "metadata": {"invocation_id": "q1"},
        "args": {},
        "results": [
            {"unique_id": "model.p.fct_orders", "status": "success", "message": None},
            {"unique_id": "test.p.unique_order_id", "status": "pass", "message": None},
            {
                "unique_id": "test.p.not_null_order_id",
                "status": "fail",
                "failures": 1,
                "message": FAILING_MESSAGE,
                "compiled_code": "select * from orders where total = 4711.13",
            },
            {"unique_id": "test.p.source_unique_id", "status": "pass", "message": None},
        ],
    }
    (directory / "manifest.json").write_text(json.dumps(manifest))
    (directory / "run_results.json").write_text(json.dumps(results))
    context.record_step(
        "dbt build",
        "dbt_build",
        started_at=datetime.now(UTC),
        wall_ms=1,
        status="failed",
    )
    save_manifest(context, directory / "manifest.json")
