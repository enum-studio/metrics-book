"""dbt docs generate runs with the warehouse owner's login, so it must read what
is served without rebuilding models. Generating a catalog changes nothing in
the warehouse. A secret reaches no file it writes and no step it records."""

from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

import pytest
import yaml
from catalog_support import snapshot
from jobs.jobs_support import Runs, steps

from metrics_book.project import Project
from metrics_book_runner.artifacts import ArtifactError, read_json, read_run_manifest
from metrics_book_runner.catalog.dbt import DOCS_STEP, generate_artifacts
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import publish, transform
from metrics_book_runner.warehouses import Warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

DBT_SECRET = "DBT_ENV_SECRET_PROBE"
DBT_SECRET_VALUE = "held_by_the_docs_step_alone_7c1f92"


@pytest.fixture
def docs_secrets(
    job_project: Project, monkeypatch: pytest.MonkeyPatch
) -> list[str | None]:
    """A dbt secret of the project, and what each docs step was given of it. A build
    in the cloud hands dbt the owner's key under such a name."""
    path = job_project.root / "secrets.yml"
    declared = yaml.safe_load(path.read_text())
    declared.append({**declared[0], "name": DBT_SECRET})
    path.write_text(yaml.safe_dump(declared, sort_keys=False))
    monkeypatch.setenv(DBT_SECRET, DBT_SECRET_VALUE)
    given: list[str | None] = []
    environment_of = JobContext._step_environment

    def spy(self: JobContext, name: str, *arguments: Any) -> dict[str, str]:
        environment = environment_of(self, name, *arguments)
        if name == DOCS_STEP:
            given.append(environment.get(DBT_SECRET))
        return environment

    monkeypatch.setattr(JobContext, "_step_environment", spy)
    return given


def check_generating_artifacts_writes_nothing_to_the_warehouse(
    context: JobContext, warehouse: Warehouse, tmp_path: Path
) -> None:
    before = snapshot(warehouse)
    marts = (
        sorted(warehouse.marts.rglob("*"))
        if isinstance(warehouse, DuckdbWarehouse)
        else []
    )

    generate_artifacts(context, tmp_path / "artifacts")

    checks = [snapshot(warehouse) == before]
    if isinstance(warehouse, DuckdbWarehouse):
        checks.append(sorted(warehouse.marts.rglob("*")) == marts)
    assert all(checks), "warehouse or marts changed"


def check_a_secret_reaches_no_file_and_no_recorded_step(
    context: JobContext, warehouse: Warehouse, tmp_path: Path
) -> None:
    out_dir = tmp_path / "artifacts"

    written = [path for path in out_dir.rglob("*") if path.is_file()]
    missing = {"manifest.json", "catalog.json"} - {path.name for path in written}
    leaks = [
        path.name
        for path in written
        if DBT_SECRET_VALUE in path.read_text(errors="replace")
    ]
    leaks.extend(
        step.name
        for run_id in {context.run_id, warehouse.current_run()}
        if run_id is not None
        for step in steps(run_id)
        if DBT_SECRET_VALUE in f"{step.log_tail}{step.detail}"
    )
    assert not missing and not leaks, (missing, leaks)


def check_the_run_is_recorded_as_a_lineage_step_in_the_prod_target(
    context: JobContext, warehouse: Warehouse, tmp_path: Path
) -> None:
    out_dir = tmp_path / "artifacts"

    recorded = [step for step in steps(context.run_id) if step.name == DOCS_STEP]
    profile = yaml.safe_load((out_dir / "profiles.yml").read_text())
    assert (
        [(step.kind, step.status) for step in recorded],
        profile["metrics_book"]["target"],
    ) == ([("lineage", "passed")], "prod")


def test_catalog_artifacts_preserve_the_warehouse_and_credentials(
    built_runs: Runs,
    warehouse: Warehouse,
    tmp_path: Path,
    docs_secrets: list[str | None],
) -> None:
    context = built_runs.start("catalog")
    failures = []
    for check in (
        check_generating_artifacts_writes_nothing_to_the_warehouse,
        check_a_secret_reaches_no_file_and_no_recorded_step,
        check_the_run_is_recorded_as_a_lineage_step_in_the_prod_target,
    ):
        try:
            check(context, warehouse, tmp_path)
        except AssertionError as error:
            error.add_note(check.__name__)
            failures.append(error)
    if failures:
        raise ExceptionGroup("Catalog artifact checks failed", failures)
    # Without it in the step, nothing above could have leaked.
    assert docs_secrets == [DBT_SECRET_VALUE]


def test_unpublished_catalog_changes_nothing_without_publishing_or_rebuilding(
    runs: Runs, tmp_path: Path, docs_secrets: list[str | None]
) -> None:
    context = runs.start("chain")
    before_read = snapshot(context.warehouse)
    context.warehouse.dbt_catalog_environment()
    assert snapshot(context.warehouse) == before_read
    assert steps(context.run_id) == []
    transform.run(context)
    before = snapshot(context.warehouse)["tables"]
    built = len(steps(context.run_id))
    out_dir = tmp_path / "artifacts"
    generate_artifacts(context, out_dir)
    assert context.warehouse.current_run() is None
    assert [(step.kind, step.status) for step in steps(context.run_id)[built:]] == [
        ("lineage", "passed")
    ]
    after = snapshot(context.warehouse)["tables"]
    assert isinstance(before, list) and isinstance(after, list)
    assert after == before
    assert (out_dir / "manifest.json").is_file()
    assert (out_dir / "catalog.json").is_file()
    check_a_secret_reaches_no_file_and_no_recorded_step(
        context, context.warehouse, tmp_path
    )
    assert docs_secrets == [DBT_SECRET_VALUE]


@pytest.mark.parametrize("provenance", ["current", "other_sha", "other_target"])
def test_catalog_reuses_only_the_same_published_build_and_target(
    runs: Runs, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, provenance: str
) -> None:
    context = runs.start("chain")
    if provenance == "other_target":
        monkeypatch.setattr(transform, "TARGET_NAME", "other")
    transform.run(context)
    publish.run(context)
    built = read_run_manifest(context, context.run_id, current=True)
    if provenance == "other_sha":
        context.git_sha = "another-image"
    out_dir = tmp_path / "artifacts"
    generate_artifacts(context, out_dir)
    manifest = read_json(out_dir / "manifest.json")
    assert (manifest == built) is (provenance == "current")
    assert read_json(out_dir / "catalog.json")["nodes"]
    assert steps(context.run_id)[-1].status == "passed"


def test_catalog_refuses_tampered_current_build_instead_of_recompiling(
    runs: Runs, tmp_path: Path
) -> None:
    context = runs.start("chain")
    transform.run(context)
    publish.run(context)
    bundle = Path(unquote(urlsplit(context.build_artifacts_uri).path)) / (
        context.run_id + ".json"
    )
    bundle.write_bytes(bundle.read_bytes() + b" ")
    before = steps(context.run_id)
    with pytest.raises(ArtifactError):
        generate_artifacts(context, tmp_path / "artifacts")
    assert steps(context.run_id) == before
