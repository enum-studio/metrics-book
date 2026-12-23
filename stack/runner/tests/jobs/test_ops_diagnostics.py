import json
import shutil
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from jobs_support import (
    Runs,
    confirmed_run,
    declare_sample_source,
    lose_locks,
    served_net_sales,
    served_run,
    set_net_sales,
    steps,
)
from psycopg.conninfo import make_conninfo
from psycopg.sql import SQL, Identifier
from psycopg.types.json import Jsonb
from rollback_support import three_runs
from runner_support import GIT_SHA, StubWarehouse
from testkit.postgres import Database
from warehouses.warehouses_support import warehouse_url

from metrics_book_runner import records
from metrics_book_runner.artifacts import read_run_manifest
from metrics_book_runner.cli import take_and_run
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.jobs import ops_explain, publish, transform
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import Warehouse, WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse, run_schema


@pytest.fixture(autouse=True)
def diagnostic_logins(database: Database, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "WAREHOUSE_READER_DATABASE_URL", warehouse_url(database, "warehouse_reader")
    )
    monkeypatch.setenv(
        "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
        warehouse_url(database, "warehouse_diagnostics"),
    )


def published(runs: Runs) -> str:
    assert take_build_lock(runs.connection, 0)
    context = runs.start("chain")
    transform.run(context)
    publish.run(context)
    records.finish_run(runs.connection, context.run_id, "passed", None)
    return context.run_id


def enqueue(database: Database, job: str, args: dict[str, object]) -> str:
    request_id = str(uuid4())
    with psycopg.connect(database.url("api_rw")) as connection:
        connection.execute(
            "insert into job_request (id, job, args, requested_by, trigger) "
            "values (%s, %s, %s, 'diagnostics_test', %s)",
            (request_id, job, Jsonb(args), "bench" if job == "bench" else "manual"),
        )
    return request_id


def result(run_id: str) -> dict[str, object]:
    reports = [step for step in steps(run_id) if step.name == "result"]
    assert len(reports) == 1
    assert reports[0].kind == "ops"
    assert reports[0].status == "passed"
    assert reports[0].log_tail is None
    report = reports[0].detail["result"]
    assert report["git_sha"] == GIT_SHA
    assert datetime.fromisoformat(report["as_of"]).tzinfo is not None
    assert len(json.dumps(report).encode()) <= 1_048_576
    return report


