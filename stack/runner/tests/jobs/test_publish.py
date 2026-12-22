import hashlib
import json
from decimal import Decimal
from pathlib import Path

import duckdb
import pytest
from jobs_support import (
    Runs,
    lose_locks,
    served_net_sales,
    served_run,
    set_net_sales,
    steps,
)
from psycopg.types.json import Jsonb
from testkit.postgres import Database
from warehouses.lake_support import attach
from warehouses.warehouses_support import served_path

from metrics_book.project import Project
from metrics_book_runner.artifacts import ArtifactError
from metrics_book_runner.cli import execute
from metrics_book_runner.context import LockLost, StepFailed
from metrics_book_runner.disk_floor import floor_refusal
from metrics_book_runner.jobs import publish, rollback, transform
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    SwitchOutcomeUnknownError,
    Warehouse,
    WarehouseError,
    WarehouseRefusal,
)
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse, copy_refusal


def test_a_view_in_the_marts_folder_is_not_served_as_a_mart(
    runs: Runs, warehouse: Warehouse
) -> None:
    (runs.project.root / "transform/models/marts/helper_view.sql").write_text(
        "{{ config(materialized='view') }} select 1 as id"
    )
    if warehouse.type != "duckdb":
        # On postgres a view is no mart and needs no files.
        for _ in range(2):
            run_id = build_and_publish(runs)
            assert served_run(warehouse) == run_id
        return
    # A mart on duckdb is a table of the lake; publish refuses a DuckLake view.
    with pytest.raises(WarehouseRefusal) as refused:
        build_and_publish(runs)
    assert refused.value.code == "publish.lake_refused"
    assert refused.value.value == "view"
    assert warehouse.current_run() is None


# Postgres publish(empty=True) is proven by
# publish_security_test.py::test_postgres_explicit_empty_publish_and_rollback_guard.
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("package_path", ["vendor/dependencies"])
def test_empty_publish_ignores_the_configured_packages_directory(
    job_project: Project, warehouse: Warehouse, package_path: str
) -> None:
    import yaml
    from prune_security_test import empty_project

    config_path = job_project.root / "transform/dbt_project.yml"
    config = yaml.safe_load(config_path.read_text())
    config["packages-install-path"] = package_path
    config_path.write_text(yaml.safe_dump(config))
    directory = job_project.root / "transform" / package_path
    directory.mkdir(parents=True)
    (directory / "dependency.sql").write_text("select 1")
    empty_project(job_project)
    result = execute(job_project, "chain", trigger="manual", arguments={})
    assert result.status == "passed", result.error
    assert served_run(warehouse) == result.run_id


@pytest.fixture(autouse=True)
def without_paid_embeddings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)


