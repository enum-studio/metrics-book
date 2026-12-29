"""`marts_copy` holds the cloud owner's credential and writes what every page serves.

The credential reaches the child over a pipe and shows nowhere else. The child's
answer is a word from a list and the name of a mart, so no text of the warehouse,
which can hold a row's values, reaches a log. A limit refuses before a row is read,
and a child that dies leaves the lake as it was or complete."""

import json
import os
import subprocess
import sys
from collections.abc import Callable, Mapping
from dataclasses import replace
from pathlib import Path
from typing import Any

import duckdb
import pytest
import yaml
from bigquery_support import throwaway_service_account
from marts_copy_support import (
    CREDENTIAL,
    MEMORY,
    ORDER_COLUMNS,
    SECRET_TEXT,
    SOURCE,
    Copier,
    column,
    order_batches,
    orders,
)

from metrics_book.project import Project
from metrics_book.secrets.manifest import PROJECT_RESERVED_NAMES
from metrics_book_runner import context as context_module
from metrics_book_runner import disk_floor
from metrics_book_runner.context import (
    BASE_STEP_ENVIRONMENT,
    MARTS_COPY_ENVIRONMENT,
    JobContext,
    StepFailed,
)
from metrics_book_runner.descendants import LaneCleanup
from metrics_book_runner.protection import ProcessProtectionError
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseError,
    WarehouseRefusal,
    lake,
    lake_step,
    marts_copy,
    marts_copy_child,
)
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE, credential_info
from metrics_book_runner.warehouses.cloud_source import SourceTable

HOSTILE_NAMES = (
    "",
    "Fct_orders",
    "1fct",
    "fct orders",
    'fct"; select 1; --',
    "fct`; select 1; --",
    "fct;drop",
    "fct\x00",
    "fct.orders",
    "fct\n",
    "fċt",
)


DATED_PLAN: dict[str, Any] = {
    "name": "fct_orders",
    "columns": [["order_id", "BIGINT"], ["ordered_at", "DATE"]],
    "rows": 1,
    "partition": ["ordered_at", ["year", "month"]],
    "sort": [],
    "changed": {
        "ranges": [["2026-01-01T00:00:00", "2026-01-02T00:00:00"]],
        "nulls": False,
    },
    "filter_required": False,
    "most_bytes": 10 * 1024**2,
}


@pytest.fixture
def copier(tmp_path: Path, project: Project, monkeypatch: pytest.MonkeyPatch) -> Copier:
    made = Copier(tmp_path, project, monkeypatch)
    made.give("fct_orders", order_batches(4))
    made.copy(orders(4))
    made.give("fct_orders", order_batches(10))
    made.reserved.clear()
    (made.folder / "saw.json").unlink()
    return made


def as_it_was(copier: Copier) -> bool:
    return copier.rows("select count(*) from lake.marts.fct_orders") == [(4,)]


def test_the_credential_is_in_no_argument_environment_or_output(
    copier: Copier, project: Project, monkeypatch: pytest.MonkeyPatch, capfd: Any
) -> None:
    secrets_path = project.root / "secrets.yml"
    entries = yaml.safe_load(secrets_path.read_text())
    names = ("DBT_ENV_SECRET_SHOP", "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON")
    for name in names:
        entries.append({**entries[0], "name": name})
        monkeypatch.setenv(name, CREDENTIAL)
    secrets_path.write_text(yaml.safe_dump(entries, sort_keys=False))
    monkeypatch.setenv("HTTPS_PROXY", "http://192.0.2.1")
    monkeypatch.setenv("BIGQUERY_EMULATOR_HOST", "http://192.0.2.1")

    copier.copy(orders(10))

    saw = copier.saw
    assert saw["has_credential"]
    assert SECRET_TEXT not in json.dumps(saw["environment"])
    assert SECRET_TEXT not in json.dumps(saw["arguments"])
    # macOS and Python add names of their own to a process.
    added = {"__CF_USER_TEXT_ENCODING", "LC_CTYPE"}
    assert set(saw["environment"]) - added <= MARTS_COPY_ENVIRONMENT
    assert "-I" in saw["arguments"]
    (step,) = copier.context.steps[-1:]
    assert (step["name"], step["kind"], step["status"]) == (
        "marts_copy",
        "dbt_build",
        "passed",
    )
    captured = capfd.readouterr()
    assert SECRET_TEXT not in json.dumps(step, default=str)
    assert SECRET_TEXT not in captured.out + captured.err