@pytest.mark.usefixtures("built_runs")
def test_queued_explain_records_a_real_plan_for_its_run(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    served = served_run(warehouse)
    # Serving setup is normally done at deployment, before queued diagnostics.
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "metadata": {"project_name": "fixture"},
                "nodes": {
                    "model.fixture.fct_orders": {
                        "resource_type": "model",
                        "package_name": "fixture",
                        "fqn": ["fixture", "marts", "fct_orders"],
                        "config": {"materialized": "table"},
                        "alias": "fct_orders",
                        "columns": {
                            "order_id": {"name": "order_id", "data_type": "varchar"},
                            "net_sales_excl_vat_eur": {
                                "name": "net_sales_excl_vat_eur",
                                "data_type": "decimal(18,4)",
                            },
                        },
                    }
                },
            }
        )
    )
    warehouse.prepare_serving(manifest, tmp_path / "serving")
    query_id = str(uuid4())
    with psycopg.connect(database.url("api_rw")) as connection:
        connection.execute(
            "insert into query_execution (request_id, sql, git_sha) values (%s,%s,%s)",
            (query_id, "select * from marts.fct_orders", GIT_SHA),
        )
    lose_locks(runs.start("noop"))
    for target, dataset in (
        (f"query:{query_id}", "orders"),
        ("model:model.runner_fixture.stg_orders", None),
    ):
        args: dict[str, object] = {"target": target}
        if dataset is not None:
            args["dataset"] = dataset
        request_id = enqueue(database, "ops_explain", args)
        assert take_and_run(runs.connection, runs.project, GIT_SHA)
        row = runs.connection.execute(
            "select r.id::text, r.status, r.error, j.completed_at from job_request j "
            "join run r on r.id=j.run_id where j.id=%s",
            (request_id,),
        ).fetchone()
        assert row is not None and row[1] == "passed", row
        assert row[3] is not None
        report = result(row[0])
        (item,) = report["items"]
        assert item["kind"] == "plan"
        values = item["values"]
        assert values["target"] == target
        assert values["format"] in {"text", "json"}
        assert len(values["plan"].encode()) <= 262_144
        assert "select" in values["compiled_sql"].lower()
        if dataset is not None:
            assert values["compiled_sql"] == "select * from marts.fct_orders"
        assert len(values["plan"]) > 40
        assert values["repo_path"] == (
            None if dataset else "transform/models/staging/stg_orders.sql"
        )
        assert served_run(warehouse) == served
        assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
        assert all(step.log_tail is None for step in steps(row[0]))

    query_id = str(uuid4())
    with psycopg.connect(database.url("api_rw")) as connection:
        connection.execute(
            "insert into query_execution (sql,request_id,git_sha) values (%s,%s,%s)",
            (
                "select private_diagnostic_marker from marts.fct_orders",
                query_id,
                GIT_SHA,
            ),
        )
    request_id = enqueue(
        database,
        "ops_explain",
        {
            "target": f"query:{query_id}",
            "dataset": "orders",
        },
    )
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    row = runs.connection.execute(
        "select r.status,r.error,r.id::text from job_request j "
        "join run r on r.id=j.run_id "
        "where j.id=%s",
        (request_id,),
    ).fetchone()
    assert row is not None
    assert row[:2] == ("failed", "DiagnosticsError: diagnostics_failed")
    assert "private_diagnostic_marker" not in json.dumps(
        [row[1], [(step.log_tail, step.detail) for step in steps(row[2])]]
    )
    assert not any(step.name == "result" for step in steps(row[2]))
    captured = capsys.readouterr()
    assert "private_diagnostic_marker" not in captured.out + captured.err

    request_id = enqueue(
        database,
        "ops_explain",
        {
            "target": "model:model.runner_fixture.stg_orders",
        },
    )
    assert take_and_run(runs.connection, runs.project, "a" * 40)
    row = runs.connection.execute(
        "select r.status,r.error,r.id::text from job_request j "
        "join run r on r.id=j.run_id "
        "where j.id=%s",
        (request_id,),
    ).fetchone()
    assert row is not None
    assert row[:2] == ("failed", "DiagnosticsError: diagnostics_manifest")
    assert served_run(warehouse) == served


class UntouchedWarehouse(StubWarehouse):
    def bind_run(self, connection: records.Connection, run_id: str) -> None:
        pytest.fail("refused evidence must never touch the warehouse")


@pytest.mark.parametrize("evidence", ["missing", "expired", "future", "malformed"])
def test_query_evidence_refuses_before_loading_the_warehouse(
    context: JobContext, database: Database, evidence: str
) -> None:
    query_id = "not-a-uuid" if evidence == "malformed" else str(uuid4())
    if evidence in {"expired", "future"}:
        with psycopg.connect(database.url("migrator")) as connection:
            connection.execute(
                "insert into query_execution (request_id,sql,git_sha,at) "
                "values (%s,%s,%s,now() + %s::interval)",
                (
                    query_id,
                    "select 1",
                    GIT_SHA,
                    "-31 days" if evidence == "expired" else "1 day",
                ),
            )
    context._warehouse = UntouchedWarehouse()
    context.args = {"target": f"query:{query_id}", "dataset": "orders"}
    with pytest.raises(ops_explain.DiagnosticsError, match=r"^diagnostics_query$"):
        ops_explain.run(context)
    assert steps(context.run_id) == []


@pytest.mark.parametrize("dataset", [None, "", 17])
def test_query_requires_the_api_selected_dataset(
    context: JobContext, database: Database, dataset: object
) -> None:
    query_id = str(uuid4())
    with psycopg.connect(database.url("api_rw")) as connection:
        connection.execute(
            "insert into query_execution (request_id,sql,git_sha) values (%s,%s,%s)",
            (query_id, "select 1", GIT_SHA),
        )
    context._warehouse = UntouchedWarehouse()
    context.args = {"target": f"query:{query_id}", "dataset": dataset}
    with pytest.raises(ops_explain.DiagnosticsError, match=r"^diagnostics_query$"):
        ops_explain.run(context)
    assert steps(context.run_id) == []


