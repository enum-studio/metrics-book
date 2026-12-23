"""publish: serve the marts this run's transform built, once its dbt build passed.

The run's own steps say whether it did, so publish follows transform in the
same run, as chain runs them; a run of publish alone has nothing to serve.
"""

import logging
import time
from collections.abc import Callable, Mapping
from datetime import UTC, datetime

from metrics_book.dataset_catalog import dataset_catalog
from metrics_book.project import parse_yaml
from metrics_book_runner import records
from metrics_book_runner.answers_questions import (
    STEP as DOCS_CLOSE_STEP,
)
from metrics_book_runner.answers_questions import close_docs_gaps, read_question_ids
from metrics_book_runner.artifacts import (
    ArtifactError,
    manifest_entries,
    read_run_manifest,
)
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.jobs.transform import BUILD_STEP
from metrics_book_runner.lock import holds_run_locks
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    SwitchOutcomeUnknownError,
    WarehouseError,
    WarehouseRefusal,
    manifest_marts,
)
from metrics_book_runner.warehouses.run_schemas import (
    ReplayPublication,
    replay_publications,
)


class PublishError(RuntimeError):
    pass


def run(
    context: JobContext,
    *,
    alerts: bool = True,
    tables_later: bool = False,
    replace_served: bool = False,
) -> None:
    """Serves the run's build. alerts=False, for a records_refresh, checks no
    alert rule against the new generation: the next chain does. tables_later
    switches to the run on views over its Parquet at once, and the caller writes
    its tables after (serving_tables.after_publish). replace_served, for a run
    that is the served one with new records, takes its place among the kept runs,
    so a rollback goes to the chain before it."""
    refuse_unless_built(context)
    # Before reading or switching: a run that lost its locks may already have
    # been failed by the next runner.
    if not holds_run_locks(context.connection, context.run_id, build_only=True):
        raise LockLost("publish")
    manifest = read_run_manifest(context, context.run_id, current=True)
    metadata = manifest["metadata"]
    assert isinstance(metadata, dict)
    transform = context.project.root / "transform"
    project_config = parse_yaml(
        "transform/dbt_project.yml", (transform / "dbt_project.yml").read_text()
    )
    packages = project_config.get("packages-install-path", "dbt_packages")
    if not isinstance(packages, str) or not packages:
        raise ArtifactError("dbt packages-install-path is incomplete")
    package_directory = (transform / packages).resolve()
    empty = not any(
        path.suffix == ".sql"
        and not path.resolve().is_relative_to(package_directory)
        and not {"dbt_packages", "target", "macros"}.intersection(
            path.relative_to(transform).parts[:-1]
        )
        for path in transform.rglob("*.sql")
    )
    for node in manifest_entries(manifest):
        if node.get("resource_type") == "model":
            config = node.get("config")
            if not isinstance(config, dict):
                raise ArtifactError("model configuration is incomplete")
            enabled = config.get("enabled")
            if not isinstance(enabled, bool):
                raise ArtifactError("model enabled flag is incomplete")
            if node.get("package_name") == metadata["project_name"]:
                empty = False
    publish_built(
        context,
        context.run_id,
        empty=empty,
        manifest=manifest,
        alerts=alerts,
        tables_later=tables_later,
        replace_served=replace_served,
    )


def publish_built(
    context: JobContext,
    run_id: str,
    *,
    empty: bool,
    manifest: Mapping[str, object],
    alerts: bool = True,
    tables_later: bool = False,
    replace_served: bool = False,
) -> None:
    try:
        marts = list(() if empty else manifest_marts(manifest))
    except WarehouseError:
        raise WarehouseRefusal(
            "publish_manifest_invalid",
            field="manifest.nodes.alias",
            value=None,
            rule="The manifest must identify valid mart aliases.",
            suggestion="Use distinct lower snake case aliases in the dbt manifest.",
        ) from None
    warehouse = context.warehouse
    if isinstance(warehouse, ReplayPublication):
        marker = warehouse.served_marts()
        history = replay_publications(context.connection)
        if marker is not None and (not history or history[0].run_id != marker.run_id):
            kind = (
                "rollback"
                if any(run.run_id == marker.run_id for run in history)
                else "publish"
            )
            evidence = context.connection.execute(
                "select s.status from run_step s join run r on r.id=s.run_id "
                "where r.id=%s and r.trigger <> 'bench' "
                "and s.kind='dbt_build' and s.name=%s order by s.id desc limit 1",
                (marker.run_id, BUILD_STEP),
            ).fetchone()
            context.record_step(
                "reconcile_" + kind,
                kind,
                started_at=datetime.now(UTC),
                wall_ms=0,
                status="passed",
                detail={
                    "run_id": marker.run_id,
                    "marts": list(marker.marts) if evidence == ("passed",) else [],
                    "empty": marker.empty,
                    "reconciled": True,
                },
            )
    started_at, start = datetime.now(UTC), time.monotonic()
    try:
        served_before = warehouse.current_run()
    except Exception:
        # Unknown: a refused switch then leaves its intent pending.
        served_before = run_id
    record_intent(context, run_id, started_at)
    try:
        warehouse.publish(
            run_id,
            empty=empty,
            manifest=manifest,
            export_models=frozenset(sync.model for sync in context.project.syncs),
            # Named only when set: only duckdb, which builds part of a project,
            # is asked for either.
            **({"tables_later": True} if tables_later else {}),
            **({"replace_served": True} if replace_served else {}),
        )
    except (WarehouseError, StepRefusal) as error:
        # A disk under the build floor refuses as a step does, and a failed copy
        # of the marts as a warehouse error, both before any switch. Whether the
        # switch landed is read from the warehouse, unless the error says the
        # warehouse cannot tell.
        abandon_unless_switched(context, run_id, started_at, served_before, error)
        raise
    try:
        context.record_step(
            "publish",
            "publish",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status="passed",
            detail={
                "run_id": run_id,
                "marts": marts,
                "empty": empty,
            },
        )
    except Exception as error:
        raise PublishError(
            f"publish_served: publish returned for run {run_id}; "
            f"recording the publish history failed ({type(error).__name__}). "
            "Inspect the served marker before retrying."
        ) from error

    def enqueue_alerts() -> None:
        datasets = (
            []
            if empty
            else [entry["name"] for entry in dataset_catalog(context.project.root)]
        )
        context.connection.execute(
            "select alert_check_enqueue(%s,%s::text[])", (run_id, datasets)
        )

    if alerts:
        record_cleanup(context, "alert_check", run_id, enqueue_alerts)
    if isinstance(warehouse, ReplayPublication):
        record_cleanup(context, "retention", run_id, lambda: warehouse.retain(run_id))
    if read_question_ids(context.project.root):
        record_cleanup(
            context, DOCS_CLOSE_STEP, run_id, lambda: close_docs_gaps(context)
        )


