import uuid
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote, urlsplit

import psycopg
import pytest
import snowflake.connector
from jobs_support import Runs
from rollback_support import attempt
from runner_support import GIT_SHA
from testkit.postgres import Database
from warehouses.snowflake_support import PublishingWarehouse, built, manifest, publish
from warehouses.snowflake_support import fakesnow as fakesnow
from warehouses.snowflake_support import serving as serving

from metrics_book.project import Project
from metrics_book_runner import artifacts, records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import publish as publish_job
from metrics_book_runner.jobs import rollback, transform
from metrics_book_runner.jobs.prune import PruneError, build_run
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.run_schemas import replay_publications, run_schema
from metrics_book_runner.warehouses.snowflake import staged_schema


@pytest.fixture
def no_policy_tags(context: JobContext, database: Database) -> None:
    """The project declares no policy tag. A tag node another test on this worker
    left behind would make every rollback here refuse as unrecorded."""
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute("delete from catalog_node where kind = 'policy_tag'")


@pytest.fixture
def cloud_runs(
    project: Project,
    serving: PublishingWarehouse,
    context: JobContext,
    no_policy_tags: None,
    monkeypatch: pytest.MonkeyPatch,
) -> Runs:
    monkeypatch.setattr(
        "metrics_book_runner.context.load_warehouse", lambda config: serving
    )
    return Runs(context.connection, project, serving)


def three(serving: PublishingWarehouse) -> list[str]:
    runs = []
    for value in (1, 2, 3):
        run = built(serving, value)
        publish(serving, run)
        runs.append(run)
    return runs


def test_job_rollback_reserves_rolled_away_run_without_intent(
    cloud_runs: Runs,
    serving: PublishingWarehouse,
) -> None:
    a, b, c = three(serving)
    assert serving.rollback(expected=(c, b)) == b
    records.finish_run(cloud_runs.connection, serving.context.run_id, "passed", None)
    cloud_runs.connection.execute("select pg_advisory_unlock_all()")
    status, result, _ = attempt(cloud_runs, b)
    assert status == "passed", result
    assert serving.current_run() == a
    assert serving.driver.execute("select ORDER_ID from MARTS.FCT") == [(1,)]
    assert result["items"][0]["values"] == {"run_id": a, "outcome": "served"}


@pytest.mark.parametrize("evidence", ["absent", "no_build", "failed_build"])
def test_forged_marker_is_never_a_rollback_target(
    serving: PublishingWarehouse,
    context: JobContext,
    evidence: str,
) -> None:
    a = built(serving)
    publish(serving, a)
    forged = (
        str(uuid.uuid4())
        if evidence == "absent"
        else records.start_run(
            context.connection,
            job="noop",
            trigger="manual",
            git_sha=GIT_SHA,
        )
    )
    if evidence == "failed_build":
        records.insert_step(
            context.connection,
            run_id=forged,
            name="dbt build",
            kind="dbt_build",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="failed",
        )
    built(serving, 666, run=forged)
    serving.driver.execute(
        "create or replace view MARTS._MB_SERVED_RUN as select %s as RUN_ID", (forged,)
    )
    d = built(serving, 2)
    publish(serving, d)
    history = replay_publications(context.connection)
    assert [run.run_id for run in history] == [d, forged, a]
    assert history[1].marts == ()
    assert serving.rollback_target() == (d, a)
    assert serving.rollback() == a
    assert serving.driver.execute("select ORDER_ID from MARTS.FCT") == [(1,)]


def test_forged_old_marker_can_truncate_history(
    serving: PublishingWarehouse, context: JobContext
) -> None:
    a, b, c = three(serving)
    serving.driver.execute(
        "create or replace view MARTS._MB_SERVED_RUN as select %s as RUN_ID", (a,)
    )
    d = built(serving, 4)
    publish(serving, d)
    assert [r.run_id for r in replay_publications(context.connection)] == [d, a]
    for gone in (b, c):
        assert not serving.driver.execute(
            "select schema_name from information_schema.schemata where schema_name=%s",
            (run_schema(gone).upper(),),
        )


