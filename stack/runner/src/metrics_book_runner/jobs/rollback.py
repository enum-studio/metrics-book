"""Reconcile unresolved warehouse switches before choosing another rollback."""

import logging
import time
from datetime import UTC, datetime
from typing import NoReturn

from metrics_book.output.codes import (
    EXPORT_UNSEALED_GENERATION,
    POLICY_TAGS_ROLLBACK_UNRECORDED,
    ROLLBACK_BEFORE_UPGRADE,
)
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.jobs.publish import (
    abandon_unless_switched,
    record_cleanup,
    record_intent,
)
from metrics_book_runner.ops.results import record_result
from metrics_book_runner.records import ROLLBACK_SWITCH_UNCERTAIN
from metrics_book_runner.warehouses import (
    SwitchOutcomeUnknownError,
    WarehouseError,
    WarehouseRefusal,
)
from metrics_book_runner.warehouses.run_schemas import ReplayPublication


class RollbackError(Exception):
    pass


def run(context: JobContext) -> None:
    switch_started = False
    try:
        context._confirm_locks("rollback")
        started_at, start = datetime.now(UTC), time.monotonic()
        saved = context.connection.execute(
            "select s.run_id::text,s.detail from run_step s "
            "join run r on r.id=s.run_id "
            "where s.kind='ops' and s.name='rollback_target' and r.trigger <> 'bench' "
            "and not exists (select 1 from run_step done "
            "join run done_run on done_run.id=done.run_id "
            "where done_run.trigger <> 'bench' and done.kind='rollback' "
            "and done.status='passed' and done.id>s.id) "
            "and not exists (select 1 from run_step published "
            "join run publisher on publisher.id=published.run_id "
            "where publisher.trigger <> 'bench' and published.kind='publish' "
            "and published.status='passed' "
            "and published.id>s.id) order by s.id desc limit 1"
        ).fetchone()
        actual = context.warehouse.current_run()
        intent = None
        if saved is not None:
            try:
                current, target = saved[1]["current"], saved[1]["target"]
            except (KeyError, TypeError):
                raise RollbackError("rollback_intent") from None
            if not isinstance(current, str) or not isinstance(target, str):
                raise RollbackError("rollback_intent")
            intent = (current, target)
        landed = intent is not None and actual == intent[1] and intent[0] != intent[1]
        baseline = intent[0] if intent is not None and landed else actual
        expected = context.args.get("expected_run_id")
        if baseline is None or expected != baseline:
            _refuse_run_changed(context, expected, baseline, intent if landed else None)
        if landed and saved is not None and intent is not None:
            current, target = intent
            intent_run_id = str(saved[0])
        else:
            try:
                current, target = context.warehouse.rollback_target()
            except WarehouseError:
                raise RollbackError("rollback_unavailable") from None
            if current != expected:
                _refuse_run_changed(context, expected, current)
            intent_run_id = context.run_id
            context.record_step(
                "rollback_target",
                "ops",
                started_at=started_at,
                wall_ms=0,
                status="passed",
                detail={"current": current, "target": target},
            )
        actual = context.warehouse.current_run()
        if actual not in {current, target}:
            raise RollbackError("rollback_conflict")
        # A target with no lineage record would refuse every data exit once
        # served, so it is refused before any intent or switch. A switch that
        # already landed is still recorded. A target the run ledger lacks is
        # refused in every project, tagless ones included: its intent cannot
        # be recorded (publish_intent_record), so it gets the same structured
        # refusal rather than a bare rollback_failed (round 7, general L3).
        if actual != target and _missing_from_ledger(context, target):
            _refuse_unrecorded(context, target, ledger=True)
        if actual != target and _unrecorded(context, target):
            _refuse_unrecorded(context, target)
        # The target's tags and flags apply from before the switch, beside
        # those of the run the ledger still names (publish.record_intent).
        record_intent(context, target, started_at)
        # Persist before crossing the store boundary: even a lost session leaves
        # an honest warning, preserved when orphan cleanup fails this run.
        context._confirm_locks("rollback")
        context.connection.execute(
            "update run set error=%s where id=%s",
            (ROLLBACK_SWITCH_UNCERTAIN, context.run_id),
        )
        switch_started = True
        try:
            served = context.warehouse.rollback(expected=(current, target))
        except WarehouseRefusal as error:
            # The warehouse refused before switching: say why, never that the
            # switch may have landed, also when the lock is lost below.
            if abandon_unless_switched(context, target, started_at, actual, error):
                switch_started = False
            if error.code not in {EXPORT_UNSEALED_GENERATION, ROLLBACK_BEFORE_UPGRADE}:
                raise
            record_result(
                context,
                [],
                checks=[
                    {
                        "code": error.code,
                        "field": error.field,
                        "value": error.value,
                        "rule": error.rule,
                        "suggestion": error.suggestion,
                        "passed": False,
                        "evidence": "failed",
                    }
                ],
            )
            raise RollbackError(error.code) from None
        except WarehouseError as error:
            # A failed copy is a plain warehouse error. The intent is cleared
            # only while the warehouse still serves what it served before, and
            # then the rollback failed rather than may have landed.
            if abandon_unless_switched(context, target, started_at, actual, error):
                switch_started = False
            raise

        with context.connection.transaction():
            context.record_step(
                "rollback",
                "rollback",
                started_at=started_at,
                wall_ms=round((time.monotonic() - start) * 1000),
                status="passed",
                detail={"run_id": served, "intent_run_id": intent_run_id},
            )
            record_result(
                context,
                [
                    {
                        "kind": "rollback",
                        "name": "warehouse",
                        "values": {
                            "run_id": served,
                            "outcome": "already_served"
                            if actual == target
                            else "served",
                        },
                    }
                ],
            )
        switch_started = False
        warehouse = context.warehouse
        if isinstance(warehouse, ReplayPublication):
            try:
                record_cleanup(
                    context, "rollback_cleanup", served, warehouse.cleanup_stage
                )
            except LockLost:
                logging.getLogger(__name__).warning(
                    "Rollback committed; lock lost during cleanup for run %s", served
                )
    except LockLost:
        if switch_started:
            raise RollbackError(ROLLBACK_SWITCH_UNCERTAIN) from None
        raise
    except RollbackError:
        raise
    except WarehouseError as error:
        code = str(error)
        if code == "prune_locks":
            code = "rollback_locks"
        elif code not in {
            "rollback_conflict",
            "rollback_empty_target",
            "rollback_unavailable",
        }:
            code = ROLLBACK_SWITCH_UNCERTAIN if switch_started else "rollback_failed"
        if isinstance(error, SwitchOutcomeUnknownError):
            code = ROLLBACK_SWITCH_UNCERTAIN
        raise RollbackError(code) from None
    except Exception:
        code = ROLLBACK_SWITCH_UNCERTAIN if switch_started else "rollback_failed"
        raise RollbackError(code) from None


