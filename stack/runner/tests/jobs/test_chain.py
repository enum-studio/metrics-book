import json
import os
import shlex
import shutil
from collections.abc import Mapping
from decimal import Decimal
from pathlib import Path

import psycopg
import pytest
from jobs_support import Runs, served_net_sales, served_run, set_net_sales, steps
from psycopg.types.json import Jsonb
from testkit.postgres import Database
from warehouses.warehouses_support import served_path, tables_path, views_path

from metrics_book.output.codes import PUBLISH_SERVED_TABLES
from metrics_book.output.refusal import RefusalError
from metrics_book.project import Project
from metrics_book.project.package_hooks import locked_revisions
from metrics_book_runner import records
from metrics_book_runner.catalog.dbt import KEPT_TRACES
from metrics_book_runner.cli import execute
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import (
    chain,
    load,
    policy_tag_lineage,
    publish,
    serving_tables,
)
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.report import Outcome
from metrics_book_runner.warehouses import Warehouse, WarehouseRefusal, serve_tables
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

PIPELINE = Path(__file__).parent / "fixtures" / "pipelines" / "fixture_orders"
STG_ORDERS = "model.runner_fixture.stg_orders"
FCT_ORDERS = "model.runner_fixture.fct_orders"


@pytest.fixture
def unbuilt_chained(job_project: Project, monkeypatch: pytest.MonkeyPatch) -> Project:
    """The project with a pipeline for chain's load to run first."""
    shutil.copytree(PIPELINE, job_project.root / "pipelines" / "fixture_orders")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    return job_project


@pytest.fixture
def chained(unbuilt_chained: Project, built_runs: Runs) -> Project:
    built_runs.connection.execute("select pg_advisory_unlock_all()")
    return unbuilt_chained


# Postgres paths remain in test_publish_serves_the_marts_of_a_passed_transform,
# test_every_pipeline_loads_with_one_step_per_resource and
# prune_security_test.test_chain_waits_then_drops_only_listed_objects.
# Postgres catalog.run is covered by the snapshot's removed state and
# test_catalog_job.
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_successful_chain_prunes_after_catalog(
    unbuilt_chained: Project, warehouse: Warehouse
) -> None:
    assert warehouse.current_run() is None
    outcome = execute(unbuilt_chained, "chain", trigger="manual", arguments={})

    assert outcome.status == "passed", outcome.error
    assert [(step.name, step.kind) for step in steps(outcome.run_id)] == [
        ("load_started", "ops"),
        ("fixture_orders", "dlt_pipeline"),
        ("fixture_orders.orders", "dlt_resource"),
        ("dbt select", "dbt_build"),
        ("lake_prepare", "dbt_build"),
        ("dbt build", "dbt_build"),
        ("lake_maintain", "dbt_build"),
        (STG_ORDERS, "dbt_model"),
        (FCT_ORDERS, "dbt_model"),
        # No column declares a tag, so the lineage step runs no dbt.
        ("policy_tag_lineage", "lineage"),
        ("publish", "publish"),
        ("alert_check", "ops"),
        ("dbt docs generate", "lineage"),
        ("read catalog graph", "lineage"),
        ("read model samples", "lineage"),
        ("prepare catalog", "lineage"),
        ("replace catalog", "lineage"),
        ("prune", "prune"),
    ]
    assert served_run(warehouse) == outcome.run_id
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_chain_hands_its_selection_to_transform_and_prunes_after_it(
    chained: Project, warehouse: Warehouse
) -> None:
    before = served_run(warehouse)
    outcome = execute(
        chained, "chain", trigger="manual", arguments={"exclude": "fct_orders"}
    )

    assert outcome.status == "passed", outcome.error
    recorded = steps(outcome.run_id)
    assert [step.name for step in recorded if step.kind == "dbt_model"] == [STG_ORDERS]
    assert "prune" in [step.name for step in recorded]
    assert served_run(warehouse) == outcome.run_id != before
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]


