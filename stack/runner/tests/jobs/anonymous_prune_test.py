import uuid

import psycopg
import pytest
from testkit.postgres import Database

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.anonymous_prune import run
from metrics_book_runner.schedule import render_crontab


@pytest.mark.parametrize(
    "flag,file", [(False, False), (False, True), (True, False), (True, True)]
)
def test_prune_keeps_people_and_recent_rows_even_when_access_is_closed(
    context: JobContext,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    flag: bool,
    file: bool,
) -> None:
    for role in ("api_rw", "audit_writer"):
        with (
            psycopg.connect(database.url(role)) as web,
            pytest.raises(psycopg.errors.InsufficientPrivilege),
        ):
            web.execute("select prune_anonymous_history()")
    monkeypatch.setenv("ALLOW_ANONYMOUS_ACCESS", "1" if flag else "0")
    if file:
        (context.project.root / "access").mkdir(exist_ok=True)
        (context.project.root / "access/anonymous.yml").write_text(
            "version: 1\nroles: [viewer]\n"
        )
    identifiers = [str(uuid.uuid4()) for _ in range(6)]
    with psycopg.connect(database.url("migrator")) as owner:
        for request_id, kind, age in zip(
            identifiers,
            ["anonymous", "anonymous", "person", "anonymous", "anonymous", "anonymous"],
            [25, 23, 25, 25, 23, 25],
            strict=True,
        ):
            owner.execute(
                "insert into audit_event (principal_kind, principal_id, via, "
                "request_id, "
                "action, resource_kind, resource_id, decision, at) values "
                "(%s,'demo','api',%s,'query','dataset','sample','allow',"
                "now() - make_interval(hours => %s))",
                (kind, request_id, age),
            )
            if request_id in identifiers[:4]:
                owner.execute(
                    "insert into query_execution (request_id, sql, git_sha, at) values "
                    "(%s,'select 1','0123456789abcdef0123456789abcdef01234567',"
                    "now() - make_interval(hours => %s))",
                    (request_id, 23 if request_id == identifiers[3] else age),
                )
    try:
        run(context)
        with psycopg.connect(database.url("migrator")) as owner:
            expected = identifiers[1:4]
            assert sorted(
                str(row[0])
                for row in owner.execute(
                    "select request_id from query_execution "
                    "where request_id=any(%s::uuid[])",
                    (identifiers,),
                )
            ) == sorted(expected)
            expected = identifiers[1:5]
            assert sorted(
                str(row[0])
                for row in owner.execute(
                    "select request_id from audit_event "
                    "where request_id=any(%s::uuid[])",
                    (identifiers,),
                )
            ) == sorted(expected)
    finally:
        with psycopg.connect(database.url("migrator")) as owner:
            owner.execute(
                "delete from query_execution where request_id=any(%s::uuid[])",
                (identifiers,),
            )
            owner.execute(
                "delete from audit_event where request_id=any(%s::uuid[])",
                (identifiers,),
            )


def test_daily_prune_is_a_core_schedule() -> None:
    assert (
        "0 3 * * * mbr request anonymous_prune --trigger schedule --by schedule"
        in render_crontab([])
    )
