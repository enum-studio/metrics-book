import json
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import psycopg
import pytest
import snowflake.connector
import sqlglot
from psycopg.sql import SQL, Identifier
from psycopg.types.json import Jsonb
from snowflake_support import SETTINGS, SwapStandInDriver
from snowflake_support import fakesnow as fakesnow
from testkit.postgres import Database

from metrics_book.project.warehouse_drops import DropEntry, write_drops
from metrics_book_runner import artifacts, records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import prune
from metrics_book_runner.lock import holds_run_locks
from metrics_book_runner.warehouses import PrunePlan, WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.pruning import Catalog, PruningWarehouse
from metrics_book_runner.warehouses.snowflake import SnowflakeWarehouse

MANIFEST = {"nodes": {}, "sources": {}, "macros": {}}
ENTRY = DropEntry("review", "reviewed removal", ("raw_old",), ())
OPAQUE = (
    "SHOW USER FUNCTIONS IN DATABASE",
    "SHOW USER PROCEDURES IN DATABASE",
    "SHOW STREAMS IN DATABASE",
    "SHOW TASKS IN DATABASE",
    "SHOW DYNAMIC TABLES IN DATABASE",
)


class PruneDriver(SwapStandInDriver):
    opaque = ""
    drop_error: int | None = None
    fail_drop_number: int | None = None
    drop_count = 0
    after_drop: Callable[[], None] | None = None
    execute_error: str = ""
    error_type: type[snowflake.connector.Error] = snowflake.connector.ProgrammingError
    clock_offset = timedelta()

    def __init__(self, connection: Any) -> None:
        super().__init__(connection)
        self.show_overrides: dict[str, list[dict]] = {}
        self.show_error = ""
        self.created_on: dict[tuple[str, str], datetime | None] = {}
        self.clock_rows: list[tuple] | None = None

    def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
        if statement == self.show_error:
            raise snowflake.connector.ProgrammingError("stand-in", errno=3001)
        if statement in self.show_overrides:
            return self.show_overrides[statement]
        # Fakesnow lacks these SHOW forms. Its catalog supplies actual objects.
        if statement == "SHOW TERSE OBJECTS IN DATABASE":
            rows = self.execute(
                "select table_schema, table_name, table_type "
                "from information_schema.tables union all "
                "select table_schema, table_name, 'VIEW' from information_schema.views"
            )
            return [
                {
                    "schema_name": schema,
                    "name": name,
                    "kind": "VIEW" if kind == "VIEW" else "TABLE",
                    # Fakesnow reports epoch times; its clock dates real test DDL.
                    "created_on": self.created_on.get(
                        (schema, name), datetime(1970, 1, 1, tzinfo=UTC)
                    ),
                }
                for schema, name, kind in rows
            ]
        if statement == "SHOW VIEWS IN DATABASE":
            return [
                {"schema_name": schema, "name": name, "text": text}
                for schema, name, text in self.execute(
                    "select table_schema, table_name, view_definition "
                    "from information_schema.views"
                )
            ]
        if statement in OPAQUE or statement == "SHOW PROCEDURES IN DATABASE":
            return (
                [{"schema_name": "OPERATOR", "name": "OPAQUE"}]
                if (statement == self.opaque)
                else []
            )
        return super().show(statement, parameters)

    def execute(self, statement: str, parameters: tuple = ()) -> list[tuple]:
        if statement == self.execute_error:
            raise self.error_type("stand-in", errno=3001)
        if statement == "SELECT CURRENT_TIMESTAMP()" and self.clock_rows is not None:
            return self.clock_rows
        if self.drop_error is not None and statement.startswith("DROP "):
            raise snowflake.connector.ProgrammingError(
                "stand-in", errno=self.drop_error
            )
        if statement.startswith("DROP SCHEMA") and statement.endswith(" RESTRICT"):
            # Fakesnow adds CASCADE to schema drops, making RESTRICT invalid SQL.
            statement = statement.removesuffix(" RESTRICT")
        is_drop = statement.startswith(("DROP TABLE", "DROP VIEW"))
        if is_drop:
            self.drop_count += 1
            if self.drop_count == self.fail_drop_number:
                raise snowflake.connector.ProgrammingError("stand-in", errno=1003)
        rows = super().execute(statement, parameters)
        if statement.startswith(("CREATE TABLE", "CREATE VIEW", "CREATE OR REPLACE")):
            created = sqlglot.parse_one(statement, read="snowflake").find(
                sqlglot.exp.Table
            )
            assert created is not None
            self.created_on[created.db, created.name] = super().execute(
                "SELECT CURRENT_TIMESTAMP()"
            )[0][0]
        if statement == "SELECT CURRENT_TIMESTAMP()":
            return [(rows[0][0] + self.clock_offset,)]
        if is_drop and self.after_drop is not None:
            callback, self.after_drop = self.after_drop, None
            callback()
        return rows


class PruneWarehouse(SnowflakeWarehouse):
    def __init__(self, connection: Any) -> None:
        super().__init__(**SETTINGS)
        self.driver = PruneDriver(connection)

    def driver_for(self, user: str, role: str, key_variable: str) -> PruneDriver:
        assert (user, role, key_variable) == (
            self.owner_user,
            self.owner_role,
            "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
        )
        return self.driver