@pytest.mark.parametrize(
    ("job_project", "case"),
    [
        (kind, case)
        for kind in ("duckdb", "postgres")
        for case in (
            "missing",
            "corrupt",
            "invalid_model",
            "invalid_enabled",
            "models_without_marts",
            "empty_with_marts",
        )
        # On duckdb a lake table the manifest does not name is ignored (the
        # accepted deviation, proved by the two tests below), so a project with
        # no marts over a lake that still holds one has nothing to refuse.
        if (kind == "duckdb" and case != "empty_with_marts")
        or (
            kind == "postgres"
            and case in {"missing", "models_without_marts", "empty_with_marts"}
        )
    ],
    indirect=["job_project"],
)
@pytest.mark.usefixtures("built_runs")
def test_publish_requires_manifest_and_matching_marts(runs: Runs, case: str) -> None:
    previous = served_run(runs.warehouse)
    context = runs.start("chain")
    if case == "empty_with_marts":
        for directory in ("models", "tests"):
            for path in (runs.project.root / "transform" / directory).rglob("*"):
                if path.is_file():
                    path.unlink()
    transform.run(context)
    from urllib.parse import urlsplit

    import psycopg
    from psycopg.sql import SQL, Identifier

    from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
    from metrics_book_runner.warehouses.postgres import PostgresWarehouse, run_schema

    warehouse = context.warehouse
    if case in {"missing", "corrupt", "invalid_model", "invalid_enabled"}:
        bundle = (
            Path(urlsplit(context.build_artifacts_uri).path) / f"{context.run_id}.json"
        )
        if case == "missing":
            bundle.unlink()
        elif case == "corrupt":
            bundle.write_text("{}")
        else:
            document = json.loads(bundle.read_text())
            model = next(iter(document["manifest"]["nodes"].values()))
            if case == "invalid_model":
                model["resource_type"] = "source"
            else:
                model["config"]["enabled"] = 0
            bundle.write_text(json.dumps(document))
            context.connection.execute(
                "update run_step set detail = detail || %s "
                "where run_id = %s and kind = 'dbt_build'",
                (
                    Jsonb(
                        {
                            "artifact_sha256": hashlib.sha256(
                                bundle.read_bytes()
                            ).hexdigest()
                        }
                    ),
                    context.run_id,
                ),
            )
        expected = ArtifactError
    else:
        if isinstance(warehouse, DuckdbWarehouse):
            # The lake is the build's output: a mart the manifest names that the
            # build left out, and a table of marts the manifest does not name.
            with attach(warehouse) as lake_connection:
                lake_connection.execute("drop table lake.marts.fct_orders")
        else:
            assert isinstance(warehouse, PostgresWarehouse)
            with psycopg.connect(warehouse.url) as connection:
                schema = Identifier(run_schema(context.run_id))
                if case == "models_without_marts":
                    connection.execute(SQL("DROP SCHEMA {} CASCADE").format(schema))
                else:
                    connection.execute(SQL("CREATE SCHEMA {}").format(schema))
                    connection.execute(
                        SQL("CREATE TABLE {}.unexpected(id integer)").format(schema)
                    )
        from metrics_book_runner.warehouses import WarehouseError

        expected = WarehouseError
    with pytest.raises(expected):
        publish.run(context)
    assert served_run(warehouse) == previous
    assert not any(step.kind == "publish" for step in steps(context.run_id))


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_lake_table_the_manifest_does_not_name_is_not_served(
    runs: Runs, warehouse: Warehouse
) -> None:
    # NOTE: the spec (D4 3.3) says the lake's mart tables are exactly the manifest's
    # marts; publish ignores a table the manifest does not name, so a mart removed
    # from the project does not wedge every later publish.
    served_run(runs.warehouse)
    context = runs.start("chain")
    transform.run(context)
    with attach(context.warehouse) as lake_connection:  # type: ignore[arg-type]
        lake_connection.execute("create table lake.marts.unexpected as select 1 as id")
    publish.run(context)
    assert served_run(warehouse) == context.run_id
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
    with duckdb.connect(
        str(served_path(warehouse)),  # type: ignore[arg-type]
        read_only=True,
    ) as connection:
        assert connection.execute(
            "select table_name from duckdb_tables() where schema_name = 'marts'"
        ).fetchall() == [("fct_orders",)]
    # No sealed folder either: the table's files are not copied or linked.
    # `.serve` holds the run's tables, whose names are asserted above.
    generation = runs.warehouse.marts / context.run_id  # type: ignore[attr-defined]
    assert sorted(path.name for path in generation.iterdir() if path.is_dir()) == [
        ".serve",
        "fct_orders",
    ]
    assert "unexpected" not in (generation / ".publication.json").read_text()


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_project_without_marts_serves_nothing_whatever_the_lake_holds(
    runs: Runs, warehouse: Warehouse
) -> None:
    # The lake still holds the marts of the build it was restored from, and the
    # project now names none: nothing is served, linked or sealed for them.
    served_run(runs.warehouse)
    context = runs.start("chain")
    for directory in ("models", "tests"):
        for path in (runs.project.root / "transform" / directory).rglob("*"):
            if path.is_file():
                path.unlink()
    transform.run(context)
    with attach(context.warehouse) as lake_connection:  # type: ignore[arg-type]
        assert lake_connection.execute(
            "select table_name from information_schema.tables "
            "where table_schema = 'marts'"
        ).fetchall()
    publish.run(context)
    assert served_run(warehouse) == context.run_id
    generation = runs.warehouse.marts / context.run_id  # type: ignore[attr-defined]
    assert not [path for path in generation.iterdir() if path.is_dir()]
    with duckdb.connect(
        str(served_path(warehouse)),  # type: ignore[arg-type]
        read_only=True,
    ) as connection:
        assert not connection.execute(
            "select view_name from duckdb_views() where schema_name = 'marts'"
        ).fetchall()


