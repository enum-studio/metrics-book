import uuid
from pathlib import Path
from typing import Any, cast

import psycopg
import pytest
from runner_support import steps, write_job
from testkit.postgres import Database

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import JobError, find_job
from metrics_book_runner.jobs import usage as usage_job


def seed(database: Database) -> None:
    """Two allowed reads an hour old, past the rollup's settle time, after a
    watermark that skips everything earlier tests left in audit_event."""
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute("truncate usage_read, usage_day")
        owner.execute(
            "update usage_rollup_state set last_audit_id = "
            "(select coalesce(max(id), 0) from audit_event)"
        )
        for action, metrics in (("query", ["revenue"]), ("describe", [])):
            owner.execute(
                "insert into audit_event (at, principal_kind, principal_id, roles, "
                "via, request_id, action, resource_kind, resource_id, decision, "
                "status, dataset, metrics) values (now() - interval '1 hour', "
                "'person', 'usage-test', '{viewer}', 'browser', %s, %s, 'dataset', "
                "'sales', 'allow', 'ok', 'sales', %s)",
                (str(uuid.uuid4()), action, metrics),
            )


def detail(step: dict[str, object]) -> dict[str, Any]:
    return cast(dict[str, Any], step["detail"])


def counts(database: Database) -> tuple[list[tuple[object, ...]], ...]:
    with psycopg.connect(database.url("migrator")) as owner:
        read = owner.execute(
            "select resource_kind, resource_key, door, reads from usage_read "
            "order by 1, 2"
        ).fetchall()
        day = owner.execute(
            "select resource_kind, resource_key, door, people, agents, reads "
            "from usage_day order by 1, 2"
        ).fetchall()
    return read, day


def test_rollup_counts_the_reads_and_a_second_run_adds_nothing(
    context: JobContext, database: Database
) -> None:
    seed(database)
    job = find_job("usage", context.project.root)

    job(context)

    assert counts(database) == (
        [("dataset", "sales", "web", 2), ("metric", "sales.revenue", "web", 1)],
        [
            ("dataset", "sales", "web", 1, 0, 2),
            ("metric", "sales.revenue", "web", 1, 0, 1),
        ],
    )
    first = steps(context)
    assert [(s["name"], s["kind"], s["status"], s["rows"]) for s in first] == [
        ("usage", "ops", "passed", 2)
    ]
    assert detail(first[0])["batches"] == 1

    job(context)

    assert counts(database)[0] == [
        ("dataset", "sales", "web", 2),
        ("metric", "sales.revenue", "web", 1),
    ]
    second = steps(context)[1]
    assert (second["rows"], detail(second)["usage_read_upserted"]) == (0, 0)


def test_a_full_batch_repeats_up_to_the_bound(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []
    real = context.connection

    class Connection:
        def transaction(self) -> object:
            return real.transaction()

        def execute(self, query: str, *args: object) -> object:
            if "usage_rollup" not in query:
                return real.execute(query, *args)  # type: ignore[call-overload]
            calls.append(query)
            return real.execute(
                "select jsonb_build_object('rows_read', 200000, "
                "'usage_read_upserted', 1, 'days_recomputed', 1, 'purged', "
                "jsonb_build_object('usage_read', 0, 'usage_day', 0, "
                "'search_miss', 0), 'watermark', 5)"
            )

        def __getattr__(self, name: str) -> object:
            return getattr(real, name)

    fake = Connection()
    monkeypatch.setattr(context, "connection", fake, raising=False)
    usage_job.run(context)
    monkeypatch.setattr(context, "connection", real, raising=False)

    assert len(calls) == usage_job.MAX_BATCHES == 20
    recorded = detail(steps(context)[0])
    assert (recorded["batches"], recorded["rows_read"]) == (20, 4_000_000)


def test_project_cannot_shadow_the_core_usage_job(tmp_path: Path) -> None:
    write_job(tmp_path, "usage", "raise RuntimeError('project job')")
    with pytest.raises(JobError, match="takes the name of a core job"):
        find_job("usage", tmp_path)