@pytest.fixture
def pruning(fakesnow: Any, context: JobContext) -> PruneWarehouse:
    adapter = PruneWarehouse(fakesnow)
    adapter.bind_run(context.connection, context.run_id)
    for statement in (
        'DROP SCHEMA IF EXISTS "RAW_OLD" CASCADE',
        'DROP SCHEMA IF EXISTS "raw_old" CASCADE',
        'DROP SCHEMA IF EXISTS "OPERATOR" CASCADE',
        'DROP SCHEMA IF EXISTS "STAGING" CASCADE',
        'CREATE SCHEMA "RAW_OLD"',
        'CREATE TABLE "RAW_OLD"."ORDERS" AS SELECT 42 AS ID',
        'CREATE TABLE "RAW_OLD"."_DLT_VERSION" ("VERSION" INT, "SCHEMA" TEXT)',
        "INSERT INTO RAW_OLD._DLT_VERSION VALUES "
        '(1, \'{"tables":{"orders":{},"_dlt_version":{}}}\')',
    ):
        adapter.driver.execute(statement)
    return adapter


def plan(adapter: PruneWarehouse, entry: DropEntry = ENTRY) -> PrunePlan:
    return adapter.plan_prune(entry, MANIFEST, frozenset())


def test_uppercase_review_plans_and_repeats(pruning: PruneWarehouse) -> None:
    reviewed = plan(pruning)
    assert reviewed.exclusions == ()
    assert reviewed.statements == (
        'DROP TABLE IF EXISTS "RAW_OLD"."ORDERS" RESTRICT',
        'DROP TABLE IF EXISTS "RAW_OLD"."_DLT_VERSION" RESTRICT',
    )
    assert reviewed.retained_schemas == ("raw_old",)
    pruning.apply_prune(reviewed)
    assert pruning.driver.show("SHOW SCHEMAS")
    repeated = plan(pruning)
    assert repeated.statements == repeated.exclusions == ()
    pruning.apply_prune(repeated)
    assert pruning.driver.compute and all(
        call == ("compute_wh",) for call in pruning.driver.compute
    )


@pytest.mark.parametrize(
    "schema,name", [("raw_old", "orders"), ("RAW_OLD", "orders"), ("Raw_Old", "ORDERS")]
)
def test_quoted_case_blocks(pruning: PruneWarehouse, schema: str, name: str) -> None:
    pruning.driver.execute('DROP SCHEMA "RAW_OLD" CASCADE')
    pruning.driver.execute(
        SQL("CREATE SCHEMA IF NOT EXISTS {}").format(Identifier(schema)).as_string()
    )
    pruning.driver.execute(
        SQL("CREATE TABLE {} AS SELECT 1 AS ID")
        .format(Identifier(schema, name))
        .as_string()
    )
    reviewed = plan(pruning)
    assert ("prune_case_mismatch", schema + "." + name) in reviewed.exclusions
    assert not reviewed.statements
    with pruning.prune_session(write=False) as connection:
        catalog = pruning.prune_catalog(connection, resolve_dependencies=False)
        assert (
            schema.lower() if schema.isupper() else schema,
            name.lower() if name.isupper() else name,
        ) in catalog.relations


def test_dependent_view_blocks(pruning: PruneWarehouse) -> None:
    original = plan(pruning)
    pruning.driver.execute('CREATE SCHEMA "OPERATOR"')
    pruning.driver.execute(
        'CREATE VIEW "OPERATOR"."LIVE" AS SELECT * FROM "RAW_OLD"."ORDERS"'
    )
    reviewed = plan(pruning)
    assert reviewed.exclusions == (("prune_dependent", "operator.live"),)
    assert not reviewed.statements
    with pytest.raises(WarehouseError, match=r"^prune_changed$"):
        pruning.apply_prune(original)


@pytest.mark.parametrize("kind", OPAQUE)
def test_unresolved_kind_blocks(pruning: PruneWarehouse, kind: str) -> None:
    pruning.driver.opaque = kind
    reviewed = plan(pruning)
    assert reviewed.exclusions == (("prune_unresolved_dependent", "OPERATOR.OPAQUE"),)
    assert not reviewed.statements
    with pruning.prune_session(write=False) as connection:
        assert pruning.prune_catalog(connection, resolve_dependencies=False).relations


def test_unlisted_table_blocks_schema(pruning: PruneWarehouse) -> None:
    pruning.driver.execute("CREATE TABLE RAW_OLD.PERSONAL AS SELECT 1 AS ID")
    reviewed = plan(pruning)
    assert reviewed.exclusions == (("prune_unlisted_object", "raw_old.personal"),)
    assert not reviewed.statements


def test_lost_locks_refuse_plan_and_apply(pruning: PruneWarehouse) -> None:
    reviewed = plan(pruning)
    assert pruning._run_connection is not None
    pruning._run_connection.execute("select pg_advisory_unlock_all()")
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        plan(pruning)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        pruning.apply_prune(reviewed)
    assert pruning.driver.execute('SELECT * FROM "RAW_OLD"."ORDERS"') == [(42,)]