def build_and_publish(runs: Runs) -> str:
    context = runs.start("chain")
    transform.run(context)
    publish.run(context)
    return context.run_id


def test_publish_serves_the_marts_of_a_passed_transform(
    runs: Runs, warehouse: Warehouse
) -> None:
    run_id = build_and_publish(runs)

    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
    publishing = next(step for step in steps(run_id) if step.name == "publish")
    assert (publishing.name, publishing.kind, publishing.status) == (
        "publish",
        "publish",
        "passed",
    )
    assert publishing.detail == {
        "run_id": run_id,
        "marts": ["fct_orders"],
        "empty": False,
    }


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_publish_refuses_a_run_whose_dbt_build_failed(
    runs: Runs, warehouse: Warehouse
) -> None:
    served_run(runs.warehouse)
    # The mart is built before its test fails, so the run has marts to serve.
    set_net_sales(runs.project, "-1")
    context = runs.start("chain")
    with pytest.raises(StepFailed):
        transform.run(context)

    with pytest.raises(publish.PublishError, match="its dbt build failed"):
        publish.run(context)
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
    assert "publish" not in [step.name for step in steps(context.run_id)]


def test_publish_refuses_a_run_that_built_nothing(runs: Runs) -> None:
    context = runs.start("publish")
    with pytest.raises(publish.PublishError, match="has no dbt build"):
        publish.run(context)
    assert steps(context.run_id) == []


@pytest.mark.usefixtures("built_runs")
def test_rollback_serves_the_previous_run(runs: Runs, warehouse: Warehouse) -> None:
    first = served_run(runs.warehouse)
    set_net_sales(runs.project, "2")
    build_and_publish(runs)
    assert served_net_sales(warehouse) == [Decimal(2), Decimal(2)]

    context = runs.start("rollback")
    rollback.run(context)

    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
    step = next(step for step in steps(context.run_id) if step.kind == "rollback")
    assert (step.name, step.kind, step.status) == ("rollback", "rollback", "passed")
    assert step.detail["run_id"] == first


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_publish_switches_nothing_once_the_run_has_lost_its_locks(
    runs: Runs, warehouse: Warehouse
) -> None:
    previous = served_run(runs.warehouse)
    context = runs.start("chain")
    transform.run(context)
    lose_locks(context)

    with pytest.raises(LockLost, match="before step publish"):
        publish.run(context)
    assert served_run(warehouse) == previous


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_run_that_lost_its_locks_keeps_its_folder_while_publish_refuses_it(
    runs: Runs, warehouse: Warehouse
) -> None:
    served_run(runs.warehouse)
    stranded = runs.start("chain")
    transform.run(stranded)
    lose_locks(stranded)
    # The next runner takes the build lock, and its publish runs retention.
    assert take_build_lock(runs.connection, 0)
    newer = build_and_publish(runs)

    with pytest.raises(LockLost, match="before step publish"):
        publish.run(stranded)
    assert served_run(warehouse) == newer
    if isinstance(warehouse, DuckdbWarehouse):
        # A build writes the lake, so the stranded run never had a folder to keep.
        assert not (warehouse.marts / stranded.run_id).exists()
        retired = json.loads((warehouse.anfra_config / "retired.json").read_text())
        assert stranded.run_id not in retired


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rollback_switches_nothing_once_the_run_has_lost_its_locks(
    runs: Runs, warehouse: Warehouse
) -> None:
    served_run(runs.warehouse)
    served = build_and_publish(runs)
    context = runs.start("rollback")
    lose_locks(context)

    with pytest.raises(LockLost, match="before step rollback"):
        rollback.run(context)
    assert served_run(warehouse) == served