@pytest.mark.parametrize("job_project", ["postgres"], indirect=True)
def test_a_chain_refuses_a_selection_its_warehouse_cannot_serve_before_loading(
    unbuilt_chained: Project, runs: Runs
) -> None:
    context = runs.start("chain")
    context.args = {"select": "fct_orders+"}
    with pytest.raises(WarehouseRefusal) as refused:
        chain.run(context)
    assert refused.value.code == "partial_build_unsupported"
    assert steps(context.run_id) == []


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_chain_refuses_a_served_run_missing_from_marts_before_loading(
    chained: Project, built_runs: Runs, warehouse: Warehouse
) -> None:
    # Fresh build and marts volumes beside an old anfra config volume: the
    # served pointer names a run the marts volume does not hold.
    run = served_run(warehouse)
    shutil.rmtree(warehouse.marts / run)
    context = built_runs.start("chain")
    with pytest.raises(WarehouseRefusal) as refused:
        chain.run(context)
    assert refused.value.code == "publish.lake_refused"
    assert (refused.value.field, refused.value.value) == ("served_generation", run)
    assert "fresh volume" in refused.value.suggestion
    assert steps(context.run_id) == []


def test_a_chain_refuses_arguments_that_are_not_a_selection(
    context: JobContext,
) -> None:
    context.args = {"selet": "fct_orders+"}
    with pytest.raises(RefusalError) as refused:
        chain.run(context)
    assert refused.value.refusals[0].code == "chain_argument_unknown"
    assert refused.value.refusals[0].field == "args.selet"
    assert steps(context.run_id) == []


def test_a_chain_refuses_a_full_refresh_that_is_not_true_or_false(
    context: JobContext,
) -> None:
    context.args = {"full_refresh": "yes"}
    with pytest.raises(RefusalError) as refused:
        chain.run(context)
    assert refused.value.refusals[0].code == "transform_full_refresh_invalid"
    assert steps(context.run_id) == []


@pytest.mark.parametrize("value", ["yes", 1, None])
def test_a_chain_refuses_a_skip_load_that_is_not_true_or_false(
    context: JobContext, value: object
) -> None:
    context.args = {"skip_load": value}
    with pytest.raises(RefusalError) as refused:
        chain.run(context)
    assert refused.value.refusals[0].code == "chain_skip_load_invalid"
    assert refused.value.refusals[0].field == "args.skip_load"
    assert steps(context.run_id) == []


STARTED = ("load_started", "ops", "passed")
ORDERS_LOADED = [STARTED, ("fixture_orders", "dlt_pipeline", "passed")]
BUILT = [*ORDERS_LOADED, ("dbt build", "dbt_build", "failed")]
SELECTED = [*ORDERS_LOADED, ("dbt select", "dbt_build", "passed")]
HALF_LOADED = [*ORDERS_LOADED, ("shop", "dlt_pipeline", "failed")]