@pytest.mark.parametrize(
    "errno,code", [(3001, "prune_privilege"), (1003, "prune_apply_dependency")]
)
def test_drop_errors_refuse(pruning: PruneWarehouse, errno: int, code: str) -> None:
    reviewed = plan(pruning)
    pruning.driver.drop_error = errno
    with pytest.raises(WarehouseError, match="^" + code + "$"):
        pruning.apply_prune(reviewed)
    assert pruning.driver.execute('SELECT * FROM "RAW_OLD"."ORDERS"') == [(42,)]


def test_reviewed_view_drops(pruning: PruneWarehouse) -> None:
    pruning.driver.execute('CREATE SCHEMA "STAGING"')
    pruning.driver.execute('CREATE VIEW "STAGING"."OLD" AS SELECT 1 AS ID')
    entry = DropEntry("view", "review", (), (("staging", "old"),))
    reviewed = plan(pruning, entry)
    assert reviewed.exclusions == ()
    assert reviewed.statements == ('DROP VIEW IF EXISTS "STAGING"."OLD"',)
    pruning.apply_prune(reviewed)
    assert not plan(pruning, entry).statements


def test_empty_quoted_schema_blocks(pruning: PruneWarehouse) -> None:
    pruning.driver.execute('DROP SCHEMA "RAW_OLD" CASCADE')
    pruning.driver.execute('CREATE SCHEMA "raw_old"')
    assert plan(pruning).exclusions == (("prune_case_mismatch", "raw_old"),)


def test_unreadable_dlt_metadata_blocks(pruning: PruneWarehouse) -> None:
    pruning.driver.execute('ALTER TABLE RAW_OLD._DLT_VERSION DROP COLUMN "SCHEMA"')
    assert plan(pruning).exclusions == (("prune_metadata", "raw_old._dlt_version"),)


@pytest.fixture
def prune_job(
    pruning: PruneWarehouse, context: JobContext, tmp_path: Path
) -> JobContext:
    context._warehouse = pruning
    transform = context.project.root / "transform"
    transform.mkdir()
    (transform / "dbt_project.yml").write_text("{}")
    manifest = {
        **MANIFEST,
        "metadata": {"project_name": "sample", "invocation_id": context.run_id},
    }
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    (tmp_path / "run_results.json").write_text(
        json.dumps({"metadata": manifest["metadata"], "results": []})
    )
    for name, kind in (("dbt build", "dbt_build"), ("publish", "publish")):
        context.record_step(
            name, kind, started_at=datetime.now(UTC), wall_ms=0, status="passed"
        )
    artifacts.save_manifest(context, tmp_path / "manifest.json")
    context.connection.execute(
        "insert into catalog_sync(run_id,git_sha,status,started_at,finished_at) "
        "values (%s,%s,'passed',clock_timestamp(),clock_timestamp())",
        (context.run_id, context.git_sha),
    )
    records.finish_run(
        context.connection, context.run_id, "passed", None, release_locks=False
    )
    write_drops(context.project.root, (ENTRY,))
    return context


def job_details(context: JobContext) -> list[dict]:
    return [
        row[0]
        for row in context.connection.execute(
            "select detail from run_step where run_id=%s and kind='prune' order by id",
            (context.run_id,),
        ).fetchall()
    ]


@pytest.mark.parametrize("hidden", ["late_table", "empty_show", "sequence"])
def test_schema_and_unreviewed_objects_survive(
    pruning: PruneWarehouse, prune_job: JobContext, hidden: str
) -> None:
    if hidden == "late_table":
        pruning.driver.after_drop = lambda: pruning.driver.execute(
            "CREATE TABLE RAW_OLD.PERSONAL AS SELECT 7 AS ID"
        )
    elif hidden == "empty_show":
        pruning.driver.show_overrides["SHOW TERSE OBJECTS IN DATABASE"] = []
    else:
        pruning.driver.execute("CREATE SEQUENCE RAW_OLD.PERSONAL_SEQ")
    prune.run(prune_job)
    if hidden == "late_table":
        assert pruning.driver.execute("SELECT * FROM RAW_OLD.PERSONAL") == [(7,)]
    elif hidden == "empty_show":
        assert pruning.driver.execute("SELECT * FROM RAW_OLD.ORDERS") == [(42,)]
    else:
        assert pruning.driver.execute("SELECT RAW_OLD.PERSONAL_SEQ.NEXTVAL") == [(1,)]
    details = [detail for detail in job_details(prune_job) if "state" not in detail]
    for detail in details:
        assert detail["retained_schemas"] == ["raw_old"]
        assert "person" in detail["suggestion"]
        assert not any(s.startswith("DROP SCHEMA") for s in detail["statements"])
    assert details[-1]["outcome"] == "applied"
    prune.run(prune_job)
    assert job_details(prune_job)[-1] == {"outcome": "nothing_pending"}