def test_rollback_with_no_earlier_run_fails_the_run_in_one_line(
    built_runs: Runs, warehouse: Warehouse
) -> None:
    published = served_run(warehouse)
    built_runs.connection.execute("select pg_advisory_unlock_all()")

    outcome = execute(
        built_runs.project,
        "rollback",
        trigger="manual",
        arguments={"expected_run_id": published},
    )

    assert outcome.status == "failed"
    assert outcome.error is not None
    assert outcome.error == "RollbackError: rollback_unavailable"
    assert "\n" not in outcome.error
    assert steps(outcome.run_id) == []
    assert served_run(warehouse) == published


# Postgres publish(empty=True) is proven by
# publish_security_test.py::test_postgres_explicit_empty_publish_and_rollback_guard.
@pytest.mark.parametrize(
    ("job_project", "case"),
    [
        ("duckdb", "disabled"),
        ("duckdb", "unlisted_sql"),
        ("duckdb", "package_only"),
        ("postgres", "disabled"),
    ],
    indirect=["job_project"],
)
@pytest.mark.usefixtures("built_runs")
def test_empty_publish_requires_no_project_models_or_sql(runs: Runs, case: str) -> None:
    import yaml

    from metrics_book_runner.warehouses import WarehouseError

    previous = served_run(runs.warehouse)
    models = runs.project.root / "transform/models"
    if case == "disabled":
        path = runs.project.root / "transform/dbt_project.yml"
        document = yaml.safe_load(path.read_text())
        document["models"]["+enabled"] = "{{ target.name != 'prod' }}"
        path.write_text(yaml.safe_dump(document))
    else:
        for folder in (models, runs.project.root / "transform/tests"):
            for path in folder.rglob("*"):
                if path.is_file():
                    path.unlink()
    context = runs.start("chain")
    transform.run(context)
    if case == "disabled":
        for path in models.rglob("*.sql"):
            path.unlink()
    if case == "unlisted_sql":
        (models / "unlisted.sql").write_text("select 1 as id")
    if case == "package_only":
        from urllib.parse import urlsplit

        bundle = (
            Path(urlsplit(context.build_artifacts_uri).path) / f"{context.run_id}.json"
        )
        document = json.loads(bundle.read_text())
        document["manifest"]["nodes"]["model.dbt_project_evaluator.audit"] = {
            "unique_id": "model.dbt_project_evaluator.audit",
            "resource_type": "model",
            "package_name": "dbt_project_evaluator",
            "original_file_path": "models/audit.sql",
            "config": {"enabled": True},
        }
        bundle.write_text(json.dumps(document))
        context.connection.execute(
            "update run_step set detail = detail || %s "
            "where run_id = %s and kind = 'dbt_build'",
            (
                Jsonb(
                    {"artifact_sha256": hashlib.sha256(bundle.read_bytes()).hexdigest()}
                ),
                context.run_id,
            ),
        )
        publish.run(context)
        assert served_run(context.warehouse) == context.run_id
    else:
        with pytest.raises(WarehouseError, match="publish_no_marts"):
            publish.run(context)
        assert served_run(context.warehouse) == previous


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_empty_publish_checks_sql_outside_default_models(runs: Runs) -> None:
    import shutil

    from metrics_book_runner.warehouses import WarehouseError

    previous = served_run(runs.warehouse)
    transform_root = runs.project.root / "transform"
    shutil.move(transform_root / "models", transform_root / "src")
    shutil.rmtree(transform_root / "tests")
    context = runs.start("chain")
    transform.run(context)
    with pytest.raises(WarehouseError, match="publish_no_marts"):
        publish.run(context)
    assert served_run(context.warehouse) == previous


