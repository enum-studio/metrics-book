"""Benchmark readers treat replaceable project entries as untrusted files."""

from pathlib import Path

import pytest

from metrics_book_runner.artifacts import ArtifactError
from metrics_book_runner.catalog.semantic import read_semantic


def test_benchmark_aml_refuses_a_replaced_directory_entry(tmp_path: Path) -> None:
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    outside = tmp_path / "outside"
    outside.write_text("")
    (semantic / "linked.model.aml").symlink_to(outside)
    with pytest.raises(ArtifactError):
        read_semantic(tmp_path)


def test_native_source_records_have_a_strict_shape(tmp_path: Path) -> None:
    from metrics_book_runner.catalog.graph import Graph
    from metrics_book_runner.catalog.sources import _add_tables
    from metrics_book_runner.warehouses.native import WarehouseRefusalError

    with pytest.raises(WarehouseRefusalError, match="warehouse_child_malformed"):
        _add_tables(Graph(), "shop", [["orders", None, "orders", [["id", 7]]]])


def test_load_reports_reject_boolean_counts(tmp_path: Path) -> None:
    import json

    from metrics_book_runner.jobs.load import read_reports

    path = tmp_path / "report.json"
    path.write_text(
        json.dumps(
            {
                "resources": [
                    {
                        "name": "orders",
                        "started_at": "2026-11-07T00:00:00+00:00",
                        "extract_ms": 1,
                        "normalize_ms": 1,
                        "load_ms": 1,
                        "rows": True,
                        "tables": {},
                    }
                ]
            }
        )
    )
    with pytest.raises(ArtifactError):
        read_reports(path)


def test_dbt_reports_reject_non_objects(tmp_path: Path) -> None:
    from metrics_book_runner.catalog.dbt import read_artifacts

    (tmp_path / "manifest.json").write_text("[]")
    (tmp_path / "catalog.json").write_text("{}")
    with pytest.raises(ArtifactError):
        read_artifacts(tmp_path)


def test_profile_metrics_reject_text_measurements() -> None:
    from metrics_book_runner.jobs.transform import profile_metrics

    with pytest.raises(ArtifactError):
        profile_metrics({"cpu_time": "a measurement must be numeric"})


def test_failed_query_profile_retains_its_exact_sentinel() -> None:
    from metrics_book_runner.jobs.transform import profile_metrics

    assert profile_metrics({"result": "error"}) == {"result": "error"}
    for profile in (
        {"result": "success"},
        {"result": "error", "cpu_time": "not a measurement"},
    ):
        with pytest.raises(ArtifactError):
            profile_metrics(profile)


def test_marts_manifest_requires_the_materialization_shape(tmp_path: Path) -> None:
    import json

    from metrics_book_runner.warehouses.duckdb import read_marts

    path = tmp_path / "manifest.json"
    path.write_text(
        json.dumps(
            {
                "nodes": {
                    "model.probe.orders": {
                        "resource_type": "model",
                        "fqn": ["probe", "marts", "orders"],
                        "config": {},
                    }
                }
            }
        )
    )
    with pytest.raises(ArtifactError):
        read_marts(path)


@pytest.mark.parametrize("bad_field", ["depends_on", "source"])
def test_dbt_artifact_edges_require_string_identifiers(bad_field: str) -> None:
    from metrics_book_runner.catalog.dbt import read_dbt
    from metrics_book_runner.catalog.graph import Graph

    node = {
        "resource_type": "model",
        "package_name": "probe",
        "name": "orders",
        "unique_id": "model.probe.orders",
        "relation_name": None,
        "compiled_code": "select 1",
        "original_file_path": "models/staging/orders.sql",
        "fqn": ["probe", "staging", "orders"],
        "config": {"materialized": "table"},
        "meta": {},
        "description": "",
        "columns": {},
        "depends_on": {"nodes": []},
    }
    sources = {}
    if bad_field == "depends_on":
        node["depends_on"] = {"nodes": [False]}
    else:
        sources["source.probe.orders"] = {
            "schema": None,
            "identifier": 1,
            "relation_name": "orders",
        }
    with pytest.raises(ArtifactError):
        read_dbt(
            {
                "metadata": {"project_name": "probe"},
                "nodes": {"model.probe.orders": node},
                "sources": sources,
            },
            {"nodes": {}},
            Graph(),
            "duckdb",
        )