@pytest.mark.parametrize("text", ["", None, " \n\t"])
def test_unreadable_view_waits(pruning: PruneWarehouse, text: str | None) -> None:
    pruning.driver.show_overrides["SHOW VIEWS IN DATABASE"] = [
        {"schema_name": "OPERATOR", "name": "SECURE", "text": text}
    ]
    reviewed = plan(pruning)
    assert reviewed.exclusions == (("prune_unresolved_dependent", "operator.secure"),)
    assert not reviewed.statements


@pytest.mark.parametrize(
    "statement",
    [
        "SHOW TERSE OBJECTS IN DATABASE",
        "SHOW SCHEMAS",
        "SHOW VIEWS IN DATABASE",
        "SHOW TASKS IN DATABASE",
    ],
)
def test_full_show_result_blocks(pruning: PruneWarehouse, statement: str) -> None:
    row = {
        "schema_name": "PUBLIC",
        "name": "UNRELATED",
        "kind": "TABLE",
        "text": "select 1",
    }
    pruning.driver.show_overrides[statement] = [row] * 10_000
    reviewed = plan(pruning)
    assert reviewed.exclusions == (("prune_unresolved_dependent", statement),)
    assert not reviewed.statements


@pytest.mark.parametrize(
    "statement",
    [
        "SHOW TERSE OBJECTS IN DATABASE",
        "SHOW SCHEMAS",
        "SHOW VIEWS IN DATABASE",
        "SHOW TASKS IN DATABASE",
    ],
)
def test_show_privilege_waits_with_passed_job(
    pruning: PruneWarehouse, prune_job: JobContext, statement: str
) -> None:
    pruning.driver.show_error = statement
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["exclusions"] == [
        {"reason": "prune_privilege", "object": statement}
    ]
    assert pruning.driver.execute("SELECT * FROM RAW_OLD.ORDERS") == [(42,)]


def test_partial_drop_keeps_metadata_for_retry(
    pruning: PruneWarehouse, prune_job: JobContext
) -> None:
    for statement in (
        "CREATE TABLE RAW_OLD._DLT_LOADS AS SELECT 1 AS ID",
        "CREATE TABLE RAW_OLD._DLT_PIPELINE_STATE AS SELECT 1 AS ID",
    ):
        pruning.driver.execute(statement)
    pruning.driver.execute(
        'UPDATE RAW_OLD._DLT_VERSION SET "SCHEMA" = %s',
        (
            json.dumps(
                {
                    "tables": {
                        name: {}
                        for name in (
                            "orders",
                            "_dlt_version",
                            "_dlt_loads",
                            "_dlt_pipeline_state",
                        )
                    }
                }
            ),
        ),
    )
    pruning.driver.fail_drop_number = 3
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["outcome"] == "waiting"
    assert pruning.driver.execute("SELECT COUNT(*) FROM RAW_OLD._DLT_VERSION") == [(1,)]
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["outcome"] == "applied"
    assert not plan(pruning).statements
    prune.run(prune_job)
    assert job_details(prune_job)[-1] == {"outcome": "nothing_pending"}


def test_real_lock_loss_stops_between_drops(
    pruning: PruneWarehouse, context: JobContext
) -> None:
    reviewed = plan(pruning)
    assert holds_run_locks(context.connection, context.run_id)
    pruning.driver.after_drop = lambda: context.connection.execute(
        "select pg_advisory_unlock_all()"
    )
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        pruning.apply_prune(reviewed)
    assert not holds_run_locks(context.connection, context.run_id)
    assert pruning.driver.drop_count == 1
    assert pruning.driver.execute("SELECT COUNT(*) FROM RAW_OLD._DLT_VERSION") == [(1,)]


def progress(context: JobContext) -> list[dict]:
    return [
        row[0]
        for row in context.connection.execute(
            "SELECT detail FROM run_step WHERE detail ? 'state' ORDER BY id"
        ).fetchall()
    ]


@pytest.fixture
def full_dlt(pruning: PruneWarehouse) -> PruneWarehouse:
    for statement in (
        "CREATE TABLE RAW_OLD._DLT_LOADS AS SELECT 1 AS ID",
        "CREATE TABLE RAW_OLD._DLT_PIPELINE_STATE AS SELECT 1 AS ID",
    ):
        pruning.driver.execute(statement)
    pruning.driver.execute(
        'UPDATE RAW_OLD._DLT_VERSION SET "SCHEMA"=%s',
        (
            json.dumps(
                {
                    "tables": {
                        name: {}
                        for name in (
                            "orders",
                            "_dlt_version",
                            "_dlt_loads",
                            "_dlt_pipeline_state",
                        )
                    }
                }
            ),
        ),
    )
    return pruning


@pytest.fixture
def waiting_prune(full_dlt: PruneWarehouse, prune_job: JobContext) -> PruneWarehouse:
    full_dlt.driver.fail_drop_number = 2
    prune.run(prune_job)
    assert full_dlt.driver.execute("SELECT COUNT(*) FROM RAW_OLD._DLT_VERSION") == [
        (1,)
    ]
    return full_dlt