@pytest.mark.parametrize("lost_lock", [False, True])
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_publish_record_failure_reports_the_returned_switch(
    runs: Runs,
    monkeypatch: pytest.MonkeyPatch,
    lost_lock: bool,
    database: "Database",
) -> None:
    context = runs.start("chain")
    transform.run(context)

    def refuse_record(*args: object, **kwargs: object) -> None:
        if lost_lock:
            context.connection.execute("select pg_advisory_unlock_all()")
        raise OSError("publish record unavailable")

    monkeypatch.setattr(context, "record_step", refuse_record)
    with pytest.raises(publish.PublishError, match=r"publish_served.*publish returned"):
        publish.run(context)
    assert served_run(runs.warehouse) == context.run_id
    # The switch landed and its record failed: the run stays pending, so the
    # api masks by its tags and flags beside the served run's until a later
    # publish or rollback resolves it.
    assert pending_intents(database) == [context.run_id]


# The runs whose switch may have landed before the ledger recorded it, as
# apps/api/src/services/lineage-flags.ts RUNS_IN_FORCE reads the pending ones.
PENDING = """select i.run_id::text from publish_intent i join run r on r.id=i.run_id
    where r.trigger <> 'bench' and not exists (select from run_step s
      join run sr on sr.id=s.run_id where sr.trigger <> 'bench'
        and s.status='passed' and s.kind in ('publish','rollback')
        and s.started_at >= i.requested_at)
    order by i.requested_at, i.run_id"""


def pending_intents(database: "Database") -> list[str]:
    import psycopg

    with psycopg.connect(database.url("migrator")) as db:
        return [str(row[0]) for row in db.execute(PENDING).fetchall()]