@pytest.mark.parametrize("job_project", ["postgres"], indirect=True)
def test_explain_plan_over_256_kib_refuses(runs: Runs, database: Database) -> None:
    # The folded filter constant expands PostgreSQL's JSON plan beyond the cap.
    (runs.project.root / "transform/models/staging/stg_long_plan.sql").write_text(
        "select * from {{ ref('stg_orders') }} where order_id = '{{ \"é\" * 50000 }}'"
    )
    published(runs)
    query_id = str(uuid4())
    with psycopg.connect(database.url("api_rw")) as connection:
        connection.execute(
            "insert into query_execution (request_id,sql,git_sha) values (%s,%s,%s)",
            (
                query_id,
                "select * from marts.fct_orders where order_id = repeat('é', 50000)",
                GIT_SHA,
            ),
        )
    targets: tuple[dict[str, object], ...] = (
        {"target": f"query:{query_id}", "dataset": "orders"},
        {"target": "model:model.runner_fixture.stg_long_plan"},
    )
    for args in targets:
        request_id = enqueue(database, "ops_explain", args)
        assert take_and_run(runs.connection, runs.project, GIT_SHA)
        row = runs.connection.execute(
            "select r.status,r.error,r.id::text from job_request j "
            "join run r on r.id=j.run_id where j.id=%s",
            (request_id,),
        ).fetchone()
        assert row is not None
        assert row[:2] == ("failed", "DiagnosticsError: diagnostics_plan_size")
        assert steps(row[2]) == []


@pytest.mark.usefixtures("rollback_runs")
def test_rollback_result_names_the_run_actually_served(
    runs: Runs, warehouse: Warehouse, database: Database
) -> None:
    _, first, _ = three_runs(runs)
    request_id = enqueue(
        database, "rollback", {"expected_run_id": confirmed_run(runs.connection)}
    )
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    row = runs.connection.execute(
        "select run_id::text from job_request where id=%s",
        (request_id,),
    ).fetchone()
    assert row is not None
    (item,) = result(row[0])["items"]
    assert item["values"] == {"run_id": first, "outcome": "served"}
    assert served_run(warehouse) == first
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]


def test_missing_saved_manifest_never_compiles_request_text(
    context: JobContext, tmp_path: Path
) -> None:
    marker = tmp_path / "must_not_exist"
    context._warehouse = UntouchedWarehouse()
    context.args = {
        "target": f"model:model.fixture.test; touch {marker}",
        "sql": "select 1",
        "path": "models/test.sql",
    }
    with pytest.raises(ops_explain.DiagnosticsError, match=r"^diagnostics_manifest$"):
        ops_explain.run(context)
    assert steps(context.run_id) == []
    assert not marker.exists()


@pytest.mark.usefixtures("built_runs")
def test_disk_records_every_measured_part(runs: Runs, warehouse: Warehouse) -> None:
    from metrics_book_runner.jobs import ops_disk

    served_run(warehouse)
    assert take_build_lock(runs.connection, 0)
    context = runs.start("ops_disk")
    expected = warehouse.storage().parts
    ops_disk.run(context)
    items = result(context.run_id)["items"]
    assert sorted(
        (item["values"]["part_kind"], item["name"], item["values"]["bytes"])
        for item in items
    ) == sorted((part.kind, part.name, part.bytes) for part in expected)
    assert all(
        datetime.fromisoformat(item["values"]["observed_at"]).tzinfo for item in items
    )
    lose_locks(context)
    with pytest.raises(LockLost):
        ops_disk.run(context)


def queued(
    runs: Runs, database: Database, job: str = "rollback"
) -> tuple[str, str, str | None]:
    request_id = enqueue(
        database,
        job,
        {"expected_run_id": confirmed_run(runs.connection)}
        if job == "rollback"
        else {},
    )
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    with psycopg.connect(database.url("jobs_rw")) as connection:
        row = connection.execute(
            "select r.id::text,r.status,r.error from job_request j "
            "join run r on r.id=j.run_id where j.id=%s",
            (request_id,),
        ).fetchone()
    assert row is not None
    return str(row[0]), str(row[1]), row[2]