def test_nontransactional_attempt_records_progress(
    pruning: PruneWarehouse, prune_job: JobContext
) -> None:
    assert pruning.prune_transactional is False
    assert pruning.prune_keep_schemas is True
    reviewed = plan(pruning)
    pruning.driver.fail_drop_number = 2
    prune.run(prune_job)
    checkpoints = progress(prune_job)
    assert [item["state"] for item in checkpoints] == [
        "ready",
        "in_flight",
        "ready",
        "in_flight",
        "ready",
    ]
    assert checkpoints[-1]["completed_statements"] == list(reviewed.statements[:1])
    assert checkpoints[-1]["remaining_statements"] == list(reviewed.statements[1:])
    assert checkpoints[-1]["failed_statement"] == reviewed.statements[1]
    assert len({item["first_attempt_at"] for item in checkpoints}) == 1


def test_shared_lock_checker_stands(pruning: PruneWarehouse) -> None:
    assert type(pruning).confirm_prune_locks is PruningWarehouse.confirm_prune_locks


@pytest.mark.parametrize(
    "error", [snowflake.connector.OperationalError, snowflake.connector.DatabaseError]
)
def test_use_warehouse_error_is_coded(
    pruning: PruneWarehouse, error: type[snowflake.connector.Error]
) -> None:
    pruning.driver.execute_error = "USE WAREHOUSE IDENTIFIER(%s)"
    pruning.driver.error_type = error
    reviewed = plan(pruning)
    assert reviewed.exclusions == (("prune_privilege", "USE WAREHOUSE IDENTIFIER(%s)"),)
    assert not reviewed.statements


@pytest.mark.parametrize(
    "error", [snowflake.connector.OperationalError, snowflake.connector.DatabaseError]
)
def test_drop_driver_error_is_coded(
    pruning: PruneWarehouse, error: type[snowflake.connector.Error]
) -> None:
    reviewed = plan(pruning)
    pruning.driver.execute_error = reviewed.statements[0]
    pruning.driver.error_type = error
    with pytest.raises(WarehouseError, match=r"^prune_privilege$"):
        pruning.apply_prune(reviewed)


def test_unknown_kind_blocks(pruning: PruneWarehouse) -> None:
    pruning.driver.show_overrides["SHOW TERSE OBJECTS IN DATABASE"] = [
        {
            "schema_name": "RAW_OLD",
            "name": "UNKNOWN",
            "kind": "UNKNOWN",
            "created_on": datetime.now(UTC),
        }
    ]
    with pruning.prune_session(write=False) as connection:
        assert pruning.prune_catalog(
            connection, resolve_dependencies=False
        ).relations == {("raw_old", "unknown"): "other"}
    assert plan(pruning).exclusions == (("prune_unlisted_object", "raw_old.unknown"),)


def test_absent_schema_is_not_retained(pruning: PruneWarehouse) -> None:
    pruning.driver.execute("DROP SCHEMA RAW_OLD CASCADE")
    reviewed = plan(pruning)
    assert reviewed.retained_schemas == ()
    assert reviewed.exclusions == reviewed.statements == ()


def test_catalog_and_pre_drop_use_created_on(pruning: PruneWarehouse) -> None:
    with pruning.prune_session(write=False) as connection:
        catalog = pruning.prune_catalog(connection)
        assert (
            catalog.created_at["raw_old", "orders"]
            == pruning.driver.created_on["RAW_OLD", "ORDERS"]
        )
        assert (
            pruning.prune_created_at(connection, ("raw_old", "orders"))
            == catalog.created_at["raw_old", "orders"]
        )
        now = pruning.prune_clock(connection)
        assert now >= catalog.created_at["raw_old", "orders"]


@pytest.mark.parametrize("failure_index", [1, 2, 3, 4])
def test_every_partial_drop_retries(
    full_dlt: PruneWarehouse, prune_job: JobContext, failure_index: int
) -> None:
    full_dlt.driver.fail_drop_number = failure_index
    prune.run(prune_job)
    checkpoints = progress(prune_job)
    assert checkpoints[-1]["outcome"] == "waiting"
    cutoff = checkpoints[0]["first_attempt_at"]
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["outcome"] == "applied"
    assert not plan(full_dlt).statements
    assert all(item["first_attempt_at"] == cutoff for item in progress(prune_job))


@pytest.mark.parametrize(
    "change", ["recreated_completed", "added_metadata", "recreated_remaining"]
)
def test_retry_never_drops_new_objects(
    waiting_prune: PruneWarehouse, prune_job: JobContext, change: str
) -> None:
    name = (
        "_DLT_PIPELINE_STATE"
        if change == "recreated_remaining"
        else "LATE"
        if change == "added_metadata"
        else "ORDERS"
    )
    if change == "recreated_remaining":
        waiting_prune.driver.execute("DROP TABLE RAW_OLD._DLT_PIPELINE_STATE")
    waiting_prune.driver.execute(
        SQL("CREATE TABLE {} AS SELECT 9 AS ID")
        .format(Identifier("RAW_OLD", name))
        .as_string()
    )
    if change == "added_metadata":
        waiting_prune.driver.execute(
            'UPDATE RAW_OLD._DLT_VERSION SET "SCHEMA"=%s',
            (
                json.dumps(
                    {
                        "tables": {
                            item: {}
                            for item in (
                                "orders",
                                "_dlt_version",
                                "_dlt_loads",
                                "_dlt_pipeline_state",
                                "late",
                            )
                        }
                    }
                ),
            ),
        )
    reviewed = plan(waiting_prune)
    reason = (
        "prune_created_after_attempt"
        if change == "recreated_remaining"
        else "prune_retry_widened"
    )
    assert any(code == reason for code, _ in reviewed.exclusions)
    assert not reviewed.statements
    prune.run(prune_job)
    assert waiting_prune.driver.execute(
        SQL("SELECT ID FROM {}").format(Identifier("RAW_OLD", name)).as_string()
    ) == [(9,)]