@pytest.mark.parametrize(
    ("runs_before", "found"),
    [
        ([], "no load is on record"),
        ([("chain", None, BUILT)], None),
        # It stopped once dbt had said what it would build: a refusal.
        ([("chain", "failed", SELECTED)], None),
        ([("chain", "passed", ORDERS_LOADED)], None),
        ([("load", "passed", ORDERS_LOADED)], None),
        # A later source failed, or the run ended before its build.
        ([("chain", "failed", HALF_LOADED)], "stopped before its build"),
        (
            [("chain", "failed", ORDERS_LOADED)],
            "stopped before its build",
        ),
        # The load before was whole; the one after it was not.
        (
            [("chain", None, BUILT), ("load", "failed", HALF_LOADED)],
            "stopped before its build",
        ),
        # It died inside a source or could not record the failure, so the
        # source has no step: in a chain, and in a project's own job.
        (
            [("chain", None, BUILT), ("chain", "failed", [STARTED])],
            "did not load fixture_orders",
        ),
        (
            [("chain", None, BUILT), ("nightly", "failed", [STARTED])],
            "did not load fixture_orders",
        ),
        # A later load by a core that records no start.
        (
            [
                ("chain", None, BUILT),
                ("chain", "failed", [("fixture_orders", "dlt_pipeline", "failed")]),
            ],
            "did not record its start",
        ),
        # A project's job loaded twice, and passed though the second failed.
        (
            [
                (
                    "nightly",
                    "passed",
                    [*ORDERS_LOADED, ("fixture_orders", "dlt_pipeline", "failed")],
                )
            ],
            "did not load fixture_orders",
        ),
        # It failed without having loaded anything, or was a bench's own load.
        (
            [
                ("chain", None, BUILT),
                ("chain", "failed", [("load", "ops", "skipped")]),
            ],
            None,
        ),
        ([("chain", None, BUILT), ("bench", "failed", HALF_LOADED)], None),
        # The project has a source the last load did not know.
        (
            [("chain", "passed", [STARTED, ("shop", "dlt_pipeline", "passed")])],
            "did not load fixture_orders",
        ),
    ],
)
def test_a_chain_skips_the_load_only_after_a_whole_one(
    context: JobContext,
    runs_before: list[tuple[str, str | None, list[tuple[str, str, str]]]],
    found: str | None,
) -> None:
    """A failed or killed load may have replaced one table and emptied the
    next, and nothing later tells the two apart."""
    shutil.copytree(PIPELINE, context.project.root / "pipelines" / "fixture_orders")
    for job, ended, recorded in runs_before:
        run_id = records.start_run(
            context.connection,
            job=job,
            trigger="bench" if job == "bench" else "manual",
            git_sha=context.git_sha,
            scale=Decimal(1) if job == "bench" else None,
        )
        records.begin_run(context.connection, run_id)
        for name, kind, status in recorded:
            context.connection.execute(
                "insert into run_step (run_id, name, kind, started_at, wall_ms, "
                "status) values (%s, %s, %s, now(), 1, %s)",
                (run_id, name, kind, status),
            )
        context.connection.execute(
            "update run set status = %s, finished_at = now() where id = %s",
            (ended or "failed", run_id),
        )

    if found is None:
        load.refuse_unless_complete(context)
        return
    with pytest.raises(RefusalError) as error:
        load.refuse_unless_complete(context)
    assert error.value.refusals[0].code == "chain_load_incomplete"
    assert found in str(error.value.refusals[0].value)