def refuse_outcome(database: Database, enabled: bool) -> None:
    with psycopg.connect(database.url("migrator")) as connection:
        if enabled:
            connection.execute(
                "create function refuse_rollback_record() returns trigger "
                "language plpgsql as $$ begin if new.kind='rollback' then "
                "raise exception 'private warehouse detail'; end if; return new; end $$"
            )
            connection.execute(
                "create trigger refuse_rollback_record before insert on "
                "run_step for each row execute function refuse_rollback_record()"
            )
        else:
            connection.execute("drop trigger refuse_rollback_record on run_step")
            connection.execute("drop function refuse_rollback_record()")


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rollback_refusals_preserve_current(
    runs: Runs, warehouse: Warehouse, database: Database
) -> None:
    _, _, current = three_runs(runs)
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute(
            "create function lose_rollback_locks() returns trigger language plpgsql "
            "as $$ begin if new.name='rollback_target' then "
            "perform pg_advisory_unlock_all(); end if; return new; end $$"
        )
        connection.execute(
            "create trigger lose_rollback_locks after insert on run_step "
            "for each row execute function lose_rollback_locks()"
        )
    try:
        run_id, status, error = queued(runs, database)
        assert status == "failed" and error is not None
        # The publish intent is recorded before the switch (migration 0100),
        # so the first lock check after rollback_target is publish_intent's.
        assert "before step publish_intent" in error
        assert served_run(warehouse) == current
        with psycopg.connect(database.url("migrator")) as connection:
            written = connection.execute(
                "select (select count(*) from publish_intent where requested_by=%s),"
                "(select count(*) from run_step where run_id=%s and kind='rollback')",
                (run_id, run_id),
            ).fetchone()
        assert written == (0, 0)
    finally:
        with psycopg.connect(database.url("migrator")) as connection:
            connection.execute("drop trigger lose_rollback_locks on run_step")
            connection.execute("drop function lose_rollback_locks()")


@pytest.mark.parametrize("fault", ["outcome_write", "session_lost"])
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rollback_retry_does_not_switch_twice(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    fault: str,
) -> None:
    _, target, _ = three_runs(runs)
    original = type(warehouse).rollback
    if fault == "outcome_write":
        refuse_outcome(database, True)
    else:

        def kill_after_switch(
            self: Warehouse, *, expected: tuple[str, str] | None = None
        ) -> str:
            served = original(self, expected=expected)
            with psycopg.connect(database.url("jobs_rw"), autocommit=True) as killer:
                killer.execute(
                    "select pg_terminate_backend(%s)",
                    (runs.connection.info.backend_pid,),
                )
            return served

        monkeypatch.setattr(type(warehouse), "rollback", kill_after_switch)
    try:
        first_run, status, _ = queued(runs, database)
        assert status in {"failed", "running"}
        assert served_run(warehouse) == target
    finally:
        if fault == "outcome_write":
            refuse_outcome(database, False)
        else:
            monkeypatch.setattr(type(warehouse), "rollback", original)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
        recovered = Runs(worker, runs.project, warehouse)
        if fault == "session_lost":
            assert queued(recovered, database, "ops_disk")[1] == "passed"
        with psycopg.connect(database.url("jobs_rw")) as connection:
            error = connection.execute(
                "select error from run where id=%s", (first_run,)
            ).fetchone()[0]
        assert "switch may have landed" in error
        run_id, status, error = queued(recovered, database)
        assert status == "passed", error
        (item,) = result(run_id)["items"]
        assert item["values"] == {"run_id": target, "outcome": "already_served"}
        assert served_run(warehouse) == target
        assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]