def test_publish_records_its_intent_before_the_switch_and_resolves_it(
    runs: Runs, monkeypatch: pytest.MonkeyPatch, database: "Database"
) -> None:
    import psycopg

    context = runs.start("chain")
    transform.run(context)
    switch = type(context.warehouse).publish
    seen: list[list[str]] = []

    def observe(self: Warehouse, *args: object, **kwargs: object) -> None:
        seen.append(pending_intents(database))
        switch(self, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(type(context.warehouse), "publish", observe)
    publish.run(context)
    # The intent was committed before the warehouse switched.
    assert seen == [[context.run_id]]
    assert pending_intents(database) == []
    with psycopg.connect(database.url("migrator")) as db:
        assert db.execute(
            "select i.requested_at = s.started_at from publish_intent i "
            "join run_step s on s.run_id=i.run_id and s.kind='publish' "
            "and s.status='passed' where i.run_id=%s",
            (context.run_id,),
        ).fetchall() == [(True,)]


def test_publish_enqueues_one_check_with_its_published_datasets(
    runs: Runs, database: "Database"
) -> None:
    import psycopg

    from metrics_book.dataset_catalog import dataset_catalog

    run_id = build_and_publish(runs)
    with psycopg.connect(database.url("migrator")) as db:
        queued = db.execute(
            "select run_id::text, datasets from alert_check where run_id=%s", (run_id,)
        ).fetchall()
    assert queued == [
        (run_id, [entry["name"] for entry in dataset_catalog(runs.project.root)])
    ]
    assert [step.status for step in steps(run_id) if step.name == "alert_check"] == [
        "passed"
    ]


def test_publish_survives_an_enqueue_refusal(runs: Runs, database: "Database") -> None:
    import psycopg

    context = runs.start("chain")
    transform.run(context)
    with psycopg.connect(database.url("migrator"), autocommit=True) as db:
        db.execute(
            "create function alert_queue_failure() returns trigger language plpgsql "
            "as $$ begin raise exception 'queue unavailable'; end $$"
        )
        db.execute(
            "create trigger alert_queue_failure before insert on alert_check "
            "for each row execute function alert_queue_failure()"
        )
        try:
            publish.run(context)
        finally:
            db.execute("drop trigger alert_queue_failure on alert_check")
            db.execute("drop function alert_queue_failure()")
    assert served_run(runs.warehouse) == context.run_id
    assert [
        step.status for step in steps(context.run_id) if step.name == "alert_check"
    ] == ["failed"]


@pytest.mark.parametrize(
    "refusal",
    [
        WarehouseRefusal(
            "publish_manifest_invalid",
            field="manifest.nodes.alias",
            value=None,
            rule="The manifest must identify valid mart aliases.",
            suggestion="Use distinct lower snake case aliases in the dbt manifest.",
        ),
        floor_refusal(1, 2),
        copy_refusal("export_disk_full", "copy_bytes", 1),
        copy_refusal("export_stalled", "copy_seconds", 300),
    ],
    ids=["warehouse", "disk_floor", "copy_disk_full", "copy_stalled"],
)
def test_a_publish_the_warehouse_refuses_without_switching_clears_its_intent(
    runs: Runs,
    monkeypatch: pytest.MonkeyPatch,
    database: "Database",
    refusal: WarehouseError | StepRefusal,
) -> None:
    """Round 6 general L2: a refused publish that never switched leaves no
    pending intent, so data exits are not over-masked or refused until the
    next run. A failed copy of the marts is a plain WarehouseError (#565)."""
    import psycopg

    previous = build_and_publish(runs)
    context = runs.start("chain")
    transform.run(context)
    seen: list[list[str]] = []

    def refuse(self: Warehouse, *positional: object, **named: object) -> None:
        seen.append(pending_intents(database))
        raise refusal

    monkeypatch.setattr(type(context.warehouse), "publish", refuse)
    with pytest.raises(type(refusal)):
        publish.run(context)
    assert seen == [[context.run_id]]
    assert served_run(runs.warehouse) == previous
    assert pending_intents(database) == []
    with psycopg.connect(database.url("migrator")) as db:
        assert db.execute(
            "select count(*) from publish_intent where run_id=%s", (context.run_id,)
        ).fetchone() == (0,)


@pytest.mark.parametrize(
    "failure",
    [
        SwitchOutcomeUnknownError("prune_locks"),
        SwitchOutcomeUnknownError.after(
            WarehouseRefusal(
                "warehouse_query_timeout",
                field="warehouse.settings.job_timeout_seconds",
                value=300,
                rule="The warehouse query exceeded its deadline.",
                suggestion="Narrow the query or raise job_timeout_seconds.",
            )
        ),
    ],
    ids=["lock_between_views_and_marker", "view_timed_out"],
)
def test_a_publish_that_failed_part_way_through_its_switch_keeps_its_intent(
    runs: Runs,
    monkeypatch: pytest.MonkeyPatch,
    database: "Database",
    failure: SwitchOutcomeUnknownError,
) -> None:
    """A warehouse that switches view by view (BigQuery) can serve the new run
    while it still reports the old one. Its intent stays pending."""
    previous = build_and_publish(runs)
    context = runs.start("chain")
    transform.run(context)

    def fail(self: Warehouse, *positional: object, **named: object) -> None:
        raise failure

    monkeypatch.setattr(type(context.warehouse), "publish", fail)
    with pytest.raises(SwitchOutcomeUnknownError):
        publish.run(context)
    assert served_run(runs.warehouse) == previous
    assert pending_intents(database) == [context.run_id]


def test_a_lock_lost_while_clearing_the_intent_keeps_it_and_the_first_error(
    runs: Runs, monkeypatch: pytest.MonkeyPatch, database: "Database"
) -> None:
    """LockLost is a BaseException. It must not replace the error that failed
    the publish, and a run without its locks may not clear an intent."""
    previous = build_and_publish(runs)
    context = runs.start("chain")
    transform.run(context)
    failure = copy_refusal("export_disk_full", "copy_bytes", 1)

    def fail(self: Warehouse, *positional: object, **named: object) -> None:
        context.connection.execute("select pg_advisory_unlock_all()")
        raise failure

    monkeypatch.setattr(type(context.warehouse), "publish", fail)
    with pytest.raises(WarehouseError) as caught:
        publish.run(context)
    assert caught.value is failure
    assert served_run(runs.warehouse) == previous
    assert pending_intents(database) == [context.run_id]
