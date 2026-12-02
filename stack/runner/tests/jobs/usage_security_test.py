import psycopg
import pytest
from testkit.postgres import Database


def test_the_jobs_role_reaches_audit_event_only_through_the_rollup(
    database: Database,
) -> None:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as jobs:
        for statement in (
            "select count(*) from audit_event",
            "select * from usage_read",
            "select * from usage_day",
            "select * from usage_rollup_state",
            "insert into usage_read (day, resource_kind, resource_key, "
            "principal_kind, principal_id, door, reads) values "
            "(current_date, 'dataset', 'x', 'person', 'p', 'web', 1)",
            "update usage_rollup_state set last_audit_id = 0",
            "delete from usage_day",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                jobs.execute(statement)
        assert jobs.execute("select public.usage_rollup()").fetchone() is not None
