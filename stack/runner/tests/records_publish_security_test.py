from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb
from testkit.postgres import Database

from metrics_book.record_publish import record_source
from metrics_book_runner.jobs.load import write_record_inputs


def add_record(
    connection: psycopg.Connection[tuple[Any, ...]],
    name: str,
    record_id: UUID,
    fields: list[dict[str, object]],
    values: dict[str, object],
    *,
    published: bool = True,
    author: str = "author",
) -> None:
    connection.execute(
        "insert into record_type(name,entity,key,fields,edit,publish,deployed_at) "
        "values(%s,'customers','customer_id',%s,'own',%s,now())",
        (name, Jsonb(fields), published),
    )
    connection.execute(
        "insert into record(id,type,entity_key,created_by,created_by_kind) "
        "values(%s,%s,'C-1','author','person')",
        (record_id, name),
    )
    connection.execute(
        "insert into record_version(record_id,version,fields,author) "
        "values(%s,1,%s,%s)",
        (record_id, Jsonb(values), author),
    )


@pytest.mark.parametrize(
    ("published", "hidden", "retired", "visible"),
    [
        (True, False, False, True),
        (False, False, False, False),
        (True, True, False, False),
        (True, False, True, False),
    ],
)
def test_jobs_read_only_the_current_publishable_record(
    testkit_postgres: Database,
    published: bool,
    hidden: bool,
    retired: bool,
    visible: bool,
) -> None:
    name, record_id = "note_" + uuid4().hex, uuid4()
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        connection.execute("set local role migrator")
        add_record(
            connection,
            name,
            record_id,
            [{"name": "text", "type": "text", "max": 280}],
            {"text": "old"},
            published=published,
            author="first_author",
        )
        connection.execute(
            "insert into record_version(record_id,version,fields,author,hidden) "
            "values(%s,2,%s,'latest_author',%s)",
            (record_id, Jsonb({"text": "current"}), hidden),
        )
        if retired:
            connection.execute(
                "update record_type set retired_at=now() where name=%s",
                (name,),
            )
        connection.execute("set local role jobs_rw")
        rows = connection.execute(
            "select id,type,entity_key,fields,author,created_at,updated_at "
            "from record_published where type=%s",
            (name,),
        ).fetchall()
        assert len(rows) == int(visible)
        if visible:
            assert rows[0][:5] == (
                record_id,
                name,
                "C-1",
                {"text": "current"},
                "latest_author",
            )
            assert rows[0][5] <= rows[0][6]
        for statement in (
            "select * from record_type",
            "select * from record",
            "select * from record_version",
        ):
            with (
                pytest.raises(psycopg.errors.InsufficientPrivilege),
                connection.transaction(),
            ):
                connection.execute(statement.encode())
        privileges = ("INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER")
        for privilege in privileges:
            assert connection.execute(
                "select has_table_privilege(current_user,'record_published',%s)",
                (privilege,),
            ).fetchone() == (False,)


def test_removed_fields_do_not_cross_the_published_view(
    testkit_postgres: Database,
) -> None:
    name, record_id = "note_" + uuid4().hex, uuid4()
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        connection.execute("set local role migrator")
        add_record(
            connection,
            name,
            record_id,
            [{"name": "text", "type": "text", "max": 280}],
            {"text": "removed"},
        )
        connection.execute("update record_type set fields='[]' where name=%s", (name,))
        connection.execute("set local role jobs_rw")
        assert connection.execute(
            "select fields from record_published where type=%s",
            (name,),
        ).fetchall() == [({},)]