def test_the_step_s_names_are_a_list_of_its_own(
    copier: Copier, project: Project
) -> None:
    assert set(BASE_STEP_ENVIRONMENT) - {"HOME"} == MARTS_COPY_ENVIRONMENT
    # No project can make a secret of one of them.
    assert set(PROJECT_RESERVED_NAMES) >= MARTS_COPY_ENVIRONMENT
    environment = copier.context._step_environment
    with pytest.raises(ValueError, match="takes no environment"):
        environment("marts_copy", "dbt_build", {"MB_RUN_ID": "run"})
    # A pipeline of that name is a project's load, with a load's environment.
    assert "DLT_DATA_DIR" in environment(
        "marts_copy", "dlt_pipeline", {"DLT_DATA_DIR": "state"}
    )


def test_over_the_limit_nothing_is_reserved_or_started(copier: Copier) -> None:
    tables = [
        replace(orders(1, f"fct_{index}"), logical_bytes=index * 100)
        for index in range(1, 8)
    ]
    with pytest.raises(StepRefusal) as refused:
        copier.copy(*tables, limit=2799)
    assert refused.value.code == "copy.over_limit"
    assert refused.value.refused.value == 2800
    assert "fct_7 (700), fct_6 (600)" in refused.value.refused.rule
    assert "fct_2 " not in refused.value.refused.rule
    assert copier.reserved == [] and not copier.started and as_it_was(copier)


def test_a_spent_daily_limit_starts_nothing(copier: Copier) -> None:
    def spent(amount: int) -> None:
        assert amount == 10 * 1024**2
        raise WarehouseRefusal(
            "warehouse_budget_exhausted",
            field="limit",
            value=amount,
            rule="Spent.",
            suggestion="Wait.",
        )

    with pytest.raises(WarehouseRefusal, match="warehouse_budget_exhausted"):
        copier.copy(orders(10), reserve=spent)
    assert not copier.started and as_it_was(copier)


def test_a_disk_without_room_refuses_before_a_byte_is_reserved(
    copier: Copier, monkeypatch: pytest.MonkeyPatch
) -> None:
    floor = disk_floor.build_floor_bytes()
    monkeypatch.setattr(disk_floor, "free_bytes", lambda target: floor + 999)
    with pytest.raises(StepRefusal) as refused:
        copier.copy(orders(10))
    assert refused.value.code == "build.disk_floor"
    assert copier.reserved == [] and not copier.started


