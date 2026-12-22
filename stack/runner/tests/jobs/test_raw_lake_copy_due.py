"""When a build copies the raw lake, asked of the real app database."""

from uuid import uuid4

import psycopg
import pytest
from testkit.postgres import Database

from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import raw_lake

SHA = "0" * 40


@pytest.mark.parametrize(
    ("steps", "due"),
    [
        ((), True),
        ((("manual", "passed", 8),), True),
        ((("manual", "passed", 3),), False),
        # A failed copy counts for nothing, but the next try waits a day.
        ((("manual", "passed", 8), ("schedule", "failed", 0.5)), False),
        ((("manual", "passed", 8), ("schedule", "failed", 2)), True),
        ((("schedule", "failed", 0.5),), False),
        # A bench run is neither a copy nor a try.
        ((("manual", "passed", 8), ("bench", "passed", 1)), True),
        ((("bench", "failed", 0.5),), True),
    ],
    ids=[
        "never",
        "a week ago",
        "days ago",
        "failed today",
        "failed days ago",
        "only failed today",
        "bench passed",
        "bench failed",
    ],
)
def test_a_copy_is_due_a_week_after_the_last_and_a_day_after_a_try(
    database: Database,
    context: JobContext,
    steps: tuple[tuple[str, str, float], ...],
    due: bool,
) -> None:
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        for trigger, status, days in steps:
            run = uuid4()
            bench = trigger == "bench"
            # The database holds a bench run to its own job and a scale.
            owner.execute(
                "insert into run(id,job,trigger,git_sha,status,scale) "
                "values(%s,%s,%s,%s,'passed',%s)",
                (
                    run,
                    "bench" if bench else "transform",
                    trigger,
                    SHA,
                    1 if bench else None,
                ),
            )
            owner.execute(
                "insert into run_step(run_id,name,kind,started_at,wall_ms,status) "
                "values(%s,%s,'dbt_build',now()-%s*interval '1 day',1,%s)",
                (run, raw_lake.STEP, days, status),
            )

    assert raw_lake.copy_is_due(context) is due
