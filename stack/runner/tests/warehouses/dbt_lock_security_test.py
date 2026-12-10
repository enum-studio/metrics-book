"""Every dbt session opens with DuckDB's configuration locked, so project SQL
cannot move where extensions load from or turn a loader on
(docs/security/threat_model.md, The DuckLake extension). Both profiles are
proved: the runner's and the dev one `mb check` builds with."""

import json
import os
from collections.abc import Mapping
from pathlib import Path

import duckdb
import pytest
import yaml
from lake_support import prepare
from testkit.dbt import run_dbt

from metrics_book import lake
from metrics_book.dbt_profile import duckdb_target, stand_in_target
from metrics_book.project.column_tags import shipped_profiling_macro
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

REFUSED = "the configuration has been locked"

HOSTILE = {
    "extension_directory": "set extension_directory = '/tmp'",
    "reset_extension_directory": "reset extension_directory",
    "community": "set allow_community_extensions = true",
    "autoinstall": "set autoinstall_known_extensions = true",
    "autoload": "set autoload_known_extensions = true",
    "repository": "set custom_extension_repository = 'http://example.com'",
    "unlock": "set lock_configuration = false",
    "widen": "set allowed_configs = ['extension_directory']",
}


@pytest.fixture(params=["runner", "dev"])
def target(
    request: pytest.FixtureRequest, duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> Mapping[str, object]:
    if request.param == "runner":
        prepare(duckdb_warehouse)
        return duckdb_warehouse.dbt_target()
    database = tmp_path / "dev" / "dev.duckdb"
    database.parent.mkdir()
    lake.prepare(lake.folder_of(database))
    return duckdb_target(database)


def write_project(
    root: Path, target: Mapping[str, object], models: Mapping[str, str]
) -> Path:
    project = root / "dbt_project"
    (project / "models").mkdir(parents=True)
    (project / "macros").mkdir()
    (project / "macros" / "profiling.sql").write_text(shipped_profiling_macro())
    (project / "dbt_project.yml").write_text(
        yaml.safe_dump(
            {
                "name": "locked",
                "version": "1.0.0",
                "config-version": 2,
                "profile": "metrics_book",
                "models": {"locked": {"+pre-hook": "{{ start_profiling() }}"}},
            }
        )
    )
    (project / "profiles.yml").write_text(
        yaml.safe_dump(
            {"metrics_book": {"target": "run", "outputs": {"run": dict(target)}}}
        )
    )
    for name, sql in models.items():
        (project / "models" / f"{name}.sql").write_text(sql)
    return project


def dbt(project: Path, command: str, profiles: Path) -> tuple[int, str]:
    completed = run_dbt(
        *command.split(),
        "--project-dir",
        str(project),
        "--profiles-dir",
        str(project),
        environment={**os.environ, "MB_RUN_PROFILES_DIR": str(profiles)},
        check=False,
        timeout=300,
    )
    return completed.returncode, completed.stdout + completed.stderr


@pytest.mark.parametrize("statement", HOSTILE.values(), ids=HOSTILE.keys())
def test_the_parse_stand_in_is_locked_too(statement: str) -> None:
    """What `mb check` parses and compiles a duckdb project against."""
    options = stand_in_target("duckdb")["config_options"]
    assert isinstance(options, Mapping)
    with (
        duckdb.connect(config=dict(options)) as connection,
        pytest.raises(duckdb.Error, match=REFUSED),
    ):
        connection.execute(statement)


def test_a_locked_build_and_its_catalog_still_pass(
    target: Mapping[str, object], tmp_path: Path
) -> None:
    models = {
        "one": "{{ config(materialized='table', database='lake', schema='marts') }}"
        " select 1 as id",
        "two": "{{ config(materialized='table') }} select id from {{ ref('one') }}",
        "limits": "{{ config(materialized='table') }}"
        " select current_setting('lock_configuration') as locked,"
        " current_setting('memory_limit') as memory_limit,"
        " current_setting('allow_community_extensions') as community",
    }
    project = write_project(tmp_path, target, models)
    profiles = tmp_path / "profiles"
    profiles.mkdir()

    code, output = dbt(project, "build", profiles)
    assert code == 0, output
    # The shipped profiling pre-hook sets two settings the lock leaves open.
    assert (profiles / "model.locked.two.json").is_file(), output

    code, output = dbt(project, "docs generate", profiles)
    assert code == 0, output

    # The lock took nothing else with it: the loaders stay shut and the build's
    # memory limit is the profile's.
    options = target["config_options"]
    assert isinstance(options, Mapping)
    with duckdb.connect(config={"memory_limit": str(options["memory_limit"])}) as other:
        [budget] = other.execute("select current_setting('memory_limit')").fetchone()
    with duckdb.connect(str(target["path"]), read_only=True) as built:
        rows = built.execute("select * from main.limits").fetchall()
    assert rows == [(True, budget, False)]


def test_project_sql_cannot_change_a_locked_setting(
    target: Mapping[str, object], tmp_path: Path
) -> None:
    """From a hook while a model builds, and from a macro while it compiles, which
    is also what the catalog job runs."""
    models = {
        name: f'{{{{ config(pre_hook="{statement}") }}}} select 1 as id'
        for name, statement in HOSTILE.items()
    }
    models["compiling"] = (
        "{% if execute %}{% do run_query(\"set extension_directory = '/tmp'\") %}"
        "{% endif %} select 1 as id"
    )
    project = write_project(tmp_path, target, models)
    profiles = tmp_path / "profiles"
    profiles.mkdir()

    code, output = dbt(project, "build", profiles)

    assert code != 0, output
    results = json.loads((project / "target" / "run_results.json").read_text())
    failed = {
        result["unique_id"].removeprefix("model.locked."): result
        for result in results["results"]
    }
    assert failed.keys() == models.keys()
    for name, result in failed.items():
        assert result["status"] == "error", (name, result)
        assert REFUSED in result["message"], (name, result)

    code, output = dbt(project, "docs generate", profiles)

    assert code != 0, output
    assert REFUSED in output, output