@pytest.mark.usefixtures("no_policy_tags")
@pytest.mark.parametrize("failure", [False, True])
def test_recorded_rollback_cleans_only_its_stage(
    serving: PublishingWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    failure: bool,
    database: Database,
) -> None:
    a, b, c = three(serving)
    orphan = built(serving, 9)
    context.args = {"expected_run_id": c}
    execute = serving.driver.execute

    def drop(statement: str, parameters: tuple = ()) -> list[tuple]:
        if statement.startswith("drop schema IDENTIFIER"):
            assert parameters == (staged_schema(context.run_id),)
            with psycopg.connect(database.url("jobs_rw"), autocommit=True) as observer:
                assert observer.execute(
                    "select status from run_step where kind='rollback' "
                    "order by id desc limit 1"
                ).fetchone() == ("passed",)
            if failure:
                raise RuntimeError("private driver detail")
        return execute(statement, parameters)

    monkeypatch.setattr(serving.driver, "execute", drop)
    rollback.run(context)
    assert serving.current_run() == b
    row = context.connection.execute(
        "select status,detail from run_step where name='rollback_cleanup' "
        "order by id desc limit 1"
    ).fetchone()
    assert row == (
        "failed" if failure else "passed",
        {"run_id": b, **({"error_class": "RuntimeError"} if failure else {})},
    )
    assert (
        bool(
            execute(
                "select schema_name from information_schema.schemata "
                "where schema_name=%s",
                (staged_schema(context.run_id),),
            )
        )
        == failure
    )
    for keep in (a, b, c, orphan):
        assert execute(
            "select schema_name from information_schema.schemata where schema_name=%s",
            (run_schema(keep).upper(),),
        )


@pytest.mark.parametrize(
    "error",
    [
        snowflake.connector.ProgrammingError(msg="private timeout detail", errno=630),
        snowflake.connector.ProgrammingError(
            msg="private privilege detail", errno=3001
        ),
        snowflake.connector.OperationalError(msg="private network detail"),
    ],
)
def test_marker_read_failure_never_advises_rename(
    serving: PublishingWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    error: snowflake.connector.Error,
) -> None:
    publish(serving, built(serving))
    execute = serving.driver.execute

    def fail(statement: str, parameters: tuple = ()) -> list[tuple]:
        if statement.startswith('select RUN_ID from "MARTS"'):
            raise error
        return execute(statement, parameters)

    monkeypatch.setattr(serving.driver, "execute", fail)
    with pytest.raises(WarehouseRefusal) as caught:
        serving.current_run()
    refusal = caught.value
    assert refusal.code == "publish_marker_read_failed"
    assert refusal.value == type(error).__name__
    assert refusal.field and refusal.rule and refusal.suggestion
    assert "rename" not in str(refusal).lower()
    assert "private" not in str(refusal)


