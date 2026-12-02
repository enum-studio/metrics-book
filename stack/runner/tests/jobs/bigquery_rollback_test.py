import uuid
from datetime import UTC, datetime
from pathlib import Path

import psycopg
import pytest
from google.cloud.bigquery import Client
from jobs_support import Runs
from psycopg.types.json import Jsonb
from rollback_support import UNKNOWN_RUN, assert_changed, attempt, save_intent
from runner_support import GIT_SHA
from testkit.postgres import Database
from warehouses.bigquery_support import CONFIG, EmulatedWarehouse, build, manifest
from warehouses.bigquery_support import emulator as emulator

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import cloud_sql
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE
from metrics_book_runner.warehouses.run_schemas import replay_publications, run_schema


@pytest.fixture
def cloud_runs(
    project: Project,
    emulator: Client,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> Runs:
    adapter = EmulatedWarehouse(CONFIG, emulator)
    monkeypatch.setattr(
        "metrics_book_runner.context.load_warehouse", lambda config: adapter
    )
    return Runs(context.connection, project, adapter)


# jobs/rollback_test.py proves all four stamps on DuckDB. The stamp row is failed;
# replay_publications reads only passed rows, so warehouse code never sees it.
def test_bigquery_rollback_state_table(cloud_runs: Runs, database: Database) -> None:
    runs = cloud_runs
    adapter = runs.warehouse
    assert isinstance(adapter, EmulatedWarehouse)
    marts = manifest("fct")

    def republish(run: str, value: int) -> None:
        build(adapter, run, value, "fct")
        publish_built(context, run, empty=False, manifest=marts)

    published = []
    for value in range(3):
        assert take_build_lock(runs.connection, 0)
        context = runs.start("noop")
        assert context.warehouse is adapter
        republish(context.run_id, value)
        records.finish_run(runs.connection, context.run_id, "passed", None)
        published.append(context.run_id)
    a, b, c = published
    ahead = records.start_run(
        runs.connection, job="noop", trigger="manual", git_sha=GIT_SHA
    )
    records.finish_run(runs.connection, ahead, "passed", None)
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        rows = [
            (None, c, c, "fresh"),
            (None, c, b, "refused"),
            ((c, b), c, c, "retry"),
            ((c, b), c, b, "refused"),
            ((c, b), b, c, "landed"),
            ((c, b), b, b, "refused"),
            ((b, a), c, b, "refused"),
            ((b, a), c, a, "refused"),
        ]
        rows += [
            (intent, actual, expected, "refused")
            for intent, actual in ((None, c), ((c, b), c), ((c, b), b), ((b, a), c))
            for expected in (UNKNOWN_RUN, a)
        ]
        rows.append(((b, a), c, c, "fresh"))
        for intent, actual, expected, outcome in rows:
            admin.execute(
                "delete from run_step where kind in ('publish','rollback') "
                "or name='rollback_target'"
            )
            assert take_build_lock(runs.connection, 0)
            setup = runs.start("noop")
            assert setup.warehouse is adapter
            # Reset Postgres evidence from the three real, published runs.
            for run in published:
                records.insert_step(
                    runs.connection,
                    run_id=run,
                    name="publish",
                    kind="publish",
                    started_at=datetime.now(UTC),
                    wall_ms=0,
                    status="passed",
                    detail={"run_id": run, "marts": ["fct"], "empty": False},
                )
            adapter.publish(c, export_models=(), manifest=marts)
            if actual == b:
                target = adapter.rollback()
                setup.record_step(
                    "rollback",
                    "rollback",
                    started_at=datetime.now(UTC),
                    wall_ms=0,
                    status="passed",
                    detail={"run_id": target},
                )
            records.finish_run(runs.connection, setup.run_id, "passed", None)
            admin.execute(
                "insert into run_step"
                "(run_id,name,kind,started_at,wall_ms,status,detail) "
                "values (%s,'rollback','rollback',clock_timestamp(),0,'failed',%s)",
                (ahead, Jsonb({"run_id": a})),
            )
            old = save_intent(runs, *intent) if intent else None
            result = attempt(runs, expected)
            baseline = intent[0] if intent and actual == intent[1] else actual
            if outcome == "refused":
                check = assert_changed(result, baseline)
                assert adapter.current_run() == actual
                assert adapter._driver(OWNER_VARIABLE).query(
                    cloud_sql.bigquery_read("marts", "fct")
                ) == [(1 if actual == b else 2,)]
                if intent and actual == intent[1]:
                    assert intent[0] in str(check["rule"]) and intent[1] in str(
                        check["rule"]
                    )
                    assert f"--expect {intent[0]}" in str(check["suggestion"])
                else:
                    assert check["suggestion"] == (
                        f"Decide again, then pass --expect {baseline} "
                        "to undo the served run."
                    )
            else:
                assert result[0] == "passed", result
                target = (
                    intent[1]
                    if outcome in {"retry", "landed"}
                    else a
                    if actual == b
                    else b
                )
                assert adapter.current_run() == target
                assert adapter._driver(OWNER_VARIABLE).query(
                    cloud_sql.bigquery_read("marts", "fct")
                ) == [(0 if target == a else 1,)]
                saved = runs.connection.execute(
                    "select run_id::text from run_step "
                    "where name='rollback_target' order by id"
                ).fetchall()
                assert len(saved) == (2 if old and outcome in {"fresh", "retry"} else 1)
                assert result[1]["items"][0]["values"]["outcome"] == (
                    "already_served" if outcome == "landed" else "served"
                )
                if outcome == "retry":
                    assert saved == [(old,), (result[2],)]
                if outcome == "landed":
                    assert saved == [(old,)]
                if old and outcome == "fresh":
                    assert attempt(runs, b)[0] == "passed"
                    assert adapter.current_run() == a
        for intent in (None, (c, b)):
            admin.execute(
                "delete from run_step where kind='rollback' or name='rollback_target'"
            )
            if intent:
                save_intent(runs, *intent)
            adapter._driver(OWNER_VARIABLE).delete_dataset("marts")
            for expected in (None, c, UNKNOWN_RUN, a):
                assert_changed(attempt(runs, expected), None)


def test_bigquery_job_reconciles_before_switch_and_records_retention(
    cloud_runs: Runs, tmp_path: Path
) -> None:
    import json

    from metrics_book_runner import artifacts
    from metrics_book_runner.jobs import publish

    runs = cloud_runs
    warehouse = runs.warehouse
    assert isinstance(warehouse, EmulatedWarehouse)
    transform = runs.project.root / "transform"
    transform.mkdir(exist_ok=True)
    (transform / "dbt_project.yml").write_text("name: fixture\n")
    marts = {
        "metadata": {"project_name": "fixture", "invocation_id": "fixture"},
        "sources": {},
        "nodes": {
            "model.fixture.fct": {
                "unique_id": "model.fixture.fct",
                "resource_type": "model",
                "original_file_path": "models/marts/fct.sql",
                "package_name": "fixture",
                "alias": "fct",
                "fqn": ["fixture", "marts", "fct"],
                "config": {"materialized": "table", "enabled": True},
            }
        },
    }
    source = tmp_path / "manifest.json"
    source.write_text(json.dumps(marts))
    source.with_name("run_results.json").write_text(
        json.dumps({"metadata": {"invocation_id": "fixture"}, "results": []})
    )

    def publish_run(value: int) -> str:
        assert take_build_lock(runs.connection, 0)
        context = runs.start("noop")
        build(warehouse, context.run_id, value, "fct")
        context.record_step(
            "dbt build",
            "dbt_build",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed",
        )
        artifacts.save_manifest(context, source)
        publish.run(context)
        records.finish_run(runs.connection, context.run_id, "passed", None)
        return context.run_id

    a, b, c = [publish_run(value) for value in (1, 2, 3)]
    assert take_build_lock(runs.connection, 0)
    setup = runs.start("noop")
    assert setup.warehouse is warehouse
    assert warehouse.rollback(expected=(c, b)) == b
    records.finish_run(runs.connection, setup.run_id, "passed", None)
    orphan = str(uuid.uuid4())
    build(warehouse, orphan, 99, "fct")
    d = publish_run(4)
    assert warehouse.rollback_target() == (d, b)
    assert [run.run_id for run in replay_publications(runs.connection)] == [d, b, a]
    assert not warehouse._driver(OWNER_VARIABLE).dataset_exists(run_schema(orphan))
    assert runs.connection.execute(
        "select name,status from run_step where run_id=%s "
        "and name in ('publish','retention') order by id",
        (d,),
    ).fetchall() == [("publish", "passed"), ("retention", "passed")]
