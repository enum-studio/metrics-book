"""chain: load, transform, policy tag lineage, publish, catalog and prune in one run.

The catalog job scores quality after it publishes; a chain that fails scores
it before the failure ends the run.

A job that fails raises, which ends the chain and fails the run, so a run
whose load, dbt build or policy tag lineage step failed never reaches
publish. A failed dbt build is judged once more, for the rows it left
(policy_tag_lineage.record_failed_build). The lineage step writes the run's
flags before publish, so no generation is served before every data exit can
read them.

A chain's arguments are transform's: its selection, {"select": ...,
"exclude": ...} in dbt's selector syntax, and {"full_refresh": true}, which
builds incremental models from nothing. The other jobs run with none.

{"skip_load": true} is the chain's own: it loads no source and builds from the
rows the last load left, and refuses when that load may have left half of them
(load.refuse_unless_complete). The run records a skipped `load` step. It
records no dlt step, so a source's load time stays what catalog/freshness.py
made of the earlier ones. Monitoring hears no success from the run (report.py),
since a chain whose sources fail to load could pass this way.
"""

import os
import sys
import time
from collections.abc import Mapping
from datetime import UTC, datetime

from metrics_book.output.codes import CHAIN_ARGUMENT_UNKNOWN, CHAIN_SKIP_LOAD_INVALID
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import (
    find_job,
    load,
    policy_tag_lineage,
    quality_score,
    serving_tables,
    transform,
)
from metrics_book_runner.report import LOAD_STEP, Outcome, report

JOBS = ("load", "transform", "policy_tag_lineage", "publish", "catalog", "prune")
SKIP_LOAD_ARGUMENT = "skip_load"
ARGUMENTS = (*transform.ARGUMENTS, SKIP_LOAD_ARGUMENT)


def run(context: JobContext) -> None:
    arguments = context.args
    if unknown := sorted(set(arguments) - set(ARGUMENTS)):
        raise RefusalError(
            [
                Refusal(
                    CHAIN_ARGUMENT_UNKNOWN,
                    f"args.{unknown[0]}",
                    unknown[0],
                    "A chain takes select, exclude and full_refresh for its "
                    "transform, and skip_load, and nothing else.",
                    'Use --args \'{"select": "fct_orders+", "skip_load": true}\', '
                    "'{\"full_refresh\": true}' or no --args.",
                )
            ],
            f"chain_argument_unknown: args.{unknown[0]}",
            exit_code=2,
        )
    # Every argument is checked before load spends anything.
    without_load = skip_load(arguments)
    building = {k: v for k, v in arguments.items() if k != SKIP_LOAD_ARGUMENT}
    transform.full_refresh(arguments)
    if transform.selection(arguments):
        context.warehouse.refuse_partial_build()
    start = transform.refuse_without_baseline(context, arguments)
    # So is the served generation the build will start from: a refusal at
    # prepare_lake would otherwise come after every source has loaded.
    context.warehouse.refuse_unreadable_served_generation(context)
    if without_load:
        refuse_scheduled(context)
        load.refuse_unless_complete(context)
    elif start is not None:
        # Without a load the build's own select step is early enough.
        transform.refuse_changed_project(context, start)
    catalog_ran = False
    try:
        for name in JOBS:
            if name == "prune" and context.connection.execute(
                "select trigger from run where id = %s", (context.run_id,)
            ).fetchone() == ("bench",):
                return
            if name == "load" and without_load:
                context.record_step(
                    LOAD_STEP,
                    "ops",
                    started_at=datetime.now(UTC),
                    wall_ms=0,
                    status="skipped",
                    detail={SKIP_LOAD_ARGUMENT: True},
                )
                continue
            context.args = building if name == "transform" else {}
            find_job(name, context.project.root)(context)
            catalog_ran = catalog_ran or name == "catalog"
            if name == "publish":
                load.mark_records_served(context)
                serving_tables.after_publish(context)
                record_orphans(context)
    except Exception:
        # dbt writes a model before it tests it: a later run builds on the rows
        # a failed build left, so what they may hold is kept with this run.
        if name == "transform":
            policy_tag_lineage.record_failed_build(context)
        # A failed chain still moves the quality score: its failing tests and
        # unbuilt models show at once. A passed chain scored after catalog.
        # The catalog job scored already when only prune failed: not twice.
        if not catalog_ran:
            quality_score.after_run(context)
        raise
    finally:
        context.args = arguments
    started, tick = datetime.now(UTC), time.monotonic()
    try:
        find_job("report_previews", context.project.root)(context)
    except Exception as error:
        context.record_step(
            "report_previews",
            "preview",
            started_at=started,
            wall_ms=int((time.monotonic() - tick) * 1000),
            status="failed",
            detail={"code": "preview_unavailable", "cause": type(error).__name__},
        )
        report(
            Outcome(
                "report_previews",
                context.run_id,
                "failed",
                started,
                datetime.now(UTC),
                None,
            ),
            os.environ,
        )


def skip_load(arguments: Mapping[str, object]) -> bool:
    """The skip_load argument, a JSON boolean; absent is false."""
    value = arguments.get(SKIP_LOAD_ARGUMENT, False)
    if not isinstance(value, bool):
        raise RefusalError(
            [
                Refusal(
                    CHAIN_SKIP_LOAD_INVALID,
                    f"args.{SKIP_LOAD_ARGUMENT}",
                    repr(value)[:256],
                    "skip_load is true or false.",
                    'Use --args \'{"select": "fct_orders+", "skip_load": true}\' '
                    "to build from the rows already loaded.",
                )
            ],
            f"{CHAIN_SKIP_LOAD_INVALID}: args.{SKIP_LOAD_ARGUMENT} "
            "is not true or false",
            exit_code=2,
        )
    return value


def refuse_scheduled(context: JobContext) -> None:
    """A run the schedule counts as its own must have loaded."""
    if context.connection.execute(
        "select trigger from run where id = %s", (context.run_id,)
    ).fetchone() != ("schedule",):
        return
    raise RefusalError(
        [
            Refusal(
                CHAIN_SKIP_LOAD_INVALID,
                f"args.{SKIP_LOAD_ARGUMENT}",
                "schedule",
                "A scheduled chain always loads its sources.",
                "Leave out --trigger schedule, or skip_load.",
            )
        ],
        f"{CHAIN_SKIP_LOAD_INVALID}: a scheduled chain always loads",
        exit_code=2,
    )


def record_orphans(context: JobContext) -> None:
    """Orphan diagnostics never stop the build after its marts were published."""
    started, tick = datetime.now(UTC), time.monotonic()
    try:
        find_job("records_orphans", context.project.root)(context)
    except Exception:
        # The normal job records calculation failures itself. Import or step
        # recording failures still need evidence without stopping catalog/prune.
        try:
            context.record_step(
                "records_orphans",
                "ops",
                started_at=started,
                wall_ms=round((time.monotonic() - tick) * 1000),
                status="failed",
                detail={"types": {}, "error": {"code": "records.orphans_failed"}},
            )
        except Exception:
            # Fixed text only: a database exception can contain credentials.
            print("mbr: records.orphans_report_failed", file=sys.stderr)
        else:
            print("mbr: records.orphans_failed", file=sys.stderr)
        # LockLost derives from BaseException and deliberately still stops work.
