import uuid
from datetime import UTC, datetime
from decimal import Decimal

import pytest
from psycopg.types.json import Jsonb
from runner_support import GIT_SHA

from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.run_schemas import (
    ServedRun,
    newest_nonempty,
    replay_publications,
)


@pytest.mark.parametrize(
    "case",
    [
        "repeat",
        "rollback",
        "rollback_publish",
        "empty",
        "bench",
        "legacy",
        "marker_new",
        "marker_old",
    ],
)
def test_replay_publication_steps(context: JobContext, case: str) -> None:

    a, b, c, d = (str(uuid.uuid4()) for _ in range(4))

    def record(
        kind: str,
        run_id: str,
        *,
        empty: bool = False,
        bench: bool = False,
        legacy: bool = False,
    ) -> None:
        job = records.start_run(
            context.connection,
            job="bench" if bench else "noop",
            trigger="bench" if bench else "manual",
            scale=Decimal("0.05") if bench else None,
            git_sha=GIT_SHA,
        )
        detail = (
            {"run_id": run_id}
            if legacy
            else {"run_id": run_id, "marts": [] if empty else ["fct"], "empty": empty}
        )
        records.insert_step(
            context.connection,
            run_id=job,
            name=kind,
            kind=kind,
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed",
            detail=detail,
        )

    record("publish", a)
    record("publish", b)
    expected, marker = [b, a], None
    if case == "repeat":
        record("publish", a)
        expected = [a, b]
    elif case in {"rollback", "rollback_publish"}:
        record("publish", c)
        record("rollback", b)
        if case == "rollback_publish":
            record("publish", d)
            expected = [d, b, a]
    elif case == "empty":
        record("publish", c, empty=True)
        expected = [c, b, a]
    elif case == "bench":
        record("publish", c, bench=True)
        record("rollback", a, bench=True)
    elif case == "legacy":
        record("publish", c, legacy=True)
        expected = [c, b, a]
    elif case.startswith("marker"):
        marker = ServedRun(d if case == "marker_new" else a, False, ("fct",))
        expected = [d, b, a] if case == "marker_new" else [a]
    before = context.connection.execute("select count(*) from run_step").fetchone()
    history = replay_publications(context.connection, marker)
    assert [run.run_id for run in history] == expected
    if case in {"legacy", "empty"}:
        assert newest_nonempty(history) == b
        assert history[0].marts == ()
    assert (
        context.connection.execute("select count(*) from run_step").fetchone() == before
    )


@pytest.mark.parametrize(
    "kind,detail",
    [
        ("publish", {}),
        ("rollback", {}),
        ("publish", None),
        ("publish", "x"),
        ("publish", {"run_id": None}),
        ("publish", {"run_id": "../x"}),
        ("publish", {"run_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "marts": None}),
        ("publish", {"run_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "marts": "fct"}),
        (
            "publish",
            {"run_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "marts": [None]},
        ),
        ("publish", {"run_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "empty": "no"}),
    ],
)
def test_malformed_replay_row_names_its_step(
    context: JobContext, kind: str, detail: object
) -> None:
    row = context.connection.execute(
        "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
        "values (%s,'planted',%s,clock_timestamp(),0,'passed',%s) returning id",
        (context.run_id, kind, Jsonb(detail)),
    ).fetchone()
    assert row is not None
    with pytest.raises(WarehouseError, match=f"publish_history_invalid: step {row[0]}"):
        replay_publications(context.connection)
