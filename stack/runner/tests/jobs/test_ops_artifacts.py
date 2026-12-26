import json
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any, NoReturn

import pytest
from jobs_support import Runs, Step
from jobs_support import steps as recorded_steps
from testkit.postgres import Database

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import transform


def steps(run_id: str) -> list[Step]:
    """The run's steps without those a duckdb run records around dbt's own, which
    these tests do not assert on: dbt select, lake_prepare and lake_maintain."""
    return [
        step
        for step in recorded_steps(run_id)
        if step.name != "dbt select" and not step.name.startswith("lake_")
    ]


@pytest.fixture(params=["duckdb"])
def job_project(job_project: Project) -> Project:
    return job_project


def test_compiled_model_survives_transform_temporary_directory(
    published_context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path.resolve() / "artifacts"
    monkeypatch.setenv("BUILD_ARTIFACTS_URI", root.as_uri())
    context = published_context
    from metrics_book_runner.artifacts import read_manifest

    manifest = read_manifest(context)
    nodes = manifest["nodes"]
    assert isinstance(nodes, dict)
    model = nodes["model.runner_fixture.stg_orders"]
    assert "select" in model["compiled_code"].lower()
    assert model["original_file_path"] == "models/staging/stg_orders.sql"
    detail = steps(context.run_id)[1].detail
    assert detail["unique_id"] == "model.runner_fixture.stg_orders"
    assert detail["original_file_path"] == "transform/models/staging/stg_orders.sql"
    assert "compiled_code" not in detail
    bundle = json.loads((root / f"{context.run_id}.json").read_text())
    assert not Path(bundle["run_results"]["args"]["target_path"]).exists()
    assert bundle["git_sha"] == context.git_sha


@pytest.fixture(autouse=True)
def artifact_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path.resolve() / "artifacts"
    monkeypatch.setenv("BUILD_ARTIFACTS_URI", root.as_uri())
    return root


def test_failed_manifest_never_replaces_latest_success(
    built_runs: Runs, published_context: JobContext, artifact_root: Path
) -> None:
    from jobs_support import set_net_sales

    from metrics_book_runner.artifacts import (
        ArtifactError,
        read_manifest,
        read_run_manifest,
    )
    from metrics_book_runner.context import StepFailed
    from metrics_book_runner.lock import take_build_lock

    runs = built_runs
    success = published_context
    expected = read_manifest(success)
    assert take_build_lock(runs.connection, 0)
    set_net_sales(runs.project, "-1")
    failed = runs.start("transform")
    with pytest.raises(StepFailed):
        transform.run(failed)
    records.finish_run(failed.connection, failed.run_id, "failed", "test failed")
    bundle = json.loads((artifact_root / f"{failed.run_id}.json").read_text())
    assert bundle["status"] == "failed"
    assert bundle["manifest"]["nodes"]
    assert bundle["run_results"]["results"]
    assert read_manifest(failed) == expected
    with pytest.raises(ArtifactError, match="successful"):
        read_run_manifest(failed, failed.run_id)


def test_retention_preserves_previous_template_manifest(
    runs: Runs, artifact_root: Path
) -> None:
    from metrics_book_runner.artifacts import read_manifest, read_run_manifest
    from metrics_book_runner.lock import take_build_lock

    view = runs.project.root / "transform/models/staging/template_view.sql"
    view.write_text(
        "{{ config(materialized='view', tags=['template:ecommerce']) }} select 1 as id"
    )
    previous = runs.start("transform")
    transform.run(previous)
    previous.record_step(
        "publish", "publish", started_at=datetime.now(UTC), wall_ms=0, status="passed"
    )
    records.finish_run(previous.connection, previous.run_id, "passed", None)
    for path in (runs.project.root / "transform").glob("models/**/*"):
        if path.is_file():
            path.unlink()
    for path in (runs.project.root / "transform/tests").glob("*.sql"):
        path.unlink()
    assert take_build_lock(runs.connection, 0)
    current = runs.start("transform")
    transform.run(current)
    records.finish_run(current.connection, current.run_id, "passed", None)
    assert read_manifest(current)["nodes"] == {}
    old = read_run_manifest(current, previous.run_id)
    assert old["nodes"]["model.runner_fixture.template_view"]["tags"] == [
        "template:ecommerce"
    ]
    assert (artifact_root / f"{previous.run_id}.json").exists()


def save_fixture(
    context: JobContext,
    tmp_path: Path,
    *,
    status: str = "passed",
    compiled_code: str = "select 1",
    results: Sequence[Mapping[str, object]] = (),
    carried_from: str | None = None,
) -> Path:
    from datetime import UTC, datetime

    from metrics_book_runner.artifacts import save_manifest

    context.record_step(
        "dbt build", "dbt_build", started_at=datetime.now(UTC), wall_ms=0, status=status
    )
    directory = tmp_path / context.run_id
    directory.mkdir()
    metadata = {
        "invocation_id": context.run_id,
        "dbt_schema_version": "https://schemas.getdbt.com/dbt/manifest/v12.json",
        "project_name": "fixture",
    }
    manifest = {
        "metadata": metadata,
        "nodes": {
            "model.fixture.test": {
                "unique_id": "model.fixture.test",
                "resource_type": "model",
                "package_name": "fixture",
                "original_file_path": "models/test.sql",
                "compiled_code": compiled_code,
                "tags": ["template:ecommerce"],
            }
        },
        "sources": {},
    }
    path = directory / "manifest.json"
    path.write_text(json.dumps(manifest))
    (directory / "run_results.json").write_text(
        json.dumps({"metadata": metadata, "results": list(results)})
    )
    save_manifest(context, path, carried_from=carried_from)
    return path


@pytest.mark.parametrize("status", ["passed", "failed"])
def test_benchmarks_cannot_select_or_evict_live_manifests(
    context: JobContext,
    tmp_path: Path,
    artifact_root: Path,
    status: records.Finished,
) -> None:
    from metrics_book_runner.artifacts import (
        ArtifactError,
        read_manifest,
        read_run_manifest,
    )
    from metrics_book_runner.lock import take_build_lock

    live = []
    for index in range(6):
        if index:
            assert take_build_lock(context.connection, 0)
            context.run_id = records.start_run(
                context.connection,
                job="bench" if 2 <= index <= 4 else "transform",
                trigger="bench" if 2 <= index <= 4 else "manual",
                scale=Decimal(1) if 2 <= index <= 4 else None,
                git_sha=context.git_sha,
            )
        save_fixture(context, tmp_path, compiled_code=f"select {index}")
        if index == 0 or 2 <= index <= 4:
            context.record_step(
                "publish",
                "publish",
                started_at=datetime.now(UTC),
                wall_ms=0,
                status="passed",
            )
        outcome: records.Finished = status if 1 <= index <= 4 else "passed"
        records.finish_run(context.connection, context.run_id, outcome, None)
        if index <= 1:
            live.append(context.run_id)
            expected = read_manifest(context)
        if 2 <= index <= 4:
            assert read_manifest(context) == expected
            with pytest.raises(ArtifactError, match="benchmark"):
                read_run_manifest(context, context.run_id)
    assert all((artifact_root / f"{run_id}.json").exists() for run_id in live)
    assert read_run_manifest(context, live[0])["nodes"]


def test_reader_refuses_stale_missing_incomplete_and_mismatched_evidence(
    context: JobContext, tmp_path: Path, artifact_root: Path
) -> None:
    from metrics_book_runner.artifacts import (
        ArtifactError,
        read_manifest,
        read_run_manifest,
    )

    path = save_fixture(context, tmp_path)
    with pytest.raises(ArtifactError, match="successful"):
        read_manifest(context)
    records.finish_run(context.connection, context.run_id, "passed", None)
    assert read_manifest(context)["nodes"]
    context.git_sha = "f" * 40
    with pytest.raises(ArtifactError, match="stale"):
        read_manifest(context)
    assert read_run_manifest(context, context.run_id)["nodes"]
    context.git_sha = "0123456789abcdef0123456789abcdef01234567"
    bundle_path = artifact_root / f"{context.run_id}.json"
    original = bundle_path.read_text()
    bundle = json.loads(original)
    for field, value in [
        ("git_sha", "wrong"),
        ("build_step_id", -1),
        ("run_results", None),
        ("status", "failed"),
    ]:
        bundle_path.write_text(json.dumps({**bundle, field: value}))
        with pytest.raises(ArtifactError):
            read_manifest(context)
    bundle_path.write_text(original)
    bundle_path.unlink()
    with pytest.raises(ArtifactError):
        read_manifest(context)
    assert path.exists()


@pytest.mark.parametrize(
    "attack",
    [
        "root_symlink",
        "file_symlink",
        "traversal",
        "model_traversal",
        "identity_traversal",
        "large",
        "mode",
    ],
)
def test_reader_refuses_unsafe_artifacts(
    context: JobContext,
    tmp_path: Path,
    artifact_root: Path,
    monkeypatch: pytest.MonkeyPatch,
    attack: str,
) -> None:
    from metrics_book_runner.artifacts import (
        ArtifactError,
        read_manifest,
        read_run_manifest,
    )

    save_fixture(context, tmp_path)
    records.finish_run(context.connection, context.run_id, "passed", None)
    path = artifact_root / f"{context.run_id}.json"
    if attack == "root_symlink":
        link = tmp_path / "link"
        link.symlink_to(artifact_root, target_is_directory=True)
        context.build_artifacts_uri = link.as_uri()
    elif attack == "file_symlink":
        moved = tmp_path / "moved.json"
        path.rename(moved)
        path.symlink_to(moved)
    elif attack == "traversal":
        with pytest.raises(ArtifactError):
            read_run_manifest(context, "../other")
        context.build_artifacts_uri = artifact_root.as_uri() + "/../artifacts"
    elif attack == "model_traversal":
        bundle = json.loads(path.read_text())
        bundle["manifest"]["nodes"]["model.fixture.test"]["original_file_path"] = (
            "../secret.sql"
        )
        path.write_text(json.dumps(bundle))
    elif attack == "identity_traversal":
        bundle = json.loads(path.read_text())
        node = bundle["manifest"]["nodes"].pop("model.fixture.test")
        node["unique_id"] = "model.fixture/../../../test"
        bundle["manifest"]["nodes"][node["unique_id"]] = node
        path.write_text(json.dumps(bundle))
    elif attack == "large":
        bundle = json.loads(path.read_text())
        bundle["padding"] = "x" * (32 * 1024 * 1024)
        path.write_text(json.dumps(bundle))
    else:
        path.chmod(0o644)
    if attack in {"model_traversal", "identity_traversal"}:
        import hashlib

        from psycopg.types.json import Jsonb

        context.connection.execute(
            "update run_step set detail = detail || %s where run_id = %s "
            "and kind = 'dbt_build'",
            (
                Jsonb(
                    {"artifact_sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
                ),
                context.run_id,
            ),
        )
    with pytest.raises(ArtifactError):
        read_manifest(context)


def test_immutable_private_artifacts_and_scratch_root_leave_live_hashes_unchanged(
    context: JobContext,
    tmp_path: Path,
    artifact_root: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import hashlib
    import os
    import stat

    from metrics_book_runner.artifacts import (
        ArtifactError,
        read_run_manifest,
        save_manifest,
    )

    source = save_fixture(context, tmp_path)
    path = artifact_root / f"{context.run_id}.json"
    assert stat.S_IMODE(artifact_root.stat().st_mode) == 0o700
    assert artifact_root.stat().st_uid == os.getuid()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    with pytest.raises(ArtifactError, match="immutable"):
        save_manifest(context, source)
    scratch = tmp_path.resolve() / "scratch"
    context.build_artifacts_uri = scratch.as_uri()
    document = json.loads(source.read_text())
    document["nodes"]["model.fixture.test"]["compiled_code"] = "select 99"
    source.write_text(json.dumps(document))
    save_manifest(context, source)
    assert hashlib.sha256((scratch / path.name).read_bytes()).hexdigest() != before
    assert hashlib.sha256(path.read_bytes()).hexdigest() == before
    assert steps(context.run_id)[0].detail["artifact_sha256"] == before
    context.build_artifacts_uri = artifact_root.as_uri()
    records.finish_run(context.connection, context.run_id, "passed", None)
    assert (
        read_run_manifest(context, context.run_id)["nodes"]["model.fixture.test"][
            "compiled_code"
        ]
        == "select 1"
    )


def test_retention_keeps_three_published_runs_and_latest_diagnoses(
    context: JobContext, tmp_path: Path, artifact_root: Path
) -> None:
    from metrics_book_runner.lock import take_build_lock

    published = []
    for index in range(7):
        if index:
            assert take_build_lock(context.connection, 0)
            context.run_id = records.start_run(
                context.connection,
                job="transform",
                trigger="manual",
                git_sha=context.git_sha,
            )
        status = "failed" if index == 5 else "passed"
        save_fixture(context, tmp_path, status=status)
        if index < 5:
            context.record_step(
                "publish",
                "publish",
                started_at=datetime.now(UTC),
                wall_ms=0,
                status="passed",
            )
            published.append(context.run_id)
        if index == 3:
            context.record_step(
                "rollback",
                "rollback",
                started_at=datetime.now(UTC),
                wall_ms=0,
                status="passed",
                detail={"run_id": published[0]},
            )
        records.finish_run(context.connection, context.run_id, status, None)
    kept = {
        path.stem
        for path in artifact_root.glob("*.json")
        if not path.name.endswith(".ownership.json")
    }
    # Retention runs before the current run finishes, so also keeps the last
    # completed success. Here that is already one of the published runs.
    assert len(kept) == 6
    assert set(published[-3:]) <= kept
    assert published[0] in kept
    assert published[1] not in kept
    assert context.run_id in kept


def test_pipeline_and_resource_steps_have_canonical_project_source_paths(
    runs: Runs,
) -> None:
    from metrics_book_runner.jobs import load

    source = runs.project.root / "pipelines/probe/__init__.py"
    source.parent.mkdir(parents=True)
    source.write_text(
        "import dlt\n@dlt.source\ndef source():\n"
        "    return dlt.resource([{'id': 1}], name='orders', "
        "write_disposition='replace')\n"
    )
    context = runs.start("load")
    load.run(context)
    started, *recorded = steps(context.run_id)
    assert (started.name, started.kind) == ("load_started", "ops")
    assert [step.kind for step in recorded] == ["dlt_pipeline", "dlt_resource"]
    assert all(
        step.detail["original_file_path"] == "pipelines/probe/__init__.py"
        for step in recorded
    )


@pytest.mark.parametrize(
    "secret", ["sample_credential_91", 'line\n"sample_credential_91']
)
def test_bundles_refuse_raw_and_json_escaped_secret_values(
    context: JobContext, tmp_path: Path, artifact_root: Path, secret: str
) -> None:
    from metrics_book_runner.artifacts import ArtifactError

    context.secret_values = (secret,)
    with pytest.raises(ArtifactError, match="secret"):
        save_fixture(context, tmp_path, compiled_code=secret)
    assert not list(artifact_root.glob("*.json"))


RESULT = {
    "unique_id": "model.fixture.test",
    "status": "success",
    "compiled_code": "select 'compiled'",
}


def test_saved_bundle_leaves_compiled_code_out_of_results_only(
    context: JobContext, tmp_path: Path, artifact_root: Path
) -> None:
    source = save_fixture(context, tmp_path, results=[RESULT])
    data = (artifact_root / f"{context.run_id}.json").read_bytes()
    bundle = json.loads(data)
    assert bundle["run_results"]["results"] == [
        {"unique_id": "model.fixture.test", "status": "success"}
    ]
    assert (
        bundle["manifest"]["nodes"]["model.fixture.test"]["compiled_code"] == "select 1"
    )
    assert data == json.dumps(bundle, separators=(",", ":")).encode()
    written = json.loads(source.with_name("run_results.json").read_text())
    assert written["results"] == [RESULT]


def test_bundle_saved_with_spaces_and_compiled_code_is_still_read(
    context: JobContext, tmp_path: Path, artifact_root: Path
) -> None:
    import hashlib

    from psycopg.types.json import Jsonb

    from metrics_book_runner.artifacts import carried_results, read_bundle

    save_fixture(context, tmp_path, results=[RESULT])
    earlier = context.run_id
    path = artifact_root / f"{earlier}.json"
    bundle = json.loads(path.read_text())
    bundle["run_results"]["results"] = [RESULT]
    path.write_text(json.dumps(bundle))
    context.connection.execute(
        "update run_step set detail = detail || %s where run_id = %s "
        "and kind = 'dbt_build'",
        (
            Jsonb({"artifact_sha256": hashlib.sha256(path.read_bytes()).hexdigest()}),
            earlier,
        ),
    )
    carried = [
        {"unique_id": "model.fixture.test", "status": "success", "run_id": earlier}
    ]
    assert read_bundle(context, earlier)["run_results"] == bundle["run_results"]
    assert carried_results(context, earlier) == carried
    context.run_id = records.start_run(
        context.connection, job="transform", trigger="manual", git_sha=context.git_sha
    )
    save_fixture(context, tmp_path, carried_from=earlier)
    assert read_bundle(context, context.run_id)["carried_results"] == carried


@pytest.mark.parametrize("field", ["message", "compiled_code"])
@pytest.mark.parametrize(
    "secret", ["sample_credential_91", 'line\n"sample_credential_91']
)
def test_bundles_refuse_secret_values_in_results(
    context: JobContext, tmp_path: Path, artifact_root: Path, secret: str, field: str
) -> None:
    from metrics_book_runner.artifacts import ArtifactError

    context.secret_values = (secret,)
    with pytest.raises(ArtifactError, match="secret"):
        save_fixture(context, tmp_path, results=[{**RESULT, field: secret}])
    assert not list(artifact_root.glob("*.json"))


def test_bundle_size_is_warned_near_the_limit_and_refused_above_it(
    context: JobContext,
    tmp_path: Path,
    artifact_root: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from metrics_book_runner import artifacts

    # Large enough that the manifest file alone stays under the patched limits.
    sql = "x" * 100_000
    save_fixture(context, tmp_path, compiled_code=sql)
    size = (artifact_root / f"{context.run_id}.json").stat().st_size
    assert "a build fails" not in caplog.text

    def next_run() -> None:
        context.run_id = records.start_run(
            context.connection,
            job="transform",
            trigger="manual",
            git_sha=context.git_sha,
        )

    next_run()
    monkeypatch.setattr(artifacts, "MAX_BYTES", size + 1000)
    save_fixture(context, tmp_path, compiled_code=sql)
    assert caplog.text.count("a build fails at the limit") == 1
    assert sql not in caplog.text

    next_run()
    monkeypatch.setattr(artifacts, "MAX_BYTES", size - 1)
    with pytest.raises(artifacts.ArtifactError) as refused:
        save_fixture(context, tmp_path, compiled_code=sql)
    message = str(refused.value)
    assert "MiB and the limit is" in message
    assert "fewer or shorter queries" in message
    assert sql not in message
    assert not (artifact_root / f"{context.run_id}.json").exists()


def test_self_consistent_swapped_bundle_is_refused(
    context: JobContext, tmp_path: Path, artifact_root: Path
) -> None:
    from metrics_book_runner.artifacts import ArtifactError, read_manifest

    save_fixture(context, tmp_path)
    records.finish_run(context.connection, context.run_id, "passed", None)
    assert read_manifest(context)["nodes"]
    path = artifact_root / f"{context.run_id}.json"
    bundle = json.loads(path.read_text())
    bundle["manifest"]["nodes"]["model.fixture.test"]["compiled_code"] = "select 99"
    path.write_text(json.dumps(bundle))
    with pytest.raises(ArtifactError, match="digest"):
        read_manifest(context)


def test_failed_build_records_models_and_preserves_failure_when_artifacts_refused(
    runs: Runs, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    from jobs_support import set_net_sales

    from metrics_book_runner.context import StepFailed

    context = runs.start("transform")
    context.build_artifacts_uri = (tmp_path / "public_artifacts").as_uri()
    (tmp_path / "public_artifacts").mkdir(mode=0o755)
    set_net_sales(runs.project, "-1")
    with pytest.raises(StepFailed):
        transform.run(context)
    assert [step.kind for step in steps(context.run_id)] == [
        "dbt_build",
        "dbt_model",
        "dbt_model",
    ]
    assert "artifact" in caplog.text


def test_retention_removes_crash_temporary_files_and_records_malformed_files(
    context: JobContext,
    tmp_path: Path,
    artifact_root: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from uuid import uuid4

    save_fixture(context, tmp_path)
    orphan = artifact_root / f".{uuid4()}.tmp"
    orphan.write_text("incomplete")
    malformed = artifact_root / f"{uuid4()}.json"
    malformed.write_text("not JSON")
    malformed.chmod(0o600)
    context.run_id = records.start_run(
        context.connection, job="transform", trigger="manual", git_sha=context.git_sha
    )
    save_fixture(context, tmp_path)
    assert not orphan.exists()
    assert malformed.exists()
    assert "invalid" in caplog.text
    assert malformed.name in caplog.text


@pytest.mark.parametrize("kind", ["seed", "snapshot", "test"])
def test_non_model_source_paths_refuse_traversal(
    context: JobContext, tmp_path: Path, kind: str
) -> None:
    from metrics_book_runner.artifacts import ArtifactError, save_manifest

    source = save_fixture(context, tmp_path)
    document = json.loads(source.read_text())
    document["nodes"] = {
        f"{kind}.fixture.test": {
            "unique_id": f"{kind}.fixture.test",
            "resource_type": kind,
            "package_name": "fixture",
            "original_file_path": "../outside.sql",
        }
    }
    source.write_text(json.dumps(document))
    context.run_id = records.start_run(
        context.connection, job="transform", trigger="manual", git_sha=context.git_sha
    )
    context.record_step(
        "dbt build",
        "dbt_build",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
    )
    with pytest.raises(ArtifactError, match="traversal"):
        save_manifest(context, source)


def test_pipeline_database_failure_keeps_original_exception(
    context: JobContext,
) -> None:
    import psycopg

    from metrics_book_runner.jobs import load

    class AbortedContext(JobContext):
        def run_watched_step(self, *args: object, **kwargs: object) -> NoReturn:
            self.connection.execute("select 1 / 0")
            pytest.fail("division by zero did not abort the transaction")

    source = context.project.root / "pipelines/probe/__init__.py"
    source.parent.mkdir(parents=True)
    source.write_text("import dlt\n")
    aborted = AbortedContext(
        connection=context.connection,
        run_id=context.run_id,
        project=context.project,
        warehouse=context.warehouse,
        git_sha=context.git_sha,
        args={},
        secret_values=(),
    )
    with pytest.raises(psycopg.errors.DivisionByZero), context.connection.transaction():
        load.run(aborted)


def test_job_context_carries_scratch_artifact_uri_without_process_mutation(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os

    live_uri = os.environ["BUILD_ARTIFACTS_URI"]
    scratch = JobContext(
        connection=context.connection,
        run_id=context.run_id,
        project=context.project,
        warehouse=context.warehouse,
        git_sha=context.git_sha,
        args={},
        secret_values=(),
        build_artifacts_uri=(tmp_path / "scratch").as_uri(),
    )
    monkeypatch.setenv(
        "BUILD_ARTIFACTS_URI", (tmp_path / "wrong_process_root").as_uri()
    )
    save_fixture(scratch, tmp_path)
    assert (tmp_path / "scratch" / f"{context.run_id}.json").is_file()
    assert context.build_artifacts_uri == live_uri


@pytest.mark.parametrize("failed", [False, True])
def test_run_hooks_preserve_artifacts_and_model_steps(
    runs: Runs, artifact_root: Path, failed: bool
) -> None:
    import yaml
    from jobs_support import set_net_sales

    from metrics_book_runner.artifacts import model_path, read_manifest
    from metrics_book_runner.context import StepFailed

    configuration = runs.project.root / "transform/dbt_project.yml"
    document = yaml.safe_load(configuration.read_text())
    document["on-run-start"] = ["select 1"]
    document["on-run-end"] = ["select 1"]
    configuration.write_text(yaml.safe_dump(document))
    set_net_sales(runs.project, "-1" if failed else "1")
    context = runs.start("transform")
    if failed:
        with pytest.raises(StepFailed):
            transform.run(context)
    else:
        transform.run(context)
    assert [step.kind for step in steps(context.run_id)] == [
        "dbt_build",
        "dbt_model",
        "dbt_model",
    ]
    bundle = json.loads((artifact_root / f"{context.run_id}.json").read_text())
    hooks = [
        node
        for node in bundle["manifest"]["nodes"].values()
        if node["resource_type"] == "operation"
    ]
    assert len(hooks) == 2
    assert {node["original_file_path"] for node in hooks} == {"./dbt_project.yml"}
    assert model_path("./dbt_project.yml") == "transform/dbt_project.yml"
    records.finish_run(
        context.connection, context.run_id, "failed" if failed else "passed", None
    )
    if not failed:
        assert read_manifest(context) == bundle["manifest"]


def test_package_models_record_their_installed_source_path(runs: Runs) -> None:
    project = runs.project.root / "transform"
    package = project / "dbt_packages/fixture_package"
    (package / "models").mkdir(parents=True)
    (package / "dbt_project.yml").write_text(
        "name: fixture_package\nversion: '1.0.0'\nconfig-version: 2\n"
    )
    (package / "models/package_probe.sql").write_text("select 1 as id")
    (project / "packages.yml").write_text(
        "packages:\n  - local: dbt_packages/fixture_package\n"
    )
    context = runs.start("transform")
    transform.run(context)
    recorded = [
        step
        for step in steps(context.run_id)
        if step.name == "model.fixture_package.package_probe"
    ]
    assert len(recorded) == 1
    assert (
        recorded[0].detail["original_file_path"]
        == "transform/dbt_packages/fixture_package/models/package_probe.sql"
    )


@pytest.mark.parametrize("failure", ["serialization", "database_update"])
def test_failed_build_keeps_step_failure_when_saving_raises(
    runs: Runs, database: Database, failure: str, caplog: pytest.LogCaptureFixture
) -> None:
    import psycopg
    from jobs_support import set_net_sales

    from metrics_book_runner.context import StepFailed, StepResult

    class SavingFailureContext(JobContext):
        def run_watched_step(
            self,
            name: str,
            kind: str,
            argv: Sequence[str],
            env: Mapping[str, str] | None = None,
            **options: Any,
        ) -> StepResult:
            try:
                return super().run_watched_step(name, kind, argv, env, **options)
            except StepFailed:
                if failure == "serialization" and "--target-path" in argv:
                    target = (
                        Path(argv[argv.index("--target-path") + 1]) / "manifest.json"
                    )
                    manifest = json.loads(target.read_text())
                    manifest["metadata"]["invalid_measurement"] = float("nan")
                    target.write_text(json.dumps(manifest))
                raise

    set_net_sales(runs.project, "-1")
    started = runs.start("transform")
    context = SavingFailureContext(
        connection=started.connection,
        run_id=started.run_id,
        project=started.project,
        warehouse=started.warehouse,
        git_sha=started.git_sha,
        args={},
        secret_values=started.secret_values,
    )
    with psycopg.connect(database.url("migrator"), autocommit=True) as administrator:
        if failure == "database_update":
            administrator.execute("""
                create function reject_artifact_update() returns trigger
                language plpgsql as $$ begin
                raise exception 'artifact storage refused' using errcode = '23514';
                end; $$
            """)
            administrator.execute("""
                create trigger reject_artifact_update before update of detail
                on run_step for each row when (new.detail ? 'artifact_sha256')
                execute function reject_artifact_update()
            """)
        try:
            with pytest.raises(StepFailed):
                transform.run(context)
            assert (
                len(
                    [step for step in steps(context.run_id) if step.kind == "dbt_model"]
                )
                == 2
            )
            expected = "ValueError" if failure == "serialization" else "CheckViolation"
            assert expected in caplog.text
        finally:
            if failure == "database_update":
                administrator.execute("drop trigger reject_artifact_update on run_step")
                administrator.execute("drop function reject_artifact_update()")