@pytest.mark.parametrize(
    ("parts", "found"),
    [
        # The other source keeps what the whole load left.
        ([(["shop"], "passed", ["passed"])], None),
        ([(["shop"], "failed", ["failed"])], "the last load of shop did not pass"),
        # It died inside the source, which so has no step.
        ([(["shop"], "failed", [])], "the last load of shop did not pass"),
        # The next good load of the same source makes it whole again.
        ([(["shop"], "failed", []), (["shop"], "passed", ["passed"])], None),
        # A good load of another source does not.
        (
            [(["shop"], "failed", []), (["fixture_orders"], "passed", ["passed"])],
            "the last load of shop did not pass",
        ),
        (
            [(["fixture_orders", "shop"], "failed", ["passed", "failed"])],
            "the last load of fixture_orders, shop did not pass",
        ),
    ],
)
def test_a_load_of_some_sources_counts_for_those_alone(
    context: JobContext,
    parts: list[tuple[list[str], str, list[str]]],
    found: str | None,
) -> None:
    for name in ("fixture_orders", "shop"):
        shutil.copytree(PIPELINE, context.project.root / "pipelines" / name)

    def loaded(
        sources: list[str], status: str, ended: list[str], detail: dict[str, object]
    ) -> None:
        run_id = records.start_run(
            context.connection, job="load", trigger="schedule", git_sha=context.git_sha
        )
        recorded = [("load_started", "ops", "passed", detail)]
        recorded += [
            (name, "dlt_pipeline", each, {})
            for name, each in zip(sources, ended, strict=False)
        ]
        for name, kind, each, what in recorded:
            context.connection.execute(
                "insert into run_step (run_id, name, kind, started_at, wall_ms, "
                "status, detail) values (%s, %s, %s, now(), 1, %s, %s)",
                (run_id, name, kind, each, Jsonb(what)),
            )
        context.connection.execute(
            "update run set status = %s, finished_at = now() where id = %s",
            (status, run_id),
        )

    both = ["fixture_orders", "shop"]
    # Loads of parts alone never make a whole one.
    loaded(both, "passed", ["passed", "passed"], {"sources": both, "part": True})
    with pytest.raises(RefusalError, match="no load is on record"):
        load.refuse_unless_complete(context)
    loaded(both, "passed", ["passed", "passed"], {"sources": both})
    for sources, status, ended in parts:
        loaded(sources, status, ended, {"sources": sources, "part": True})

    if found is None:
        load.refuse_unless_complete(context)
        return
    with pytest.raises(RefusalError) as error:
        load.refuse_unless_complete(context)
    assert error.value.refusals[0].value == found


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_chain_never_builds_on_a_failed_load_or_skips_one_the_schedule_counts(
    unbuilt_chained: Project, warehouse: Warehouse
) -> None:
    def refusal(trigger: records.Trigger) -> str:
        outcome = execute(
            unbuilt_chained, "chain", trigger=trigger, arguments={"skip_load": True}
        )
        assert outcome.status == "failed"
        assert steps(outcome.run_id) == []
        assert outcome.error is not None
        return outcome.error

    assert "chain_load_incomplete" in refusal("manual")
    assert "chain_skip_load_invalid" in refusal("schedule")
    assert warehouse.current_run() is None


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_the_command_a_refused_state_chain_prints_builds_everything(
    chained: Project,
) -> None:
    transform_dir = chained.root / "transform"
    hook = transform_dir / "macros" / "started.sql"
    hook.write_text("{% macro started() %}select 1{% endmacro %}\n")
    project_file = transform_dir / "dbt_project.yml"
    project_file.write_text(
        project_file.read_text() + '\non-run-start: "{{ started() }}"\n'
    )

    def ran(arguments: Mapping[str, object]) -> Outcome:
        return execute(chained, "chain", trigger="manual", arguments=arguments)

    def printed(step: str = "dbt compare", **more: object) -> list[str]:
        outcome = ran({"select": "state:modified+", **more})
        refused = outcome.error
        assert refused is not None
        assert "state_baseline_project_changed" in refused
        assert {each.name for each in steps(outcome.run_id)} <= {step, "load"}
        return shlex.split(refused.rpartition("Build everything once: ")[2])

    first = ran({})
    assert first.status == "passed", first.error
    hook.write_text("{% macro started() %}select 2{% endmacro %}\n")
    # It was going to load, and a pipeline may have changed too.
    assert printed() == ["mbr", "run", "chain"]
    # This one asked for the rows already loaded.
    *command, arguments = printed("dbt select", skip_load=True)
    assert command == ["mbr", "run", "chain", "--args"]
    whole = ran(json.loads(arguments))
    assert whole.status == "passed", whole.error
    assert whole.skipped_load

    # A failed load leaves no rows to build from, so the command loads again.
    broken = chained.root / "pipelines" / "broken_orders"
    broken.mkdir()
    (broken / "__init__.py").write_text("raise RuntimeError('down')\n")
    assert ran({}).status == "failed"
    project_file.write_text(project_file.read_text() + "quoting: {identifier: true}\n")
    assert printed() == ["mbr", "run", "chain"]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_chain_that_skips_the_load_keeps_the_last_real_load_time(
    unbuilt_chained: Project, warehouse: Warehouse
) -> None:
    def loaded_at() -> dict[str, str]:
        with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
            return dict(
                connection.execute(
                    "select id, attrs->>'ingested_at' from catalog_node "
                    "where attrs ? 'ingested_at'"
                ).fetchall()
            )

    first = execute(unbuilt_chained, "chain", trigger="manual", arguments={})
    assert first.status == "passed", first.error
    assert not first.skipped_load
    before = loaded_at()
    assert before

    outcome = execute(
        unbuilt_chained,
        "chain",
        trigger="manual",
        arguments={"select": "fct_orders", "skip_load": True},
    )

    assert outcome.status == "passed", outcome.error
    assert outcome.skipped_load
    recorded = steps(outcome.run_id)
    assert (recorded[0].name, recorded[0].kind, recorded[0].status) == (
        "load",
        "ops",
        "skipped",
    )
    assert recorded[0].detail == {"skip_load": True}
    assert not [step for step in recorded if step.kind.startswith("dlt_")]
    assert [step.name for step in recorded if step.kind == "dbt_model"] == [FCT_ORDERS]
    assert served_run(warehouse) == outcome.run_id
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
    # The rows are as old as they were, however new the build is.
    assert loaded_at() == before


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_unchanged_incremental_chain_reaches_transform(
    chained: Project, warehouse: Warehouse
) -> None:
    package = "fixture_incremental_orders"
    shutil.copytree(PIPELINE.with_name(package), chained.root / "pipelines" / package)
    previous = execute(chained, "chain", trigger="manual", arguments={})
    assert previous.status == "passed", previous.error

    unchanged = execute(chained, "chain", trigger="manual", arguments={})
    assert unchanged.status == "passed", unchanged.error
    recorded = steps(unchanged.run_id)
    resource = next(step for step in recorded if step.name == f"{package}.orders")
    assert resource.kind == "dlt_resource" and resource.rows == 0
    assert any(
        step.kind == "dbt_build" and step.status == "passed" for step in recorded
    )
    assert served_run(warehouse) == unchanged.run_id


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_benchmark_chain_never_prunes(chained: Project, runs: Runs) -> None:
    assert take_build_lock(runs.connection, 0)
    context = runs.start("chain")
    context.connection.execute(
        "update run set job = 'bench', trigger = 'bench', scale = 1 where id = %s",
        (context.run_id,),
    )
    from metrics_book_runner.artifacts import ArtifactError

    with pytest.raises(ArtifactError, match="benchmark manifest is not live evidence"):
        chain.run(context)
    records.finish_run(
        context.connection, context.run_id, "failed", "refused live publish"
    )
    assert not any(step.kind == "prune" for step in steps(context.run_id))


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_failing_dbt_test_stops_the_chain_before_publish(
    chained: Project, warehouse: Warehouse
) -> None:
    previous = warehouse.current_run()
    assert previous is not None

    set_net_sales(chained, "-1")
    outcome = execute(chained, "chain", trigger="manual", arguments={})

    assert outcome.status == "failed"
    assert outcome.error == "StepFailed: step dbt build exited with code 1"
    recorded = [(step.name, step.status) for step in steps(outcome.run_id)]
    assert recorded[-4:] == [
        ("dbt build", "failed"),
        (STG_ORDERS, "passed"),
        (FCT_ORDERS, "passed"),
        # What the rows it wrote may hold, for the next run's lineage step.
        ("policy_tag_lineage_failed_build", "passed"),
    ]
    assert "publish" not in [name for name, _ in recorded]
    assert not any(step.kind == "prune" for step in steps(outcome.run_id))
    assert served_run(warehouse) == previous
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_failing_lineage_step_stops_the_chain_before_publish(
    chained: Project, warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    previous = warehouse.current_run()
    assert previous is not None

    def broken(_context: object) -> None:
        raise RuntimeError("lineage check failed")

    monkeypatch.setattr(policy_tag_lineage, "run", broken)
    set_net_sales(chained, "2")
    outcome = execute(chained, "chain", trigger="manual", arguments={})

    assert outcome.status == "failed"
    recorded = [step.name for step in steps(outcome.run_id)]
    assert "dbt build" in recorded
    assert "publish" not in recorded
    # The previous generation keeps serving.
    assert served_run(warehouse) == previous
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_the_lineage_step_writes_flags_for_the_run_before_its_publish(
    chained: Project, warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The lineage step reads this run's own unpublished build, and its flags
    are in the database when publish starts, before any catalog sync."""
    seen: dict[str, object] = {}
    real_flags, real_publish = policy_tag_lineage.lineage_flags, publish.run

    def flags(graph, manifest, catalog, policies, dialect, packages, kept, earlier):  # type: ignore[no-untyped-def]
        # The step passes the project lock's revisions (package_hooks.py).
        assert packages == locked_revisions(chained.root)
        assert kept is KEPT_TRACES
        # No build before this one declared a tag.
        assert earlier == {}
        found = real_flags(graph, manifest, catalog, policies, dialect, packages, kept)
        assert found == {}
        # The warehouse reported this run's built columns, not the served ones.
        seen["catalog"] = sorted((catalog or {}).get("nodes") or {})
        return {
            "dbt_column:fct_orders.net_sales": {
                "pii": {"code": "c", "origin": "o", "suggestion": "s"}
            }
        }

    def publishing(context: JobContext) -> None:
        seen["at_publish"] = context.connection.execute(
            "select node_id, tags from policy_tag_lineage_flag where run_id = %s",
            (context.run_id,),
        ).fetchall()
        seen["columns"] = context.connection.execute(
            "select node_id, tags, relation from policy_tag_lineage_column "
            "where run_id = %s order by node_id",
            (context.run_id,),
        ).fetchall()
        seen["catalog_rows"] = context.connection.execute(
            "select count(*) from catalog_node where attrs ? "
            "'policy_tags_lineage_untagged'"
        ).fetchone()
        real_publish(context)

    monkeypatch.setattr(policy_tag_lineage, "declares_tags", lambda *_: True)
    monkeypatch.setattr(policy_tag_lineage, "lineage_flags", flags)
    monkeypatch.setattr(publish, "run", publishing)
    outcome = execute(chained, "chain", trigger="manual", arguments={})

    assert outcome.status == "passed", outcome.error
    assert seen["at_publish"] == [("dbt_column:fct_orders.net_sales", ["pii"])]
    assert seen["catalog_rows"] == (0,)
    # Every column of the run's build is recorded before publish, untagged
    # ones with no tags, so the API never serves a column it has no tags for.
    recorded = {id: tags for id, tags, _ in seen["columns"]}  # type: ignore[attr-defined]
    assert recorded["dbt_column:fct_orders.order_id"] == []
    assert recorded["raw_column:raw_fixture_orders.orders.order_id"] == []
    assert len(recorded) > 1
    # A mart's column keeps the relation publish serves it as; a raw one none.
    served = {id: relation for id, _, relation in seen["columns"]}  # type: ignore[attr-defined]
    assert served["dbt_column:fct_orders.order_id"] == "fct_orders"
    assert served["raw_column:raw_fixture_orders.orders.order_id"] is None
    assert FCT_ORDERS in seen["catalog"]
    names = [(step.name, step.kind) for step in steps(outcome.run_id)]
    # The catalog job reuses what this step read, so dbt describes a run once.
    assert names.count(("dbt docs generate", "lineage")) == 1
    assert names.index(("policy_tag_lineage", "lineage")) < names.index(
        ("publish", "publish")
    )
    assert served_run(warehouse) == outcome.run_id


def test_a_failing_load_stops_the_chain_before_transform(
    chained: Project, warehouse: Warehouse
) -> None:
    previous = warehouse.current_run()
    assert previous is not None
    # Loaded before fixture_orders, since load runs the packages in name order.
    broken = chained.root / "pipelines" / "broken_orders"
    broken.mkdir()
    (broken / "__init__.py").write_text(
        "def source():\n    raise RuntimeError('the orders system is down')\n"
    )

    outcome = execute(chained, "chain", trigger="manual", arguments={})

    assert outcome.status == "failed"
    assert outcome.error == "StepFailed: step broken_orders exited with code 1"
    assert [(step.name, step.status) for step in steps(outcome.run_id)] == [
        ("load_started", "passed"),
        ("broken_orders", "failed"),
    ]
    assert served_run(warehouse) == previous


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("broken", [False, True])
def test_a_chain_writes_the_tables_right_after_it_publishes(
    unbuilt_chained: Project,
    warehouse: Warehouse,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    broken: bool,
) -> None:
    assert isinstance(warehouse, DuckdbWarehouse)
    monkeypatch.setattr(serve_tables, "LATER_FROM_BYTES", 1)

    def refuse(*args: object) -> None:
        raise serve_tables.refused("crashed", "The table writer answers.")

    if broken:
        monkeypatch.setattr(serve_tables, "refuse_other_contents", refuse)
    outcome = execute(unbuilt_chained, "chain", trigger="manual", arguments={})

    # The marts are served either way, so the chain goes on to its other steps.
    assert outcome.status == "passed", outcome.error
    recorded = steps(outcome.run_id)
    names = [step.name for step in recorded if step.kind != "dbt_model"]
    (written,) = [step for step in recorded if step.name == serving_tables.JOB]
    published = names.index("publish")
    assert names[published : published + 3] == [
        "publish",
        "alert_check",
        serving_tables.JOB,
    ]
    assert served_run(warehouse) == outcome.run_id
    if broken:
        assert written.status == "failed"
        assert written.detail["error"].startswith(f"{PUBLISH_SERVED_TABLES}: ")
        assert served_path(warehouse) == views_path(warehouse, outcome.run_id)
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
            assert serving_tables.request_due(worker, warehouse)
    else:
        assert (written.status, written.detail["outcome"]) == ("passed", "written")
        assert served_path(warehouse) == tables_path(warehouse, outcome.run_id)
        assert warehouse.tables_wanted() is None