@pytest.mark.usefixtures("rollback_runs")
def test_rollback_conflict_after_target_read_refuses(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first, _, _ = three_runs(runs)
    # A run publishes again only under its own manifest; another is refused.
    setup = runs.start("noop")
    manifest = read_run_manifest(setup, first)
    records.finish_run(runs.connection, setup.run_id, "passed", None)
    original = type(warehouse).rollback

    def changed_current(
        self: Warehouse, *, expected: tuple[str, str] | None = None
    ) -> str:
        self.publish(first, export_models=(), manifest=manifest)
        return original(self, expected=expected)

    monkeypatch.setattr(type(warehouse), "rollback", changed_current)
    _, status, error = queued(runs, database)
    assert (status, error) == ("failed", "RollbackError: rollback_conflict")
    assert served_run(warehouse) == first


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rollback_warehouse_error_after_switch_started_is_uncertain(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, target, _ = three_runs(runs)
    switch = type(warehouse).rollback

    def fail_after_switch(
        self: Warehouse, *, expected: tuple[str, str] | None = None
    ) -> str:
        switch(self, expected=expected)
        raise WarehouseError("rollback_failed")

    monkeypatch.setattr(type(warehouse), "rollback", fail_after_switch)
    _, status, error = queued(runs, database)
    assert (status, error) == (
        "failed",
        "RollbackError: rollback_switch_uncertain: switch may have landed",
    )
    # One that failed before the switch says rollback_failed (rollback_test.py).
    assert served_run(warehouse) == target


@pytest.mark.usefixtures("rollback_runs")
def test_rollback_refuses_empty_target(
    runs: Runs, warehouse: Warehouse, database: Database
) -> None:
    _, target, current = three_runs(runs)
    if isinstance(warehouse, DuckdbWarehouse):
        for entry in (warehouse.marts / target).iterdir():
            # A generation holds a folder per mart now, files within.
            if entry.is_dir():
                shutil.rmtree(entry)
            else:
                entry.unlink()
    else:
        assert isinstance(warehouse, PostgresWarehouse)
        with psycopg.connect(warehouse.url) as connection:
            connection.execute(
                SQL("drop schema {} cascade").format(Identifier(run_schema(target)))
            )
    _, status, error = queued(runs, database)
    assert (status, error) == ("failed", "RollbackError: rollback_empty_target")
    assert served_run(warehouse) == current
    assert served_net_sales(warehouse) == [Decimal(2), Decimal(2)]


def test_join_plan_never_contains_raw_email(
    runs: Runs, warehouse: Warehouse, database: Database
) -> None:
    if isinstance(warehouse, DuckdbWarehouse):
        import duckdb

        connection = duckdb.connect(str(warehouse.build_path))
    else:
        assert isinstance(warehouse, PostgresWarehouse)
        connection = psycopg.connect(warehouse.url)
    with connection:
        connection.execute("create schema probe_raw")
        connection.execute(
            "create table probe_raw.customers as "
            "select 'canary-zeta@example.test' as email, "
            "1 as id union all select 'canary-alpha@example.test', 2"
        )
    (runs.project.root / "transform/models/staging/int_customer_ids.sql").write_text(
        "select c.id from probe_raw.customers as c "
        "inner join probe_raw.customers as d on c.email = d.email"
    )
    published(runs)
    request_id = enqueue(
        database,
        "ops_explain",
        {
            "target": "model:model.runner_fixture.int_customer_ids",
        },
    )
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    run_id = runs.connection.execute(
        "select run_id::text from job_request where id=%s", (request_id,)
    ).fetchone()[0]
    (item,) = result(run_id)["items"]
    assert "canary-alpha@example.test" not in json.dumps(item)
    assert "canary-zeta@example.test" not in json.dumps(item)
    assert "Actual Rows" not in item["values"]["plan"]
    assert "Total Time" not in item["values"]["plan"]


@pytest.mark.parametrize(
    "args,code",
    [
        ({}, "diagnostics_target"),
        ({"target": "model.runner_fixture.stg_orders"}, "diagnostics_target"),
        (
            {
                "target": "query:AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
                "dataset": "orders",
            },
            "diagnostics_query",
        ),
    ],
)
def test_direct_explain_refuses_noncanonical_targets(
    context: JobContext, database: Database, args: dict[str, object], code: str
) -> None:
    if str(args.get("target", "")).startswith("query:"):
        with psycopg.connect(database.url("api_rw")) as connection:
            connection.execute(
                "insert into query_execution (request_id,sql,git_sha) "
                "values (%s,%s,%s)",
                ("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "select 1", GIT_SHA),
            )
    context.args, context._warehouse = args, UntouchedWarehouse()
    with pytest.raises(ops_explain.DiagnosticsError) as refusal:
        ops_explain.run(context)
    assert str(refusal.value) == code


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("rollback_runs")
def test_publish_after_interrupted_rollback_drops_rolled_away_run(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, target, rolled_away = three_runs(runs)
    assert isinstance(warehouse, DuckdbWarehouse)
    original = DuckdbWarehouse._retention

    def interrupted(self: DuckdbWarehouse, kept: set[str]) -> None:
        raise OSError("test retention write interrupted")

    monkeypatch.setattr(DuckdbWarehouse, "_retention", interrupted)
    assert queued(runs, database)[1] == "failed"
    assert served_run(warehouse) == target
    monkeypatch.setattr(DuckdbWarehouse, "_retention", original)
    set_net_sales(runs.project, "4")
    published(runs)
    assert rolled_away not in warehouse._served()
    assert queued(runs, database)[1] == "passed"
    assert served_run(warehouse) == target


def observe_switches(
    warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
) -> list[str]:
    switches: list[str] = []
    if isinstance(warehouse, DuckdbWarehouse):
        original_activate = DuckdbWarehouse._activate

        def activate(
            self: DuckdbWarehouse, run_id: str, path: Path | None = None
        ) -> None:
            original_activate(self, run_id, path=path)
            switches.append(run_id)

        monkeypatch.setattr(DuckdbWarehouse, "_activate", activate)
    else:
        from metrics_book_runner.warehouses import postgres

        original_serve = postgres.serve

        def serve(
            connection: psycopg.Connection,
            schema: str,
            *,
            reader: Identifier = postgres.READER,
            empty: bool = False,
            marts: tuple[str, ...] | None = None,
        ) -> None:
            switches.append(schema)
            original_serve(connection, schema, reader=reader, empty=empty, marts=marts)

        monkeypatch.setattr(postgres, "serve", serve)
    return switches


@pytest.mark.parametrize("intervening", ["bench", "publish"])
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rollback_intent_survives_only_a_benchmark_publish(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    intervening: str,
) -> None:
    _, target, _ = three_runs(runs)
    refuse_outcome(database, True)
    try:
        assert queued(runs, database)[1] == "failed"
    finally:
        refuse_outcome(database, False)
    if intervening == "bench":
        declare_sample_source(runs.project.root)
        request_id = enqueue(database, "bench", {"scale": 0.05})
        assert take_and_run(runs.connection, runs.project, GIT_SHA)
        row = runs.connection.execute(
            "select r.id::text,r.status,r.error,r.trigger from job_request j "
            "join run r on r.id=j.run_id where j.id=%s",
            (request_id,),
        ).fetchone()
        assert row is not None and row[1] == "passed" and row[3] == "bench", row
        assert any(step.kind == "publish" for step in steps(row[0]))
    else:
        set_net_sales(runs.project, "4")
        published(runs)
    switches = observe_switches(warehouse, monkeypatch)
    run_id, status, error = queued(runs, database)
    assert status == "passed", error
    (item,) = result(run_id)["items"]
    assert item["values"] == {
        "run_id": target,
        "outcome": "already_served" if intervening == "bench" else "served",
    }
    assert served_run(warehouse) == target
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
    assert len(switches) == (0 if intervening == "bench" else 1)


@pytest.mark.parametrize("when", ["before", "after"])
@pytest.mark.usefixtures("rollback_runs")
def test_rollback_lock_loss_at_warehouse_boundary(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    when: str,
) -> None:
    _, target, current = three_runs(runs)
    original = type(warehouse).rollback
    switches = observe_switches(warehouse, monkeypatch)

    def lose_at_boundary(
        self: Warehouse, *, expected: tuple[str, str] | None = None
    ) -> str:
        if when == "before":
            runs.connection.execute("select pg_advisory_unlock_all()")
        served = original(self, expected=expected)
        if when == "after":
            runs.connection.execute("select pg_advisory_unlock_all()")
        return served

    with monkeypatch.context() as fault:
        fault.setattr(type(warehouse), "rollback", lose_at_boundary)
        _, status, error = queued(runs, database)
    assert status == "failed"
    if when == "before":
        assert error == "RollbackError: rollback_locks"
        assert served_run(warehouse) == current
        assert switches == []
    else:
        assert (
            error == "RollbackError: rollback_switch_uncertain: switch may have landed"
        )
        assert served_run(warehouse) == target
        assert len(switches) == 1
        run_id, status, error = queued(runs, database)
        assert status == "passed", error
        assert result(run_id)["items"][0]["values"] == {
            "run_id": target,
            "outcome": "already_served",
        }
        assert served_run(warehouse) == target
        assert len(switches) == 1


@pytest.mark.parametrize("job_project", ["postgres"], indirect=True)
@pytest.mark.usefixtures("rollback_runs")
def test_owner_login_failure_never_claims_a_switch_started(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, _, current = three_runs(runs)
    assert isinstance(warehouse, PostgresWarehouse)
    monkeypatch.setenv(
        "WAREHOUSE_DATABASE_URL",
        make_conninfo(warehouse.url, password="invalid_test_login"),
    )
    run_id, status, error = queued(runs, database)
    assert (status, error) == ("failed", "RollbackError: rollback_failed")
    assert not any(step.name == "rollback_target" for step in steps(run_id))
    assert served_run(warehouse) == current


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_corrupt_rollback_intent_has_a_fixed_pre_switch_refusal(
    runs: Runs, warehouse: Warehouse, database: Database
) -> None:
    _, _, current = three_runs(runs)
    assert take_build_lock(runs.connection, 0)
    context = runs.start("rollback")
    context.record_step(
        "rollback_target",
        "ops",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
        detail={},
    )
    records.finish_run(runs.connection, context.run_id, "failed", "test corrupt intent")
    _, status, error = queued(runs, database)
    assert (status, error) == ("failed", "RollbackError: rollback_intent")
    assert served_run(warehouse) == current


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_stored_plan_never_contains_statistics_values(
    runs: Runs,
    warehouse: Warehouse,
    database: Database,
    tmp_path: Path,
) -> None:
    import duckdb

    assert isinstance(warehouse, DuckdbWarehouse)
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create schema probe_raw")
        connection.execute(
            "create table probe_raw.employees as select i as id, "
            "700123 + i % 5000 as salary_cents, 987654 as pin from range(20000) t(i)"
        )
    queries = {
        "order": "select id from probe_raw.employees order by salary_cents",
        "group": "select max(id) as id from probe_raw.employees group by pin",
    }
    root = runs.project.root / "transform/models"
    for shape, sql in queries.items():
        (root / f"staging/int_employee_ids_{shape}.sql").write_text(sql)
    (root / "marts/fct_pay.sql").write_text("select * from probe_raw.employees")
    published(runs)
    manifest = tmp_path / "pay_manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "metadata": {"project_name": "fixture"},
                "nodes": {
                    "model.fixture.fct_pay": {
                        "resource_type": "model",
                        "package_name": "fixture",
                        "fqn": ["fixture", "marts", "fct_pay"],
                        "config": {"materialized": "table"},
                        "alias": "fct_pay",
                        "columns": {
                            name: {"name": name, "data_type": "bigint"}
                            for name in ("id", "salary_cents", "pin")
                        },
                    }
                },
            }
        )
    )
    warehouse.prepare_serving(manifest, tmp_path / "serving")
    for shape in queries:
        query_id = str(uuid4())
        with psycopg.connect(database.url("api_rw")) as connection:
            connection.execute(
                "insert into query_execution(request_id,sql,git_sha) values (%s,%s,%s)",
                (
                    query_id,
                    "select id from marts.fct_pay order by salary_cents"
                    if shape == "order"
                    else "select max(id) as id from marts.fct_pay group by pin",
                    GIT_SHA,
                ),
            )
        targets: tuple[dict[str, object], ...] = (
            {"target": f"query:{query_id}", "dataset": "pay"},
            {"target": f"model:model.runner_fixture.int_employee_ids_{shape}"},
        )
        for args in targets:
            request_id = enqueue(database, "ops_explain", args)
            assert take_and_run(runs.connection, runs.project, GIT_SHA)
            run_id = runs.connection.execute(
                "select run_id::text from job_request where id=%s",
                (request_id,),
            ).fetchone()[0]
            item = result(run_id)["items"][0]
            assert "700123" not in json.dumps(item)
            assert "987654" not in json.dumps(item)