@pytest.mark.parametrize(
    "record", ["missing", "bad_remaining", "bad_time", "latest_limit"]
)
def test_retry_uses_readable_latest_progress(
    waiting_prune: PruneWarehouse,
    prune_job: JobContext,
    database: Database,
    record: str,
) -> None:
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        if record == "missing":
            connection.execute(
                "DELETE FROM run_step WHERE id=(SELECT max(id) FROM run_step "
                "WHERE detail ? 'state')"
            )
        else:
            patch = (
                {"first_attempt_at": "broken"}
                if record == "bad_time"
                else {
                    "remaining_statements": [] if record == "latest_limit" else "broken"
                }
            )
            connection.execute(
                "UPDATE run_step SET detail=detail || %s WHERE id=(SELECT max(id) "
                "FROM run_step WHERE detail ? 'state')",
                (Jsonb(patch),),
            )
    reason = "prune_retry_widened" if record == "latest_limit" else "prune_retry_record"
    assert any(code == reason for code, _ in plan(waiting_prune).exclusions)


def test_forged_future_cutoff_refuses(
    waiting_prune: PruneWarehouse, prune_job: JobContext
) -> None:
    before = plan(waiting_prune)
    waiting_prune.driver.execute("DROP TABLE RAW_OLD._DLT_PIPELINE_STATE")
    waiting_prune.driver.execute(
        "CREATE TABLE RAW_OLD._DLT_PIPELINE_STATE AS SELECT 9 AS ID"
    )
    forged = "2099-01-01T00:00:00+00:00"
    prune_job.connection.execute(
        "UPDATE run_step SET detail=detail || %s WHERE detail ? 'state'",
        (Jsonb({"first_attempt_at": forged}),),
    )
    assert plan(waiting_prune).exclusions == (("prune_future_cutoff", forged),)
    with pytest.raises(WarehouseRefusal) as caught:
        waiting_prune.apply_prune(before)
    assert caught.value.code == "prune_future_cutoff"
    assert caught.value.field == "run_step.detail.first_attempt_at"
    assert caught.value.value == forged and caught.value.suggestion
    assert waiting_prune.driver.execute(
        "SELECT ID FROM RAW_OLD._DLT_PIPELINE_STATE"
    ) == [(9,)]


