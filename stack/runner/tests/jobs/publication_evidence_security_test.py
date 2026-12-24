"""What counts as a run's own publication, and what a publish refuses first."""

import uuid
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pytest
from jobs_support import Runs

from metrics_book_runner import artifacts, records
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.jobs import publish as publish_job
from metrics_book_runner.jobs import transform
from metrics_book_runner.jobs.prune import PruneError, build_run
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.run_schemas import replay_publications


def test_invalid_detail_marts_refuse_before_flip(runs: Runs) -> None:
    first = runs.start("transform")
    transform.run(first)

    publish_job.run(first)
    records.finish_run(first.connection, first.run_id, "passed", None)
    assert take_build_lock(runs.connection, 0)
    current = runs.start("transform")
    transform.run(current)
    doc = dict(artifacts.read_run_manifest(current, current.run_id, current=True))
    package = doc["metadata"]["project_name"]
    bad = {
        "resource_type": "model",
        "package_name": package,
        "fqn": [package, "marts", "a/b"],
        "alias": "a/b",
        "config": {"materialized": "table"},
    }
    doc["nodes"] = {**doc["nodes"], "bad": bad}
    with pytest.raises(WarehouseError, match="publish_manifest_invalid"):
        publish_built(current, current.run_id, empty=False, manifest=doc)
    assert current.warehouse.current_run() == first.run_id


def test_reconcile_does_not_count_as_its_jobs_own_publish(runs: Runs) -> None:
    """No job writes this step any more. A database of an earlier version holds it."""
    context = runs.start("transform")
    transform.run(context)
    marker = str(uuid.uuid4())
    context.record_step(
        "reconcile_publish",
        "publish",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
        detail={
            "run_id": marker,
            "marts": ["fct_orders"],
            "empty": False,
            "reconciled": True,
        },
    )
    context.connection.execute(
        "insert into catalog_sync(run_id,git_sha,status,started_at,finished_at) "
        "values (%s,%s,'passed',clock_timestamp(),clock_timestamp())",
        (context.run_id, context.git_sha),
    )
    records.finish_run(
        context.connection,
        context.run_id,
        "failed",
        "own publish refused",
        release_locks=False,
    )
    # The run has a passed build and catalog but only a reconcile publication.
    with pytest.raises(artifacts.ArtifactError, match="successful recorded run"):
        artifacts.read_run_manifest(context, context.run_id, published=True)
    prune = runs.start("noop")
    with pytest.raises(PruneError, match="prune_requires_build_publish_catalog"):
        build_run(prune)
    # Occupy the separate retention slots of the latest failed build and of the
    # latest one that saved a bundle.
    records.insert_step(
        prune.connection,
        run_id=prune.run_id,
        name="dbt build",
        kind="dbt_build",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="failed",
        detail={"artifact_sha256": "0" * 64},
    )
    records.finish_run(prune.connection, prune.run_id, "failed", "later build")
    assert take_build_lock(runs.connection, 0)
    keeper = runs.start("noop")
    with artifacts.root_directory(keeper) as root:
        artifacts.retain(keeper, root)
    root = Path(unquote(urlsplit(keeper.build_artifacts_uri).path))
    assert not (root / f"{context.run_id}.json").exists()


def test_job_manifest_refusal_has_coded_fields(context: JobContext) -> None:
    with pytest.raises(WarehouseRefusal) as caught:
        publish_built(context, context.run_id, empty=False, manifest={})
    assert caught.value.code == "publish_manifest_invalid"
    assert caught.value.field == "manifest.nodes.alias"
    assert caught.value.value is None
    assert caught.value.rule and caught.value.suggestion


@pytest.mark.parametrize("kind", ["publish", "rollback"])
@pytest.mark.parametrize("passed", [False, True])
def test_only_the_lock_holder_records_publication_history(
    context: JobContext, kind: str, passed: bool
) -> None:
    def record(status: str) -> None:
        context.record_step(
            kind,
            kind,
            started_at=datetime.now(UTC),
            wall_ms=0,
            status=status,
            detail={"run_id": str(uuid.uuid4()), "marts": ["fct"], "empty": False},
        )

    context.record_step(
        "publish",
        "publish",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
        detail={"run_id": context.run_id, "marts": ["fct"], "empty": False},
    )
    before = replay_publications(context.connection)
    assert [run.run_id for run in before] == [context.run_id]
    context.connection.execute("select pg_advisory_unlock_all()")
    with pytest.raises(LockLost):
        record("passed" if passed else "failed")
    assert replay_publications(context.connection) == before