def test_standard_sql_source_projects_only_declared_fields(
    testkit_postgres: Database, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    name, record_id = "note_" + uuid4().hex, uuid4()
    declared = [{"name": "text", "type": "text", "max": 280}]
    with psycopg.connect(testkit_postgres.url("migrator")) as connection:
        add_record(
            connection,
            name,
            record_id,
            [*declared, {"name": "removed", "type": "bool"}],
            {"text": "published", "removed": True},
        )
        connection.execute(
            "update record_type set fields=%s where name=%s",
            (Jsonb(declared), name),
        )
    monkeypatch.setenv("DATABASE_URL", testkit_postgres.url("jobs_rw"))
    directory = tmp_path / "records"
    assert write_record_inputs(directory, {name: declared}) == 1
    source = record_source(directory, {name: declared})
    (row,) = source.resources[name]
    assert row["_record_id"] == str(record_id)
    assert row["text"] == "published"
    assert set(row) == {
        "_record_id",
        "_entity_key",
        "_author",
        "_created_at",
        "_updated_at",
        "text",
    }


@pytest.mark.parametrize("narrow", [{}, {"country": "DK"}])
@pytest.mark.parametrize("remove_split", [False, True])
def test_period_publishes_only_declared_fields_and_period_metadata(
    testkit_postgres: Database,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    narrow: dict[str, str],
    remove_split: bool,
) -> None:
    name, record_id = "budget_" + uuid4().hex, uuid4()
    declared = [{"name": "value", "type": "number", "scale": 2}]
    year = date.today().year + 5
    start, end = date(year, 1, 1), date(year, 1, 31)
    with psycopg.connect(testkit_postgres.url("migrator")) as connection:
        connection.execute(
            "insert into record_type(name,attach,fields,edit,publish,deployed_at) "
            "values(%s,%s,%s,'role',true,now())",
            (
                name,
                Jsonb(
                    {
                        "metrics": [{"metric": "net_sales", "dataset": "orders"}],
                        "date": "period",
                        "split_by": {"net_sales": ["country"]},
                    }
                ),
                Jsonb(declared),
            ),
        )
        connection.execute(
            "insert into record(id,type,attach_metric,attach_from,attach_to,"
            "attach_grain,narrow,created_by,created_by_kind) "
            "values(%s,%s,'net_sales',%s,%s,'month',%s,'author','person')",
            (record_id, name, start, end, Jsonb(narrow)),
        )
        connection.execute(
            "insert into record_version(record_id,version,fields,author) "
            "values(%s,1,%s,'author')",
            (record_id, Jsonb({"value": 1200.25})),
        )
    if remove_split:
        with psycopg.connect(testkit_postgres.url("migrator")) as connection:
            connection.execute(
                "update record_type set attach=attach-'split_by' where name=%s", (name,)
            )
    monkeypatch.setenv("DATABASE_URL", testkit_postgres.url("jobs_rw"))
    directory = tmp_path / "records"
    assert write_record_inputs(directory, {name: declared}) == 1
    source = record_source(directory, {name: declared}, period_types={name})
    (row,) = source.resources[name]
    assert row == {
        "_record_id": str(record_id),
        "_entity_key": None,
        "_author": "author",
        "_created_at": row["_created_at"],
        "_updated_at": row["_updated_at"],
        "_attach_metric": "net_sales",
        "_period_start": start,
        "_period_end": end,
        "_grain": "month",
        "_split_dimension": "country" if narrow else None,
        "_split_value": narrow.get("country"),
        "value": Decimal("1200.25"),
    }
    assert set(source.resources[name].compute_table_schema()["columns"]) == set(row)


def test_only_a_record_write_raises_a_version(testkit_postgres: Database) -> None:
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        connection.execute("insert into record_publish_change values('x',1,now(),0,0)")
        for role, statement in (
            ("jobs_rw", "insert into record_publish_change values('y',1,now(),0,0)"),
            ("jobs_rw", "update record_publish_change set version=version+1"),
            ("jobs_rw", "delete from record_publish_change"),
            ("api_rw", "select * from record_publish_change"),
            ("api_rw", "update record_publish_change set requested_version=0"),
        ):
            connection.execute(f"set local role {role}".encode())
            with (
                pytest.raises(psycopg.errors.InsufficientPrivilege),
                connection.transaction(),
            ):
                connection.execute(statement.encode())
            connection.execute("reset role")
        # jobs_rw may answer a version, never one that was not saved.
        connection.execute("set local role jobs_rw")
        for column in ("requested_version", "served_version"):
            with (
                pytest.raises(psycopg.errors.CheckViolation),
                connection.transaction(),
            ):
                connection.execute(
                    f"update record_publish_change set {column}=2 where type='x'"
                )
            connection.execute(
                f"update record_publish_change set {column}=1 where type='x'"
            )