def record_intent(context: JobContext, run_id: str, at: datetime) -> None:
    """Records that the warehouse is about to serve `run_id`, before it
    switches. Until a passed publish or rollback step starts at or after `at`,
    every data exit masks and denies by the union of the served run's and this
    run's recorded tags and flags, and a request in flight when the intent
    lands is refused (lineage-flags.ts confirmRunsInForce). A switch whose
    record fails stays pending. The step that records the switch passes the
    same `at` as its started_at. The jobs role writes the intent only through
    publish_intent_record (migration 0100), which checks this run and its
    locks, refuses a run the ledger does not hold and a time not later than
    the newest passed publish or rollback step, and records this run as the
    writer: only this run's publish_intent_abandon clears it."""
    context._confirm_locks("publish_intent")
    context.connection.execute(
        "select publish_intent_record(%s, %s, %s)", (context.run_id, run_id, at)
    )


def abandon_unless_switched(
    context: JobContext,
    run_id: str,
    at: datetime,
    served_before: str | None,
    error: Exception,
) -> bool:
    """Clears the intent `record_intent` wrote when the warehouse refused the
    switch and still serves what it served before, so data exits do not stay
    refused or over-masked until the next run, and says whether it did. Any
    doubt leaves the intent pending, which fails closed: a switch that failed
    part way (SwitchOutcomeUnknownError) is never cleared, as the run the
    warehouse reports serving may not be what it serves."""
    try:
        if (
            isinstance(error, SwitchOutcomeUnknownError)
            or context.warehouse.current_run() != served_before
            or served_before == run_id
        ):
            return False
        context._confirm_locks("publish_intent")
        context.connection.execute(
            "select publish_intent_abandon(%s, %s, %s)", (context.run_id, run_id, at)
        )
    except (Exception, LockLost):
        # A lost lock leaves the intent pending too, and the caller raises the
        # error that failed the switch, not the lock check behind it.
        logging.getLogger(__name__).warning(
            "Left the publish intent of run %s pending after a refused switch", run_id
        )
        return False
    return True


def record_cleanup(
    context: JobContext,
    name: str,
    run_id: str,
    cleanup: Callable[[], Mapping[str, object] | None],
) -> None:
    started_at, start = datetime.now(UTC), time.monotonic()
    status = "passed"
    detail: dict[str, object] = {"run_id": run_id}
    try:
        detail.update(cleanup() or {})
    except Exception as error:
        # Cleanup cannot turn a recorded, landed switch into a failure.
        logging.getLogger(__name__).warning(
            "Warehouse %s failed for run %s", name, run_id
        )
        status = "failed"
        detail["error_class"] = type(error).__name__
    context.record_step(
        name,
        "ops",
        started_at=started_at,
        wall_ms=round((time.monotonic() - start) * 1000),
        status=status,
        detail=detail,
    )


def refuse_unless_built(context: JobContext) -> None:
    """Raises PublishError unless this run's last dbt build passed: a mart is
    written before its tests run, so a failed build may have left marts."""
    status = records.last_step_status(context.connection, context.run_id, BUILD_STEP)
    if status is None:
        raise PublishError(
            f"run {context.run_id} has no dbt build, so it has no tested marts to "
            "publish; publish follows transform in the same run, as in chain"
        )
    if status != "passed":
        raise PublishError(
            f"run {context.run_id} is not published: its dbt build failed, so "
            "its marts are untested or failed a test"
        )
