"""dbt-duckdb loads the pinned DuckLake extension with nothing fetched."""

import os
from pathlib import Path

import yaml
from lake_support import lake_rows, prepare
from testkit.dbt import run_dbt

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


def test_a_real_dbt_build_writes_a_table_to_the_lake_with_autoinstall_off(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    prepare(warehouse)
    project = tmp_path / "dbt_project"
    (project / "models").mkdir(parents=True)
    (project / "dbt_project.yml").write_text(
        yaml.safe_dump(
            {
                "name": "lake_load",
                "version": "1.0.0",
                "config-version": 2,
                "profile": "metrics_book",
            }
        )
    )
    (project / "profiles.yml").write_text(
        yaml.safe_dump(
            {
                "metrics_book": {
                    "target": "run",
                    "outputs": {"run": warehouse.dbt_target()},
                }
            }
        )
    )
    (project / "models" / "one.sql").write_text(
        "{{ config(materialized='table', database='lake', schema='marts') }}"
        " select 1 as id"
    )
    target = warehouse.dbt_target()
    # dbt-duckdb applies `settings` after it loads the profile's extensions, so
    # what decides where the extension comes from is in `config_options`.
    options = target["config_options"]
    assert isinstance(options, dict)
    assert options["autoinstall_known_extensions"] is False
    assert options["autoload_known_extensions"] is False
    # Nothing is found beside the pinned folder: HOME holds no extension, and the
    # network is not asked (a fetch would need an extension directory to write).
    home = tmp_path / "empty_home"
    home.mkdir()
    environment = {
        **os.environ,
        "HOME": str(home),
        "MB_DUCKDB_EXTENSION_DIR": str(options["extension_directory"]),
    }
    completed = run_dbt(
        "build",
        "--project-dir",
        str(project),
        "--profiles-dir",
        str(project),
        environment=environment,
        check=False,
        timeout=300,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert lake_rows(warehouse, "select id from lake.main_marts.one") == [(1,)]
    assert list(home.rglob("*.duckdb_extension")) == []
