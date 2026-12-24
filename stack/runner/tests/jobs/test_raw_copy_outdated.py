"""Whether a cloud warehouse built the served run after the last whole copy_raw, asked
of the real app database."""

import json
from uuid import UUID, uuid4

import psycopg
import pytest
from testkit.postgres import Database

from metrics_book_runner.warehouses import raw_copies
from metrics_book_runner.warehouses.raw_copies import (
    PREPARE_STEP,
    RESULT_STEP,
    START_STEP,
)

SHA = "0" * 40
CLOUD = ("chain", PREPARE_STEP, "passed", {})
PLAN = ("copy_raw", RESULT_STEP, "passed", {"plan": True})
START = ("copy_raw", START_STEP, "passed", {})
COPIED = ("copy_raw", RESULT_STEP, "passed", {"plan": False})
STOPPED = ("copy_raw", RESULT_STEP, "failed", {"plan": False})


@pytest.mark.parametrize(
    ("steps", "outdated"),
    [
        ((("chain", "lake_prepare", "passed", {}),), False),
        ((CLOUD,), True),
        ((("chain", PREPARE_STEP, "failed", {}),), False),
        ((CLOUD, PLAN), True),
        ((CLOUD, START, STOPPED), True),
        ((CLOUD, START, COPIED), False),
        # Every table was there already, so nothing was written.
        ((CLOUD, START, COPIED, COPIED), False),
        ((START, COPIED, CLOUD), True),
        ((CLOUD, START, COPIED, START, STOPPED), True),
        # Killed: it recorded that it began, and nothing after.
        ((CLOUD, START, COPIED, START), True),
        ((CLOUD, START, COPIED, START, STOPPED, START, COPIED), False),
        ((CLOUD, START, COPIED, PLAN), False),
    ],
    ids=[
        *("built on duckdb", "no copy", "refused build", "only a plan"),
        *("stopped", "copied", "nothing left", "built after the copy"),
        *("a later copy stopped", "a later copy was killed", "finished later"),
        "a later plan",
    ],
)
def test_the_served_run_is_newer_than_the_last_whole_copy(
    database: Database,
    steps: tuple[tuple[str, str, str, dict[str, bool]], ...],
    outdated: bool,
) -> None:
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        served: UUID | None = None
        for job, name, status, detail in steps:
            run = uuid4()
            owner.execute(
                "insert into run(id,job,trigger,git_sha,status) "
                "values(%s,%s,'manual',%s,'passed')",
                (run, job, SHA),
            )
            owner.execute(
                "insert into run_step"
                "(run_id,name,kind,started_at,wall_ms,status,detail) "
                "values(%s,%s,'ops',now(),1,%s,%s)",
                (run, name, status, json.dumps(detail)),
            )
            served = run if job == "chain" else served
    with psycopg.connect(database.url("jobs_rw")) as jobs:
        row = jobs.execute(
            raw_copies.OUTDATED, (served, PREPARE_STEP, RESULT_STEP, START_STEP)
        ).fetchone()
    assert (row is not None) is outdated
