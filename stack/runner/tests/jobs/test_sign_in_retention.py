from datetime import UTC, datetime, timedelta
from uuid import uuid4

import psycopg
import pytest
from jobs_support import Runs, steps
from testkit.postgres import Database

from metrics_book_runner.jobs import retention
from metrics_book_runner.lock import take_build_lock


def test_retention_hashes_old_refusals_and_records_the_daily_step(
    runs: Runs, database: Database
) -> None:
    address = f"{uuid4()}@retention.example.com"
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute(
            """insert into audit_event
               (at, principal_kind, principal_id, via, request_id, action,
                resource_kind, resource_id, decision, status)
               values (%s, 'person', %s, 'browser', %s, 'sign_in',
                       'person', 'sign_in', 'deny', 'refused')""",
            (datetime.now(UTC) - timedelta(days=91), address, uuid4()),
        )
    assert take_build_lock(runs.connection, 0)
    context = runs.start("retention")
    retention.run(context)
    recorded = [
        step for step in steps(context.run_id) if step.name == "sign_in_retention"
    ]
    assert len(recorded) == 1
    assert recorded[0].status == "passed"
    assert recorded[0].rows == 1
    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute(
            "select count(*) from audit_event where principal_id = %s", (address,)
        ).fetchone() == (0,)


def test_sign_in_retention_failure_keeps_completed_query_and_plan_retention(
    runs: Runs, database: Database
) -> None:
    request_id = uuid4()
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute(
            "insert into query_execution(request_id,sql,git_sha,at) "
            "values (%s,'select 1',repeat('a',40),now()-interval '31 days')",
            (request_id,),
        )
        run_id = connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values ('ops_explain','manual',repeat('a',40),'passed') returning id"
        ).fetchone()
        assert run_id is not None
        step_id = connection.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
            "values (%s,'plan','ops',now()-interval '31 days',0,'passed',"
            '\'{"plan":"private"}\') returning id',
            (run_id[0],),
        ).fetchone()
        assert step_id is not None
        connection.execute(
            "revoke execute on function anonymize_refused_sign_ins() from jobs_rw"
        )
    assert take_build_lock(runs.connection, 0)
    context = runs.start("retention")
    try:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            retention.run(context)
        with psycopg.connect(database.url("migrator")) as connection:
            assert connection.execute(
                "select count(*) from query_execution where request_id=%s",
                (request_id,),
            ).fetchone() == (0,)
            assert connection.execute(
                "select detail from run_step where id=%s", (step_id[0],)
            ).fetchone() == ({},)
        recorded = {step.name: step.status for step in steps(context.run_id)}
        assert recorded["retention"] == "passed"
        assert recorded["sign_in_retention"] == "failed"
    finally:
        with psycopg.connect(database.url("migrator")) as connection:
            connection.execute(
                "grant execute on function anonymize_refused_sign_ins() to jobs_rw"
            )


def test_retention_deletes_sync_callers_a_week_after_they_expire(
    runs: Runs, database: Database
) -> None:
    callers = []
    with psycopg.connect(database.url("migrator")) as connection:
        source = connection.execute(
            "insert into run(job,trigger,git_sha,status) "
            "values ('chain','manual',repeat('a',40),'passed') returning id"
        ).fetchone()
        assert source is not None
    with psycopg.connect(database.url("api_rw")) as connection:
        for _ in range(2):
            queued = connection.execute(
                "select sync_enqueue_manual('customers',repeat('b',64),%s,'run',null,"
                "'person','retention','browser','{\"kind\":\"session\",\"id\":\"s\"}',null,"
                "'served',false)",
                (source[0],),
            ).fetchone()
            assert queued is not None
            callers.append(queued[0])
    with psycopg.connect(database.url("postgres")) as connection:
        for caller, age in zip(
            callers, ("7 days 21 minutes", "6 days 23 hours"), strict=True
        ):
            connection.execute(
                "update sync_caller set created_at=created_at-%s::interval,"
                "expires_at=expires_at-%s::interval where job_request_id=%s",
                (age, age, caller),
            )
    assert take_build_lock(runs.connection, 0)
    context = runs.start("retention")
    retention.run(context)
    recorded = [
        step for step in steps(context.run_id) if step.name == "sync_caller_retention"
    ]
    assert [(step.status, step.rows) for step in recorded] == [("passed", 1)]
    with psycopg.connect(database.url("postgres")) as connection:
        assert connection.execute(
            "select job_request_id from sync_caller where job_request_id=any(%s)",
            (callers,),
        ).fetchall() == [(callers[1],)]


def test_retention_deletes_the_visits_opened_over_a_day_ago(
    runs: Runs, database: Database
) -> None:
    person = str(uuid4())
    old, today = uuid4(), uuid4()
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute(
            'insert into "user" (id, name, email, provider) values (%s, %s, %s, %s)',
            (person, "Example Buyer", f"{person}@example.com", "dev"),
        )
        for visit, age in ((old, "25 hours"), (today, "23 hours")):
            connection.execute(
                "insert into app_visit (person_id, app, id, part, permissions_digest,"
                " opened_at) values (%s, 'purchasing', %s, '', sha256('x'),"
                " now() - %s::interval)",
                (person, visit, age),
            )
    assert take_build_lock(runs.connection, 0)
    context = runs.start("retention")
    retention.run(context)
    recorded = [
        step for step in steps(context.run_id) if step.name == "app_visit_retention"
    ]
    assert [(step.status, step.rows) for step in recorded] == [("passed", 1)]
    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute(
            "select id from app_visit where person_id = %s", (person,)
        ).fetchall() == [(today,)]