def test_marker_object_not_found_still_refuses_foreign(
    serving: PublishingWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    publish(serving, built(serving))
    execute = serving.driver.execute

    def missing(statement: str, parameters: tuple = ()) -> list[tuple]:
        if statement.startswith('select RUN_ID from "MARTS"'):
            raise snowflake.connector.ProgrammingError(
                msg="private object", errno=2003, sqlstate="42S02"
            )
        return execute(statement, parameters)

    monkeypatch.setattr(serving.driver, "execute", missing)
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        serving.current_run()


def test_failed_retention_records_class_only(
    serving: PublishingWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    publish(serving, built(serving))
    orphan = built(serving, 8)
    b = built(serving, 2)
    execute = serving.driver.execute

    def fail(statement: str, parameters: tuple = ()) -> list[tuple]:
        if statement.startswith("drop schema IDENTIFIER"):
            raise snowflake.connector.ProgrammingError(
                msg="private privileges", errno=3001
            )
        return execute(statement, parameters)

    monkeypatch.setattr(serving.driver, "execute", fail)
    publish(serving, b)
    assert serving.current_run() == b
    assert context.connection.execute(
        "select status,detail,log_tail from run_step where name='retention' "
        "order by id desc limit 1"
    ).fetchone() == ("failed", {"run_id": b, "error_class": "ProgrammingError"}, None)
    assert "private" not in caplog.text and "3001" not in caplog.text
    assert execute(
        "select schema_name from information_schema.schemata where schema_name=%s",
        (run_schema(orphan).upper(),),
    )


def test_invalid_detail_marts_refuse_before_flip(runs: Runs) -> None:
    first = runs.start("transform")
    transform.run(first)

    publish_job.run(first)
    records.finish_run(first.connection, first.run_id, "passed", None)
    assert take_build_lock(runs.connection, 0)
    current = runs.start("transform")
    transform.run(current)
    doc = dict(artifacts.read_run_manifest(current, current.run_id, current=True))
    bad = manifest("a/b")["nodes"]["a/b"]
    bad["package_name"] = doc["metadata"]["project_name"]
    doc["nodes"] = {**doc["nodes"], "bad": bad}
    with pytest.raises(WarehouseError, match="publish_manifest_invalid"):
        publish_built(current, current.run_id, empty=False, manifest=doc)
    assert current.warehouse.current_run() == first.run_id


def test_reconcile_does_not_count_as_its_jobs_own_publish(runs: Runs) -> None:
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


def test_lost_lock_during_cleanup_keeps_rollback_committed(
    cloud_runs: Runs,
    serving: PublishingWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    a, b, c = three(serving)
    records.finish_run(cloud_runs.connection, serving.context.run_id, "passed", None)
    cloud_runs.connection.execute("select pg_advisory_unlock_all()")
    cleanup = serving.cleanup_stage

    def lose_lock() -> None:
        cloud_runs.connection.execute("select pg_advisory_unlock_all()")
        cleanup()

    monkeypatch.setattr(serving, "cleanup_stage", lose_lock)
    status, result, run = attempt(cloud_runs, c)
    assert status == "passed", (status, result)
    assert result["items"][0]["values"] == {"run_id": b, "outcome": "served"}
    assert serving.current_run() == b
    assert serving.driver.execute("select ORDER_ID from MARTS.FCT") == [(2,)]
    assert cloud_runs.connection.execute(
        "select status,detail->>'run_id' from run_step "
        "where run_id=%s and kind='rollback'",
        (run,),
    ).fetchone() == ("passed", b)
    assert cloud_runs.connection.execute(
        "select count(*) from run_step where run_id=%s and name='rollback_cleanup'",
        (run,),
    ).fetchone() == (0,)
    assert serving.driver.execute(
        "select schema_name from information_schema.schemata where schema_name=%s",
        (staged_schema(run),),
    )
    assert "cleanup" in caplog.text.lower() and "lock" in caplog.text.lower()
    monkeypatch.setattr(serving, "cleanup_stage", cleanup)
    assert serving.rollback_target() == (b, a)
    # The committed intent is closed; confirming C cannot flip a second time.
    retry_status, _, _ = attempt(cloud_runs, c)
    assert retry_status == "RollbackError: rollback_run_changed"
    assert serving.current_run() == b


@pytest.mark.parametrize(
    "statuses,bench,expected_marts",
    [
        (("passed",), True, ()),
        (("passed", "failed"), False, ()),
        (("failed", "passed"), False, ("dim", "fct")),
    ],
)
def test_reconcile_requires_latest_nonbench_build(
    serving: PublishingWarehouse,
    context: JobContext,
    statuses: tuple[str, ...],
    bench: bool,
    expected_marts: tuple[str, ...],
) -> None:
    a = built(serving)
    publish(serving, a)
    marker = records.start_run(
        context.connection,
        job="bench" if bench else "noop",
        trigger="bench" if bench else "manual",
        scale=Decimal("0.05") if bench else None,
        git_sha=GIT_SHA,
    )
    for status in statuses:
        records.insert_step(
            context.connection,
            run_id=marker,
            name="dbt build",
            kind="dbt_build",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status=status,
        )
    built(serving, 7, run=marker)
    serving.driver.execute(
        "create or replace view MARTS._MB_SERVED_RUN as select %s as RUN_ID", (marker,)
    )
    d = built(serving, 2)
    publish(serving, d)
    history = replay_publications(context.connection)
    assert [run.run_id for run in history] == [d, marker, a]
    assert history[1].marts == expected_marts
    assert serving.rollback_target() == (d, marker if expected_marts else a)


def test_cleanup_stage_rechecks_lock_after_metadata_read(
    serving: PublishingWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, b, c = three(serving)
    assert serving.rollback(expected=(c, b)) == b
    execute = serving.driver.execute

    def lose_lock(statement: str, parameters: tuple = ()) -> list[tuple]:
        rows = execute(statement, parameters)
        if "where schema_name like" in statement:
            context.connection.execute("select pg_advisory_unlock_all()")
        return rows

    monkeypatch.setattr(serving.driver, "execute", lose_lock)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        serving.cleanup_stage()
    assert execute(
        "select schema_name from information_schema.schemata where schema_name=%s",
        (staged_schema(context.run_id),),
    )
    assert execute("select ORDER_ID from MARTS.FCT") == [(2,)]
    assert serving.current_run() == b