def _unrecorded(context: JobContext, run_id: str) -> bool:
    """Whether the api would refuse `run_id` once served: its
    policy_tag_lineage step left no record, or the ledger does not hold it, in
    a project that declares a policy tag (a policy_tag node, or a record that
    says a column declares one), as lineage-flags.ts decides."""
    row = context.connection.execute(
        "select not exists(select from policy_tag_lineage where run_id::text = %s) "
        "and (exists(select from catalog_node where kind = 'policy_tag') "
        "or exists(select from policy_tag_lineage where declares_tags))",
        (run_id,),
    ).fetchone()
    return row is not None and row[0] is True


def _missing_from_ledger(context: JobContext, run_id: str) -> bool:
    """Whether the run ledger lacks `run_id`, as after an app database
    restore to a backup older than the generation."""
    row = context.connection.execute(
        "select not exists(select from run where id::text = %s)", (run_id,)
    ).fetchone()
    return row is not None and row[0] is True


def _refuse_unrecorded(
    context: JobContext, target: str, *, ledger: bool = False
) -> NoReturn:
    record_result(
        context,
        [],
        checks=[
            {
                "code": POLICY_TAGS_ROLLBACK_UNRECORDED,
                "field": "target_run_id",
                "value": target,
                "rule": (
                    "A rollback serves only a run the run ledger holds: the "
                    "switch must first record its intent against the run, and "
                    "the app database has no row for this one."
                    if ledger
                    else "A rollback serves only a run its policy_tag_lineage "
                    "step recorded: every data exit refuses a served run with "
                    "no record in a project that declares a policy tag."
                ),
                "passed": False,
                "evidence": "failed",
                "suggestion": (
                    "Publish a new run with mb run chain instead; generations "
                    "from before the lineage step, or missing from the run "
                    "ledger, cannot be rolled back to."
                ),
            }
        ],
    )
    raise RollbackError(POLICY_TAGS_ROLLBACK_UNRECORDED)


def _refuse_run_changed(
    context: JobContext,
    expected: object,
    baseline: str | None,
    landed: tuple[str, str] | None = None,
) -> NoReturn:
    record_result(
        context,
        [],
        checks=[
            {
                "code": "rollback_run_changed",
                "field": "expected_run_id",
                "value": baseline,
                "rule": (
                    f"Rollback from {landed[0]} to {landed[1]} landed "
                    "without a record; confirm its original run."
                    if landed is not None
                    else f"The current run must equal expected run {expected}."
                ),
                "passed": False,
                "evidence": "failed",
                "suggestion": (
                    f"Pass --expect {baseline} to confirm the landed rollback."
                    if landed is not None
                    else f"Decide again, then pass --expect {baseline} "
                    "to undo the served run."
                    if baseline is not None
                    else "No run is served. Publish a successful run and decide again."
                ),
            }
        ],
    )
    raise RollbackError("rollback_run_changed")
