"""chain: load, transform, policy tag lineage, publish, catalog and prune in one run.

The catalog job scores quality after it publishes; a chain that fails scores
it before the failure ends the run.

A job that fails raises, which ends the chain and fails the run, so a run
whose load, dbt build or policy tag lineage step failed never reaches
publish. The lineage step writes the run's flags before publish, so no
generation is served before every data exit can read them.

A chain's arguments are transform's: its selection, {"select": ...,
"exclude": ...} in dbt's selector syntax, and {"full_refresh": true}, which
builds incremental models from nothing. The other jobs run with none.
"""

import os
import sys
import time
from datetime import UTC, datetime

from metrics_book.output.codes import CHAIN_ARGUMENT_UNKNOWN
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import find_job, quality_score, transform
from metrics_book_runner.report import Outcome, report

JOBS = ("load", "transform", "policy_tag_lineage", "publish", "catalog", "prune")


def run(context: JobContext) -> None:
    arguments = context.args
    if unknown := sorted(set(arguments) - set(transform.ARGUMENTS)):
        raise RefusalError(
            [
                Refusal(
                    CHAIN_ARGUMENT_UNKNOWN,
                    f"args.{unknown[0]}",
                    unknown[0],
                    "A chain takes select, exclude and full_refresh for its "
                    "transform, and nothing else.",
                    'Use --args \'{"select": "fct_orders+"}\', '
                    "'{\"full_refresh\": true}' or no --args.",
                )
            ],
            f"chain_argument_unknown: args.{unknown[0]}",
            exit_code=2,
        )
    # Both arguments are checked before load spends anything.
    transform.full_refresh(arguments)
    if transform.selection(arguments):
        context.warehouse.refuse_partial_build()
    # So is the served generation the build will start from: a refusal at
    # prepare_lake would otherwise come after every source has loaded.
    context.warehouse.refuse_unreadable_served_generation()
    catalog_ran = False
    try:
        for name in JOBS:
            if name == "prune" and context.connection.execute(
                "select trigger from run where id = %s", (context.run_id,)
            ).fetchone() == ("bench",):
                return
            context.args = arguments if name == "transform" else {}
            find_job(name, context.project.root)(context)
            catalog_ran = catalog_ran or name == "catalog"
            if name == "publish":
                record_orphans(context)
    except Exception:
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
