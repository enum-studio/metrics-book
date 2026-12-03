from datetime import UTC, datetime

import psycopg
import pytest
import snowflake.connector
from bigquery_support import CONFIG, EmulatedWarehouse, build, manifest
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client
from snowflake_support import PublishingWarehouse, built
from snowflake_support import fakesnow as fakesnow
from snowflake_support import serving as serving
from testkit.postgres import Database
from warehouses_support import recorded_run

from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE
from metrics_book_runner.warehouses.run_schemas import replay_publications, run_schema


@pytest.mark.parametrize("provider", ["bigquery", "snowflake"])
def test_reconcile_missing_marker_source_cannot_create_a_rollback_target(
    context: JobContext, request: pytest.FixtureRequest, provider: str
) -> None:
    if provider == "bigquery":
        client: Client = request.getfixturevalue("emulator")
        warehouse = EmulatedWarehouse(CONFIG, client)
    else:
        warehouse = request.getfixturevalue("serving")
        assert isinstance(warehouse, PublishingWarehouse)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    old, missing, later = recorded_run(context), context.run_id, recorded_run(context)

    def make(run: str, value: int) -> None:
        if isinstance(warehouse, EmulatedWarehouse):
            build(warehouse, run, value, "fct")
        else:
            built(warehouse, value, run=run, names=("FCT",))

    make(old, 1)
    publish_built(context, old, empty=False, manifest=manifest("fct"))
    make(missing, 2)
    context.record_step(
        "dbt build",
        "dbt_build",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
    )
    if isinstance(warehouse, EmulatedWarehouse):
        warehouse.publish(missing, export_models=(), manifest=manifest("fct"))
        warehouse._driver(OWNER_VARIABLE).delete_dataset(run_schema(missing))
    else:
        # Fakesnow's metadata queries bind broken views. Keep the served view
        # readable so this case proves reconcile's source check independently
        # of the stand-in's inability to swap a schema containing broken views.
        warehouse.driver.execute(
            "create or replace view MARTS._MB_SERVED_RUN as select %s as RUN_ID",
            (missing,),
        )
        warehouse.driver.execute(
            "drop schema IDENTIFIER(%s) cascade", (run_schema(missing).upper(),)
        )
    make(later, 3)
    publish_built(context, later, empty=False, manifest=manifest("fct"))
    history = replay_publications(context.connection)
    assert [run.run_id for run in history] == [later, missing, old]
    assert history[1].marts == ()
    assert warehouse.rollback_target() == (later, old)
    assert warehouse.rollback(expected=(later, old)) == old


def test_snowflake_stale_swap_cannot_report_success_or_poison_reconcile(
    serving: PublishingWarehouse,
    context: JobContext,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    old = built(serving, 1, names=("FCT",))
    publish_built(context, old, empty=False, manifest=manifest("fct"))
    stale_run = built(serving, 2, run=context.run_id, names=("FCT",))
    context.record_step(
        "dbt build",
        "dbt_build",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
    )
    swap = serving.driver.swap_schemas
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        next_holder = PublishingWarehouse(serving.driver.connection)
        next_run = records.start_run(
            connection, job="noop", trigger="manual", git_sha=context.git_sha
        )
        next_context = JobContext(
            connection=connection,
            run_id=next_run,
            project=context.project,
            warehouse=next_holder,
            git_sha=context.git_sha,
            args={},
            secret_values=(),
        )
        next_holder.context = next_context
        assert next_context.warehouse is next_holder
        built(next_holder, 3, run=next_run, names=("FCT",))

        def stale_swap(a: str, b: str) -> None:
            context.connection.execute("select pg_advisory_unlock_all()")
            assert take_build_lock(connection, 0)
            publish_built(next_context, next_run, empty=False, manifest=manifest("fct"))
            swap(a, b)

        monkeypatch.setattr(serving.driver, "swap_schemas", stale_swap)
        with pytest.raises(
            snowflake.connector.ProgrammingError, match="Swap staging schema is missing"
        ):
            serving.publish(stale_run, export_models=(), manifest=manifest("fct"))
        assert next_holder.current_run() == next_run
        assert not next_holder.driver.execute(
            "select schema_name from information_schema.schemata where schema_name=%s",
            (run_schema(stale_run).upper(),),
        )
        later = built(next_holder, 4, names=("FCT",))
        publish_built(next_context, later, empty=False, manifest=manifest("fct"))
        assert next_holder.rollback_target() == (later, next_run)
        assert [run.run_id for run in replay_publications(connection)] == [
            later,
            next_run,
            old,
        ]
