"""Pinned anfra reads the same types from empty views as the dbt contracts."""

import shutil
import time
from collections.abc import Callable
from pathlib import Path
from uuid import uuid4

import httpx
import yaml
from runner_support import REPOSITORY
from testkit import anfra
from testkit.postgres import container_name
from warehouses_support import (
    PUBLISH_MANIFEST,
    mart_node,
    write_duckdb_run,
    write_manifest,
)

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


def test_anfra_reads_empty_typed_views(
    docker: Callable[..., str], tmp_path: Path
) -> None:
    project = tmp_path / "project"
    shutil.copytree(REPOSITORY / "stack/probe/project", project)
    config = project / ".anfra"
    config.mkdir(exist_ok=True)
    # copytree keeps the checkout's mode, which follows the cloning umask: 0775
    # under umask 002. Start from the worker's old 0755, which serving repairs.
    config.chmod(0o755)
    marts = project / "marts"
    marts.mkdir()
    warehouse = DuckdbWarehouse(
        build_path=project / "build.duckdb", marts=marts, anfra_config=config
    )
    columns = [
        ("id", "bigint"),
        ("flag", "boolean"),
        ("day", "date"),
        ("amount", "decimal(18, 4)"),
        ("ratio", "double precision"),
        ("moment", "timestamp"),
        ("name", "varchar"),
    ]
    manifest = write_manifest(
        project / "manifest.json",
        {
            "model.acme.contract_types": mart_node("contract_types", columns),
        },
    )
    warehouse.prepare_serving(manifest, config)
    assert not (config / ".unpublished").exists()
    image = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())[
        "x-base-images"
    ]["anfra"]
    name = container_name() + "_typed_views"
    with (
        anfra.server(image, project, [project], name) as url,
        httpx.Client(timeout=120) as client,
    ):
        base = url
        deadline = time.monotonic() + 180
        while True:
            try:
                response = client.post(
                    base + "/api/core.query",
                    json={
                        "lang": "sql",
                        "data_source": "serve",
                        "query": (
                            "select column_name, data_type "
                            "from information_schema.columns "
                            "where table_schema = 'marts' "
                            "and table_name = 'contract_types' "
                            "order by ordinal_position"
                        ),
                    },
                )
                response.raise_for_status()
                break
            except httpx.HTTPError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.2)
        assert response.json()["result"]["records"] == [
            ["id", "BIGINT"],
            ["flag", "BOOLEAN"],
            ["day", "DATE"],
            ["amount", "DECIMAL(18,4)"],
            ["ratio", "DOUBLE"],
            ["moment", "TIMESTAMP"],
            ["name", "VARCHAR"],
        ]
        response = client.post(
            base + "/api/core.query",
            json={
                "lang": "sql",
                "data_source": "serve",
                "query": "select * from marts.contract_types",
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["result"]["records"] == []
        columns.append(("new_column", "bigint"))
        write_manifest(
            manifest,
            {"model.acme.contract_types": mart_node("contract_types", columns)},
        )
        warehouse.prepare_serving(manifest, config)
        docker("restart", name)
        base = "http://" + docker("port", name, "7878/tcp").split()[0]
        deadline = time.monotonic() + 180
        while True:
            try:
                response = client.post(
                    base + "/api/core.query",
                    json={
                        "lang": "sql",
                        "data_source": "serve",
                        "query": "select new_column from marts.contract_types",
                    },
                )
                response.raise_for_status()
                break
            except httpx.HTTPError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.2)
        assert response.json()["result"]["records"] == []
        run = str(uuid4())
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
        deadline = time.monotonic() + 180
        while True:
            try:
                response = client.post(
                    base + "/api/core.query",
                    json={
                        "lang": "sql",
                        "data_source": "serve",
                        "query": "select net_sales from marts.fct_orders",
                    },
                )
                response.raise_for_status()
                break
            except httpx.HTTPError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.2)
        assert response.status_code == 200, response.text
        assert response.json()["result"]["records"] == [["7.0000"]]
        assert not (config / ".unpublished").exists()
