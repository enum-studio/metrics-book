from pathlib import Path

import psycopg
import pytest
from psycopg.types.json import Jsonb
from runner_support import steps, write_job
from testkit.postgres import Database

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import JobError, find_job


@pytest.mark.parametrize("expired_count", [0, 2])
def test_expiry_removes_only_expired_results_and_records_the_count(
    context: JobContext, database: Database, expired_count: int
) -> None:
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute("truncate query_result cascade")
        for index in range(expired_count + 1):
            age = "25 hours" if index < expired_count else "0 hours"
            result = connection.execute(
                "insert into query_result (principal_kind, principal_id, dataset, "
                "aql_hash, sql_hash, columns, total_rows, bytes, "
                "created_at, expires_at) "
                "values ('person', 'expiry', 'sales', 'a', 's', '[]', 1, 1, "
                "now() - %s::interval, now() - %s::interval + interval '24 hours') "
                "returning id",
                (age, age),
            ).fetchone()
            assert result is not None
            connection.execute(
                "insert into query_result_row "
                "(result_id, ordinal, cells, principal_kind, principal_id) "
                "values (%s, 0, '[42]', 'person', 'expiry')",
                result,
            )
            connection.execute(
                "insert into query_result_link "
                "(digest, result_id, principal_kind, principal_id, "
                "expires_at, connection) "
                "values (%s, %s, 'person', 'expiry', "
                "now() + interval '15 minutes', %s)",
                (
                    bytes([index]) * 32,
                    result[0],
                    Jsonb({"kind": "session", "id": "expiry"}),
                ),
            )
        live_id = result[0]

    find_job("expire_query_results", context.project.root)(context)

    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute("select id from query_result").fetchall() == [
            (live_id,)
        ]
        assert connection.execute(
            "select result_id, cells from query_result_row"
        ).fetchall() == [(live_id, [42])]
        assert connection.execute(
            "select result_id from query_result_link"
        ).fetchall() == [(live_id,)]
    recorded = steps(context)
    assert len(recorded) == 1
    step = recorded[0]
    assert (step["name"], step["kind"], step["status"], step["rows"]) == (
        "expire_query_results",
        "expire_results",
        "passed",
        expired_count,
    )
    assert step["wall_ms"] >= 0


def test_missing_expiry_function_raises_and_records_failure(
    context: JobContext, database: Database
) -> None:
    job = find_job("expire_query_results", context.project.root)
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        connection.execute(
            "alter function expire_query_results() rename to expiry_missing_for_test"
        )
        try:
            with pytest.raises(psycopg.errors.UndefinedFunction):
                job(context)
        finally:
            connection.execute(
                "alter function expiry_missing_for_test() "
                "rename to expire_query_results"
            )
    recorded = steps(context)
    assert len(recorded) == 1
    assert recorded[0]["status"] == "failed"
    assert recorded[0]["rows"] is None


def test_project_cannot_shadow_the_core_expiry_job(tmp_path: Path) -> None:
    write_job(tmp_path, "expire_query_results", "raise RuntimeError('project job')")
    with pytest.raises(JobError, match="takes the name of a core job"):
        find_job("expire_query_results", tmp_path)