def test_a_live_process_of_an_earlier_step_refuses(
    copier: Copier, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(context_module, "is_worker", lambda: True)
    monkeypatch.setattr(context_module, "LIVE_STEP_WAIT_SECONDS", 0.05)
    asked: list[str] = []

    def quiet(lane: str) -> bool:
        asked.append(lane)
        return False

    monkeypatch.setattr(context_module, "lane_quiet", quiet)
    with pytest.raises(StepRefusal) as refused:
        copier.copy(orders(10))
    assert refused.value.code == "copy.step_alive"
    assert set(asked) == {"build"} and not copier.started and as_it_was(copier)


@pytest.mark.parametrize("quiescent", [True, False])
def test_what_an_earlier_step_left_is_ended_or_refused(
    quiescent: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    ended: list[LaneCleanup] = []

    def stop() -> LaneCleanup:
        ended.append(LaneCleanup("build", quiescent, ()))
        return ended[-1]

    monkeypatch.setattr(context_module, "stop_other_processes", stop)
    # Outside the container a step is the same user as everything else.
    monkeypatch.setattr(context_module, "is_worker", lambda: False)
    context_module.end_step_processes()
    assert ended == []
    monkeypatch.setattr(context_module, "is_worker", lambda: True)
    if quiescent:
        context_module.end_step_processes()
    else:
        with pytest.raises(StepRefusal, match=r"copy\.step_alive"):
            context_module.end_step_processes()
    assert len(ended) == 1


@pytest.mark.parametrize("moment", ["before", "during"])
def test_a_child_killed_before_it_commits_changes_nothing(
    copier: Copier, moment: str
) -> None:
    copier.script(kill=moment)
    with pytest.raises(StepFailed) as failed:
        copier.copy(orders(10))
    assert failed.value.exit_code == -9
    assert as_it_was(copier)
    copier.script()
    copier.copy(orders(10))
    assert copier.rows("select count(*) from lake.marts.fct_orders") == [(10,)]


def test_a_child_killed_after_it_commits_leaves_every_mart(copier: Copier) -> None:
    copier.give("dim_days", order_batches(6))
    copier.script(kill="after")
    with pytest.raises(StepFailed):
        copier.copy(orders(10), orders(6, "dim_days"))
    assert copier.rows("select count(*) from lake.marts.fct_orders") == [(10,)]
    assert copier.rows("select count(*) from lake.marts.dim_days") == [(6,)]


@pytest.mark.parametrize(
    ("status", "reason", "code"),
    [
        (500, "bytesBilledLimitExceeded", "query_over_cap"),
        (200, "stopped", "query_timeout"),
        (403, "quotaExceeded", "quota_exceeded"),
        (403, "accessDenied", "access_refused"),
        (404, "notFound", "not_found"),
        (400, "invalidQuery", "read_failed"),
    ],
)
def test_the_warehouse_s_own_words_never_leave_the_child(
    copier: Copier, status: int, reason: str, code: str, capfd: Any
) -> None:
    copier.script(query_error=reason, status=status)
    with pytest.raises(StepRefusal) as refused:
        copier.copy(orders(10))
    assert refused.value.code == "copy.failed"
    assert (refused.value.refused.field, refused.value.refused.value) == (
        "fct_orders",
        code,
    )
    captured = capfd.readouterr()
    step = json.dumps(copier.context.steps[-1], default=str)
    assert SECRET_TEXT not in captured.out + captured.err + step + str(refused.value)
    assert copier.context.steps[-1]["status"] == "failed"
    # A failed query is never submitted again.
    assert len(copier.saw["queries"]) == 1
    assert as_it_was(copier)


def test_a_stream_that_breaks_off_drops_the_copy_without_its_text(
    copier: Copier, capfd: Any
) -> None:
    copier.script(stream_error=SECRET_TEXT)
    with pytest.raises(StepRefusal) as refused:
        copier.copy(orders(10))
    assert refused.value.refused.value == "read_failed"
    captured = capfd.readouterr()
    assert SECRET_TEXT not in captured.out + captured.err + str(refused.value)
    assert as_it_was(copier)


def test_a_value_that_does_not_fit_its_type_drops_the_copy(copier: Copier) -> None:
    table = SourceTable(
        "fct_orders",
        (column("order_id", "BIGINT"), column("ordered_at", "DECIMAL(3, 1)")),
        10,
        1,
    )
    with pytest.raises(StepRefusal) as refused:
        copier.copy(table)
    assert refused.value.refused.value == "write_failed"
    assert as_it_was(copier)


@pytest.mark.parametrize(
    ("reply", "exit_code"),
    [
        ("", 0),
        ("not json", 1),
        ("[" * 4000, 1),
        ("null", 1),
        ('["rows_differ"]', 1),
        ('{"copied": true}', 1),
        ('{"copied": false}', 0),
        ('{"code": "rows_differ", "mart": "fct_orders"}', 0),
        ('{"code": "rows_differ", "mart": "fct_orders"}', 1),
        ('{"code": "rows_differ", "marts": [0]}', 0),
        ('{"code": "rows_differ", "marts": []}', 1),
        ('{"code": "rows_differ", "marts": 0}', 1),
        ('{"code": "rows_differ", "marts": [1]}', 1),
        ('{"code": "rows_differ", "marts": [-1]}', 1),
        ('{"code": "rows_differ", "marts": [0, 0]}', 1),
        ('{"code": "rows_differ", "marts": [false]}', 1),
        ('{"code": "rows_differ", "marts": [0.0]}', 1),
        ('{"code": "rows_differ", "marts": ["fct_orders"]}', 1),
        ('{"code": "rows_differ", "marts": ["a-key-nobody-may-see"]}', 1),
        ('{"code": "rows_differ", "marts": [0], "rows": 5}', 1),
        ('{"code": "read_failed", "marts": [0]}', 1),
        ('{"marts": [0]}', 1),
        ('{"code": "rows_differ", "mart": null}', 1),
        ('{"code": "rows_differ", "mart": "a-key-nobody-may-see"}', 1),
        ('{"code": "a-key-nobody-may-see", "mart": "fct_orders"}', 1),
        ('{"code": ["rows_differ"], "mart": null}', 1),
        ('{"code": "read_failed", "mart": ["fct_orders"]}', 1),
        ('{"code": "read_failed", "mart": null, "text": "a-key-nobody-may-see"}', 1),
        ('{"code": "read_failed", "mart": null}' + " " * 5000, 1),
    ],
)
def test_a_reply_that_is_not_a_known_word_is_refused_and_not_repeated(
    copier: Copier, reply: str, exit_code: int
) -> None:
    copier.script(reply=reply, exit=exit_code)
    with pytest.raises(StepRefusal) as refused:
        copier.copy(orders(10))
    assert refused.value.code == "copy.reply_malformed"
    assert SECRET_TEXT not in str(refused.value)


def test_each_word_the_child_can_say_has_its_sentence() -> None:
    known = {*marts_copy.FAILURES, marts_copy.ROWS_DIFFER}
    assert known == marts_copy_child.CODES
    assert set(marts_copy_child.REASON_CODES.values()) <= known


@pytest.mark.parametrize("name", HOSTILE_NAMES)
def test_a_name_that_is_not_plain_reaches_neither_warehouse(
    copier: Copier, name: str
) -> None:
    with pytest.raises(WarehouseRefusal, match="warehouse_unsafe_name"):
        copier.copy(orders(1, name))
    with pytest.raises(WarehouseRefusal, match="warehouse_unsafe_name"):
        copier.copy(SourceTable("fct_orders", (column(name, "BIGINT"),), 1, 1))
    assert copier.reserved == [] and not copier.started
    # The child checks each name again as it writes it.
    good = marts_copy_child.Mart(
        "fct_orders", [["order_id", "BIGINT"]], 1, None, [], 10 * 1024**2
    )
    dated = marts_copy_child.Mart(**DATED_PLAN)
    named = replace(good, name=name)
    columned = replace(good, columns=[[name, "BIGINT"]])
    writers: list[Callable[[], str]] = [
        lambda: marts_copy_child.source_query("marts__run", named),
        lambda: marts_copy_child.source_query("marts__run", columned),
        lambda: marts_copy_child.source_query(name, good),
        lambda: marts_copy_child.create_statement(named),
        lambda: marts_copy_child.create_statement(columned),
        lambda: marts_copy_child.insert_statement(named),
        lambda: marts_copy_child.insert_statement(columned),
        lambda: marts_copy_child.partition_statement(name, "ordered_at", ["year"]),
        lambda: marts_copy_child.partition_statement("fct_orders", name, ["year"]),
        lambda: marts_copy_child.partition_statement("fct_orders", "day", [name]),
        lambda: marts_copy_child.sort_statement(name, ["order_id"]),
        lambda: marts_copy_child.sort_statement("fct_orders", [name]),
        lambda: marts_copy_child.count_statement(name),
        lambda: marts_copy_child.delete_statement(replace(dated, name=name)),
    ]
    for write in writers:
        with pytest.raises(WarehouseError):
            write()


@pytest.mark.parametrize(
    "kind",
    [
        "",
        "STRUCT(a INTEGER)",
        "BIGINT[][]",
        "BIGINT); drop table x; --",
        "DECIMAL(39, 1)",
        "bigint",
    ],
)
def test_a_type_outside_the_lake_s_list_is_refused_on_both_sides(
    copier: Copier, kind: str
) -> None:
    with pytest.raises(StepRefusal) as refused:
        copier.copy(SourceTable("fct_orders", (column("a", kind, "GEOGRAPHY"),), 1, 1))
    assert refused.value.code == "copy.plan_refused"
    assert (refused.value.refused.field, refused.value.refused.value) == (
        "fct_orders.a",
        "GEOGRAPHY",
    )
    with pytest.raises(marts_copy_child.CopyError, match="plan_refused"):
        marts_copy_child.column_type(kind)
    assert not copier.started


ONE_DAY = ["2026-01-01T00:00:00", "2026-01-02T00:00:00"]


@pytest.mark.parametrize(
    "ranges",
    [
        "all",
        [ONE_DAY[0]],
        [ONE_DAY[:1]],
        [[*ONE_DAY, "2026-01-03T00:00:00"]],
        [dict(enumerate(ONE_DAY))],
        [[ONE_DAY[0], None]],
        [[20260101, 20260102]],
        # Not as the core writes a time, though Python reads each of them.
        [["2026-01-01", "2026-01-02"]],
        [["20260101T000000", "20260102T000000"]],
        [["2026-01-01 00:00:00", "2026-01-02 00:00:00"]],
        [[f"{each}Z" for each in ONE_DAY]],
        [[f"{each}+00:00" for each in ONE_DAY]],
        [[f"{each}+02:00" for each in ONE_DAY]],
        [["2026-01-01T00:00:00' or true --", ONE_DAY[1]]],
        # Not whole hours, not in order, empty, or outside BigQuery's range.
        [["2026-01-01T00:30:00", ONE_DAY[1]]],
        [["2026-01-01T00:00:00.000001", ONE_DAY[1]]],
        [ONE_DAY[::-1]],
        [[ONE_DAY[0], ONE_DAY[0]]],
        [["1959-12-31T00:00:00", "1960-01-01T00:00:00"]],
        [["2160-01-01T00:00:00", "2160-01-02T00:00:00"]],
        # Two that overlap, touch or are out of order.
        [ONE_DAY, ONE_DAY],
        [ONE_DAY, ["2026-01-02T00:00:00", "2026-01-03T00:00:00"]],
        [["2026-02-01T00:00:00", "2026-02-02T00:00:00"], ONE_DAY],
        # Part of a day of a mart that holds days.
        [["2026-01-01T00:00:00", "2026-01-01T01:00:00"]],
        # A plan with nothing to read.
        [],
        [ONE_DAY] * (marts_copy_child.MAX_RANGES + 1),
    ],
)
def test_a_plan_with_a_range_the_core_does_not_write_is_refused(ranges: Any) -> None:
    refused(changed={"ranges": ranges, "nulls": False})


def refused(**changes: Any) -> None:
    with pytest.raises(marts_copy_child.CopyError) as raised:
        marts_copy_child.Mart(**{**DATED_PLAN, **changes})
    assert raised.value.reply == {"code": "plan_refused", "mart": None}


def test_a_plan_for_part_of_a_mart_names_a_date_column_it_has() -> None:
    good = marts_copy_child.Mart(**DATED_PLAN)
    assert [str(edge) for edge in good.edges.values()] == ["2026-01-01", "2026-01-02"]
    refused(partition=None)
    refused(partition=["shipped_at", ["year", "month"]])
    refused(partition=["order_id", ["year", "month"]])
    refused(columns=[["order_id", "BIGINT"], ["ordered_at", "VARCHAR"]])
    refused(changed={"ranges": [ONE_DAY]})
    refused(changed={"ranges": [ONE_DAY], "nulls": 1})
    refused(changed={"ranges": [ONE_DAY], "nulls": False, "where": "true"})
    for most_bytes in (0, -1, None, True, "1"):
        refused(most_bytes=most_bytes)
    # A whole read with a filter needs that column too.
    refused(changed=None, filter_required=True, partition=None)
    odd = marts_copy_child.Mart(
        **{**DATED_PLAN, "changed": None, "filter_required": True}
        | {"partition": ["order_id", ["year"]]}
    )
    with pytest.raises(marts_copy_child.CopyError, match="plan_refused"):
        marts_copy_child.source_query("marts__run", odd)


def test_a_plan_the_child_does_not_know_opens_no_client_and_changes_nothing(
    copier: Copier, monkeypatch: pytest.MonkeyPatch
) -> None:
    honest = marts_copy.read_plan
    for change in (
        {"changed": {"ranges": [["2026", "2027"]], "nulls": False}},
        {"where": "true"},
    ):
        monkeypatch.setattr(
            marts_copy, "read_plan", lambda *given, c=change: {**honest(*given), **c}
        )
        with pytest.raises(StepRefusal) as stopped:
            copier.copy(
                orders(10, partition_column="ordered_at", partition_grain="day")
            )
        assert stopped.value.code == "copy.failed"
        assert not copier.started and as_it_was(copier)


def test_a_layout_by_a_column_the_mart_has_not_is_refused(copier: Copier) -> None:
    for table, sorted_by in (
        (orders(1), {"fct_orders": ("amount",)}),
        (orders(1, partition_column="amount", partition_grain="day"), {}),
        (orders(1, partition_column="ordered_at", partition_grain="week"), {}),
    ):
        with pytest.raises(StepRefusal, match=r"copy\.plan_refused"):
            copier.copy(table, sorted_by=sorted_by)
    assert not copier.started


def test_the_step_protects_itself_before_it_reads_the_credential(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    order: list[str] = []
    replies: list[Mapping[str, Any]] = []

    class Pipe:
        def __enter__(self) -> "Pipe":
            return self

        def __exit__(self, *_: object) -> None:
            pass

        def read(self) -> bytes:
            order.append("credential")
            return b"{}"

    def leave(code: int) -> None:
        raise SystemExit(code)

    child = marts_copy_child
    monkeypatch.setattr(child, "silence", lambda: None)
    monkeypatch.setattr(child, "protect_process", lambda: order.append("protected"))
    monkeypatch.setattr(child.os, "fdopen", lambda *_: Pipe())
    monkeypatch.setattr(child, "run", lambda *_: order.append("run"))
    monkeypatch.setattr(child, "answer", lambda _, reply: replies.append(reply))
    monkeypatch.setattr(child.os, "_exit", leave)
    with pytest.raises(SystemExit):
        child.main(["3", "4"])
    assert order == ["protected", "credential", "run"]
    assert replies == [{"copied": True}]

    def refuse() -> None:
        raise ProcessProtectionError("cannot make runner non-dumpable")

    order.clear()
    monkeypatch.setattr(child, "protect_process", refuse)
    with pytest.raises(SystemExit):
        child.main(["3", "4"])
    assert order == []
    assert replies[-1] == {"code": child.UNEXPECTED, "mart": None}


def test_the_supervisor_signs_in_at_google_whatever_the_key_says(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    account = throwaway_service_account() | {
        "token_uri": "https://attacker.example.com/token",
        "universe_domain": "attacker.example.com",
    }
    monkeypatch.setenv(OWNER_VARIABLE, json.dumps(account))
    info = credential_info(OWNER_VARIABLE)
    assert info["token_uri"] == "https://oauth2.googleapis.com/token"
    assert "attacker" not in json.dumps(info)


def test_the_clients_reach_fixed_hosts_whatever_the_key_says(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    given: list[dict[str, str]] = []

    def account_info(info: dict[str, str]) -> Any:
        from google.auth.credentials import AnonymousCredentials

        given.append(info)
        return AnonymousCredentials()  # type: ignore[no-untyped-call]

    monkeypatch.setattr(marts_copy_child, "service_account_info", account_info)
    monkeypatch.delenv("BIGQUERY_EMULATOR_HOST", raising=False)
    account = json.loads(CREDENTIAL) | {
        "token_uri": "https://attacker.example.com/token",
        "universe_domain": "attacker.example.com",
    }
    client, storage = marts_copy_child.google_clients(
        {"project": SOURCE.project, "location": SOURCE.location}, account
    )
    assert client._connection.API_BASE_URL == "https://bigquery.googleapis.com"
    assert storage.api_endpoint.removesuffix(":443") == "bigquerystorage.googleapis.com"
    assert "attacker" not in json.dumps(given)
    assert given[0]["token_uri"] == "https://oauth2.googleapis.com/token"


def test_the_lake_opens_with_the_lake_step_s_settings_and_utc(
    copier: Copier, monkeypatch: pytest.MonkeyPatch
) -> None:
    folder = copier.settings.folder
    extension = os.environ[lake.EXTENSION_DIRECTORY]

    def settings(connection: Any) -> dict[str, str]:
        with connection:
            return dict(
                connection.execute(
                    "select name, value from duckdb_settings()"
                ).fetchall()
            )

    before = os.umask(0o022)
    try:
        theirs = settings(lake_step.attach(folder, extension, MEMORY, 2))
        ours = settings(marts_copy_child.open_lake(folder, extension, MEMORY, 2))
        assert os.umask(0o022) == 0o027
        changed = {name for name in ours if ours[name] != theirs[name]}
        assert changed - {"TimeZone"} == {
            "allowed_directories",
            "enable_external_access",
        }
        assert ours["TimeZone"] == "UTC"
        assert ours["enable_external_access"] == "false"
        # DuckDB adds the folder it spills to.
        assert ours["allowed_directories"] == f"[{folder}/, {folder}/spill/]"
        with (
            marts_copy_child.open_lake(folder, extension, MEMORY, 2) as connection,
            pytest.raises(duckdb.Error, match="locked"),
        ):
            connection.execute("set extension_directory = '/tmp'")
    finally:
        os.umask(before)


@pytest.fixture
def outside(copier: Copier, tmp_path: Path) -> Path:
    """A file beside the lake's folder, whose name starts as the folder's does."""
    folder = copier.settings.folder
    file = folder.with_name(f"{folder.name}_outside.txt")
    file.write_text("outside")
    return file


def test_the_copy_s_duckdb_opens_nothing_outside_the_lake(
    copier: Copier, outside: Path
) -> None:
    folder, extension = copier.settings.folder, os.environ[lake.EXTENSION_DIRECTORY]
    before = os.umask(0o027)
    try:
        with marts_copy_child.open_lake(folder, extension, MEMORY, 2) as connection:
            for statement in (
                f"from read_text('{outside}')",
                f"from read_text('{folder}/../{outside.name}')",
                f"copy (select 1) to '{outside}.csv'",
                f"attach '{outside}.duckdb' as other",
                "from read_text('https://example.com/file.txt')",
            ):
                with pytest.raises(duckdb.PermissionException, match="Cannot access"):
                    connection.execute(statement)
            assert connection.execute(
                "select count(*) from lake.marts.fct_orders"
            ).fetchone() == (4,)
    finally:
        os.umask(before)
    assert sorted(outside.parent.glob(f"{outside.name}*")) == [outside]


def test_a_catalog_that_reads_outside_the_lake_is_not_attached(
    copier: Copier, outside: Path
) -> None:
    with duckdb.connect(str(copier.settings.catalog)) as connection:
        connection.execute("alter table ducklake_metadata rename to kept")
        connection.execute(
            "create view ducklake_metadata as select kept.* from kept, "
            f"read_text('{outside}')"
        )
        assert connection.execute("from ducklake_metadata").fetchall()
    folder, extension = copier.settings.folder, os.environ[lake.EXTENSION_DIRECTORY]
    before = os.umask(0o027)
    try:
        with pytest.raises(duckdb.PermissionException, match="Cannot access"):
            marts_copy_child.open_lake(folder, extension, MEMORY, 2)
    finally:
        os.umask(before)


@pytest.mark.parametrize("name", ["spill", "data/linked", "linked"])
def test_a_link_in_the_lake_s_folder_keeps_it_closed(
    copier: Copier, tmp_path: Path, name: str
) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    link = copier.settings.folder / name
    link.symlink_to(elsewhere)
    folder, extension = copier.settings.folder, os.environ[lake.EXTENSION_DIRECTORY]
    before = os.umask(0o027)
    try:
        with pytest.raises(marts_copy_child.CopyError, match="lake_unopened"):
            marts_copy_child.open_lake(folder, extension, MEMORY, 2)
    finally:
        os.umask(before)
    link.unlink()
    copier.copy(orders(10))
    assert copier.rows("select count(*) from lake.marts.fct_orders") == [(10,)]


@pytest.mark.parametrize("planted", ["missing", "link"])
def test_a_lake_that_was_not_restored_is_not_opened(
    copier: Copier, planted: str
) -> None:
    catalog = copier.settings.catalog
    moved = catalog.with_name("elsewhere")
    catalog.rename(moved)
    if planted == "link":
        catalog.symlink_to(moved)
    with pytest.raises(StepRefusal) as refused:
        copier.copy(orders(10))
    assert refused.value.refused.value == "lake_unopened"
    assert not copier.started and catalog.is_symlink() == (planted == "link")


def test_a_plan_larger_than_a_pipe_arrives_whole(copier: Copier) -> None:
    names = [f"column_{index:04}_{'x' * 200}" for index in range(900)]
    wide = SourceTable(
        "fct_orders",
        (*ORDER_COLUMNS, *(column(name, "BIGINT") for name in names)),
        10,
        1,
    )
    # The rows have not these columns, which only a child that read the plan can say.
    with pytest.raises(StepRefusal) as refused:
        copier.copy(wide)
    assert refused.value.refused.value == "read_failed"


def test_isolated_python_ignores_what_a_project_puts_in_its_way(tmp_path: Path) -> None:
    for package in ("google", "pyarrow", "duckdb"):
        (tmp_path / package).mkdir()
        (tmp_path / package / "__init__.py").write_text("raise SystemExit('planted')")
    result = subprocess.run(
        [sys.executable, "-I", str(marts_copy.CHILD_SCRIPT)],
        cwd=tmp_path,
        env={
            "PATH": os.defpath,
            "PYTHONPATH": str(tmp_path),
            "HOME": str(tmp_path),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    # It got through its imports, to the arguments it was not given.
    assert "not enough values to unpack" in result.stderr


def test_the_real_context_starts_the_step_with_its_own_environment(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "openai-test-value")
    monkeypatch.setenv("DATABASE_URL_COPY", "postgresql://user:value@host/db")
    script = "import json, os; print(json.dumps(sorted(os.environ)))"
    result = context.run_step(
        "marts_copy", "dbt_build", [sys.executable, "-I", "-c", script]
    )
    added = {"__CF_USER_TEXT_ENCODING", "LC_CTYPE"}
    assert set(json.loads(result.output_tail)) - added <= MARTS_COPY_ENVIRONMENT