@pytest.mark.parametrize("state", ["pruning", "waiting_prune"])
def test_pre_drop_refusal_preserves_progress(
    request: pytest.FixtureRequest,
    prune_job: JobContext,
    state: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = request.getfixturevalue(state)
    before = plan(warehouse)
    checkpoint = progress(prune_job)
    warehouse.driver.execute("CREATE TABLE RAW_OLD.LATE AS SELECT 9 AS ID")
    with pytest.raises(WarehouseError, match=r"^prune_changed$"):
        warehouse.apply_prune(before)
    with monkeypatch.context() as patch:
        patch.setattr(prune, "plan_prune", lambda context: (before,))
        prune.run(prune_job)
    assert job_details(prune_job)[-1]["exclusions"][0]["reason"] == "prune_changed"
    warehouse.driver.execute("DROP TABLE RAW_OLD.LATE")
    assert progress(prune_job) == checkpoint
    assert not plan(warehouse).exclusions
    warehouse.apply_prune(plan(warehouse))
    assert not plan(warehouse).statements


@pytest.mark.parametrize("state", ["pruning", "waiting_prune"])
def test_clock_failure_does_not_start_an_attempt(
    request: pytest.FixtureRequest, prune_job: JobContext, state: str
) -> None:
    warehouse = request.getfixturevalue(state)
    checkpoint = progress(prune_job)
    warehouse.driver.execute_error = "SELECT CURRENT_TIMESTAMP()"
    warehouse.driver.error_type = snowflake.connector.OperationalError
    prune.run(prune_job)
    assert progress(prune_job) == checkpoint
    assert (
        job_details(prune_job)[-1]["exclusions"][0]["reason"] == "prune_time_unreadable"
    )
    warehouse.driver.execute_error = ""
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["outcome"] == "applied"


def test_first_attempt_uses_warehouse_clock(
    pruning: PruneWarehouse, context: JobContext
) -> None:
    pruning.driver.clock_offset = -timedelta(days=1)
    with pytest.raises(WarehouseError, match=r"^prune_created_after_attempt$"):
        pruning.apply_prune(plan(pruning))
    checkpoint = progress(context)
    assert datetime.fromisoformat(checkpoint[0]["first_attempt_at"]) < datetime.now(
        UTC
    ) - timedelta(hours=23)
    assert pruning.driver.drop_count == 0


@pytest.mark.parametrize("rows", [[], [()], [(None,)], [("unreadable",)]])
def test_unreadable_warehouse_clock_refuses(
    pruning: PruneWarehouse, context: JobContext, rows: list[tuple]
) -> None:
    pruning.driver.clock_rows = rows
    with pytest.raises(WarehouseError, match=r"^prune_time_unreadable$"):
        pruning.apply_prune(plan(pruning))
    assert progress(context) == []
    assert pruning.driver.drop_count == 0


@pytest.mark.parametrize("kind", ["TABLE", "VIEW"])
def test_replacement_after_replan_survives(pruning: PruneWarehouse, kind: str) -> None:
    pruning.driver.execute("CREATE SCHEMA STAGING")
    pruning.driver.execute(
        SQL("CREATE {} STAGING.A_TARGET AS SELECT 1 AS ID")
        .format(SQL(kind))
        .as_string()
    )
    pruning.driver.execute("CREATE TABLE STAGING.Z_FIRST AS SELECT 1 AS ID")
    entry = DropEntry(
        "replacement", "review", (), (("staging", "a_target"), ("staging", "z_first"))
    )
    reviewed = plan(pruning, entry)

    def replace_target() -> None:
        pruning.driver.execute(
            SQL("DROP {} STAGING.A_TARGET").format(SQL(kind)).as_string()
        )
        pruning.driver.execute(
            SQL("CREATE {} STAGING.A_TARGET AS SELECT 9 AS ID")
            .format(SQL(kind))
            .as_string()
        )

    pruning.driver.after_drop = replace_target
    with pytest.raises(WarehouseError, match=r"^prune_created_after_attempt$"):
        pruning.apply_prune(reviewed)
    assert pruning.driver.execute("SELECT ID FROM STAGING.A_TARGET") == [(9,)]


def test_crash_after_first_checkpoint_resumes(
    pruning: PruneWarehouse, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    insert_step = records.insert_step
    reviewed = plan(pruning)
    with monkeypatch.context() as patch:

        def crash(*args: Any, **kwargs: Any) -> None:
            insert_step(*args, **kwargs)
            raise SystemExit("crash after ready checkpoint")

        patch.setattr(records, "insert_step", crash)
        with pytest.raises(SystemExit):
            pruning.apply_prune(reviewed)
    assert progress(context)[-1]["state"] == "ready"
    assert pruning.driver.drop_count == 0
    pruning.apply_prune(plan(pruning))
    assert not plan(pruning).statements


@pytest.mark.parametrize(
    "created", [None, datetime(2020, 1, 1), datetime(2099, 1, 1, tzinfo=UTC)]
)
def test_bad_creation_metadata_refuses(
    pruning: PruneWarehouse, created: datetime | None
) -> None:
    pruning.driver.created_on["RAW_OLD", "ORDERS"] = created
    reviewed = plan(pruning)
    with pytest.raises(WarehouseError, match=r"^prune_created_after_attempt$"):
        pruning.apply_prune(reviewed)
    assert pruning.driver.execute("SELECT ID FROM RAW_OLD.ORDERS") == [(42,)]


def test_aborted_coordination_transaction_refuses(
    pruning: PruneWarehouse, context: JobContext
) -> None:
    with context.connection.transaction(force_rollback=True):
        with pytest.raises(psycopg.errors.DivisionByZero):
            context.connection.execute("SELECT 1/0")
        with pytest.raises(WarehouseError, match=r"^prune_locks$"):
            pruning.confirm_prune_locks()


def test_preview_records_no_attempt(
    pruning: PruneWarehouse, prune_job: JobContext
) -> None:
    prune_job.args = {"dry_run": True}
    prune.run(prune_job)
    assert progress(prune_job) == []
    assert pruning.driver.drop_count == 0
    prune_job.args = {}
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["outcome"] == "applied"


def test_shrinking_entry_preserves_removed_targets(
    full_dlt: PruneWarehouse, prune_job: JobContext
) -> None:
    full_dlt.driver.execute("CREATE SCHEMA STAGING")
    for statement in (
        "CREATE TABLE STAGING.A_KEEP AS SELECT 9 AS ID",
        "CREATE TABLE STAGING.Z_GONE AS SELECT 1 AS ID",
    ):
        full_dlt.driver.execute(statement)
    entry = DropEntry(
        "shrink", "review", ("raw_old",), (("staging", "a_keep"), ("staging", "z_gone"))
    )
    write_drops(prune_job.project.root, (entry,))
    full_dlt.driver.fail_drop_number = 2
    prune.run(prune_job)
    write_drops(
        prune_job.project.root,
        (DropEntry("shrink", "review", ("raw_old",), (("staging", "z_gone"),)),),
    )
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["outcome"] == "applied"
    assert full_dlt.driver.execute("SELECT ID FROM STAGING.A_KEEP") == [(9,)]


def test_dead_session_leaves_in_flight_checkpoint(
    pruning: PruneWarehouse, context: JobContext, database: Database
) -> None:
    reviewed = plan(pruning)
    pruning.driver.after_drop = context.connection.close
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        pruning.apply_prune(reviewed)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        from metrics_book_runner.lock import take_build_lock

        assert take_build_lock(connection, 0)
        run_id = records.start_run(
            connection, job="noop", trigger="manual", git_sha=context.git_sha
        )
        pruning.bind_run(connection, run_id)
        assert plan(pruning).exclusions == (("prune_retry_record", ENTRY.id),)
        detail = connection.execute(
            "SELECT detail FROM run_step WHERE detail ? 'state' "
            "ORDER BY id DESC LIMIT 1"
        ).fetchone()[0]
        assert detail["state"] == "in_flight"
        assert detail["remaining_statements"] == list(reviewed.statements)


def test_lock_loss_after_checkpoint_precedes_metadata_read(
    pruning: PruneWarehouse, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    reviewed = plan(pruning)
    insert_step = records.insert_step

    def lose_lock(*args: Any, **kwargs: Any) -> None:
        insert_step(*args, **kwargs)
        detail = kwargs.get("detail", {})
        if detail.get("state") == "ready" and detail.get("completed_statements"):
            context.connection.execute("SELECT pg_advisory_unlock_all()")
            pruning.driver.show_error = "SHOW TERSE OBJECTS IN DATABASE"

    monkeypatch.setattr(records, "insert_step", lose_lock)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        pruning.apply_prune(reviewed)
    assert pruning.driver.drop_count == 1
    assert not holds_run_locks(context.connection, context.run_id)


def test_builtin_procedures_do_not_block(pruning: PruneWarehouse) -> None:
    pruning.driver.show_overrides["SHOW PROCEDURES IN DATABASE"] = [
        {"schema_name": "PUBLIC", "name": "BUILTIN", "is_builtin": "Y"}
    ]
    reviewed = plan(pruning)
    assert not reviewed.exclusions
    assert reviewed.statements
    pruning.apply_prune(reviewed)
    assert not plan(pruning).statements


@pytest.mark.parametrize(
    "schema", ["INFORMATION_SCHEMA", "information_schema", "INFORMATION_SCHEMA_EXTRA"]
)
def test_only_system_view_definitions_are_ignored(
    pruning: PruneWarehouse, schema: str
) -> None:
    pruning.driver.show_overrides["SHOW VIEWS IN DATABASE"] = [
        {"schema_name": schema, "name": "PROBE", "text": ""}
    ]
    reviewed = plan(pruning)
    if schema == "INFORMATION_SCHEMA":
        assert not reviewed.exclusions
        pruning.apply_prune(reviewed)
        assert not plan(pruning).statements
    else:
        assert reviewed.exclusions == (
            ("prune_unresolved_dependent", schema.lower() + ".probe"),
        )
        assert not reviewed.statements
        assert pruning.driver.drop_count == 0


def test_missing_view_text_waits(
    pruning: PruneWarehouse, prune_job: JobContext
) -> None:
    pruning.driver.show_overrides["SHOW VIEWS IN DATABASE"] = [
        {"schema_name": "PUBLIC", "name": "PROBE"}
    ]
    assert plan(pruning).exclusions == (("prune_unresolved_dependent", "public.probe"),)
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["exclusions"] == [
        {"reason": "prune_unresolved_dependent", "object": "public.probe"}
    ]
    assert pruning.driver.drop_count == 0
    assert pruning.driver.execute("SELECT ID FROM RAW_OLD.ORDERS") == [(42,)]


def test_retry_with_non_datetime_creation_time_waits(
    waiting_prune: PruneWarehouse, prune_job: JobContext
) -> None:
    rows = waiting_prune.driver.show("SHOW TERSE OBJECTS IN DATABASE")
    for row in rows:
        if (row["schema_name"], row["name"]) == ("RAW_OLD", "_DLT_PIPELINE_STATE"):
            row["created_on"] = "unreadable"
    waiting_prune.driver.show_overrides["SHOW TERSE OBJECTS IN DATABASE"] = rows
    drops = waiting_prune.driver.drop_count
    assert plan(waiting_prune).exclusions == (("prune_time_unreadable", ENTRY.id),)
    prune.run(prune_job)
    assert job_details(prune_job)[-1]["exclusions"] == [
        {"reason": "prune_time_unreadable", "object": ENTRY.id}
    ]
    assert waiting_prune.driver.drop_count == drops
    assert waiting_prune.driver.execute(
        "SELECT ID FROM RAW_OLD._DLT_PIPELINE_STATE"
    ) == [(1,)]


@pytest.mark.parametrize("transactional", [True, False])
def test_shared_prune_order_preserves_transactional_order(
    pruning: PruneWarehouse, transactional: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    ordered = (("raw_old", "_dlt_version"), ("raw_old", "orders"))
    catalog = Catalog(dict.fromkeys(ordered, "table"), {})
    monkeypatch.setattr(pruning, "prune_transactional", transactional)
    assert PruningWarehouse.prune_order(pruning, ordered, catalog) == (
        ordered if transactional else tuple(reversed(ordered))
    )
