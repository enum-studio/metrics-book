"""The catalog and evaluator checks in a project: its own sample data, or none."""

import json
import tomllib
from pathlib import Path

import duckdb
import testkit
from templates_support import install

from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.dbt_rules.modes import catalog_failures_after_build
from metrics_book.dbt_rules.rules import catalog_failures

DLT = "dlt[duckdb]=="


def test_the_template_in_a_project_loads_its_sample_data_from_the_projects_pipelines(
    tmp_path: Path,
) -> None:
    project = testkit.project(tmp_path / "acme")
    install(project)

    with dev_harness(project / "transform") as harness:
        harness.load_sample_rows()
        with duckdb.connect(str(harness.database), read_only=True) as connection:
            orders = connection.execute(
                "select count(*) from raw_sample_ecommerce.orders"
            ).fetchone()
        # The chain's load job publishes every `publish: true` record type
        # before dbt runs (jobs/load.py through record_publish.record_source),
        # so raw_records.budget exists typed and empty before the first budget.
        # Only the records source: a sample table the load dropped must still
        # fail the run below rather than build against an empty stand-in.
        harness.dbt("parse")
        manifest = json.loads((harness.target / "manifest.json").read_text())
        harness.create_empty_sources(
            {
                "sources": {
                    key: source
                    for key, source in manifest["sources"].items()
                    if source["schema"] == "raw_records"
                }
            }
        )
        harness.dbt("run", "--exclude", "package:dbt_project_evaluator")
        harness.dbt(
            "docs",
            "generate",
            "--no-compile",
            "--exclude",
            "package:dbt_project_evaluator",
        )
        assert (
            catalog_failures(
                json.loads((harness.target / "manifest.json").read_text()),
                json.loads((harness.target / "catalog.json").read_text()),
                project / "transform",
            )
            == []
        )

    assert orders is not None
    assert orders[0] > 0


def test_a_project_without_the_template_has_no_sample_data_to_load(
    tmp_path: Path,
) -> None:
    project = testkit.project(tmp_path / "acme")
    (project / "transform/models/stg_acme__x.sql").write_text("select 1 as x_id\n")

    with dev_harness(project / "transform") as harness:
        harness.load_sample_rows()
        loaded = harness.database.exists()

    assert not loaded
    assert catalog_failures_after_build(project / "transform") == []


def test_dlt_is_the_version_the_runner_pins(repo_root: Path) -> None:
    def pinned(manifest: str, prefix: str) -> str:
        project = tomllib.loads((repo_root / manifest).read_text())["project"]
        return next(each for each in project["dependencies"] if each.startswith(prefix))

    cli = pinned("apps/cli/pyproject.toml", DLT)
    runner = pinned("stack/runner/pyproject.toml", "dlt[")

    assert cli.removeprefix(DLT) == runner.split("==")[1]
