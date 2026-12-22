from datetime import UTC, datetime
from decimal import Decimal
from typing import Literal

import pytest

from metrics_book_runner.catalog.freshness import read_freshness
from metrics_book_runner.catalog.graph import Edge, Graph, Node
from metrics_book_runner.context import JobContext
from metrics_book_runner.records import insert_step, start_run
from metrics_book_runner.warehouses import WarehouseError


def test_freshness_uses_the_served_build_and_its_last_verified_inputs(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    connection = context.connection

    def new_run(job: str, trigger: Literal["manual", "bench"] = "manual") -> str:
        return start_run(
            connection,
            job=job,
            trigger=trigger,
            git_sha=context.git_sha,
            scale=Decimal("1") if trigger == "bench" else None,
        )

    def step(
        run: str,
        hour: int,
        name: str,
        kind: str,
        status: str = "passed",
        detail: dict[str, object] | None = None,
    ) -> None:
        insert_step(
            connection,
            run_id=run,
            name=name,
            kind=kind,
            started_at=datetime(2026, 11, 17, hour, tzinfo=UTC),
            wall_ms=1000,
            status=status,
            detail=detail,
        )

    def load(hour: int, package: str, rows: int, *, failed: bool = False) -> None:
        run = new_run("load")
        step(run, hour, package, "dlt_pipeline", "failed" if failed else "passed")
        step(
            run,
            hour,
            f"{package}.orders",
            "dlt_resource",
            detail={"tables": {"orders": rows, "orders__items": 0}},
        )

    load(1, "shop", 15)
    load(2, "shop", 0)
    load(1, "other", 3)
    load(2, "other", 1, failed=True)
    # Records replace their tables, so an empty record type's load counts.
    load(1, "records", 2)
    load(2, "records", 0)
    bench = new_run("bench", "bench")
    step(bench, 2, "shop", "dlt_pipeline")
    step(bench, 2, "shop.orders", "dlt_resource", detail={"tables": {"orders": 90}})

    model = "model.example.orders"
    original = new_run("chain")
    step(original, 3, "dbt build", "dbt_build")
    step(original, 3, model, "dbt_model")
    step(
        original,
        3,
        "publish",
        "publish",
        detail={"run_id": original, "marts": ["orders"]},
    )

    load(4, "shop", 45)
    later = new_run("chain")
    step(later, 5, "dbt build", "dbt_build")
    step(later, 5, model, "dbt_model")
    step(later, 5, "publish", "publish", detail={"run_id": later, "marts": ["orders"]})
    rollback = new_run("rollback")
    step(rollback, 6, "rollback", "rollback", detail={"run_id": original})

    graph = Graph(
        [
            Node("source:shop", "source", "source", "shop"),
            Node("source:other", "source", "source", "other"),
            Node("raw_table:raw_shop.orders", "raw_table", "raw", "orders"),
            Node(
                "raw_table:raw_shop.orders__items", "raw_table", "raw", "orders__items"
            ),
            Node("raw_table:raw_other.orders", "raw_table", "raw", "orders"),
            Node("source:records", "source", "source", "records"),
            Node("raw_table:raw_records.orders", "raw_table", "raw", "orders"),
            Node(
                "dbt_model:orders",
                "dbt_model",
                "mart",
                "orders",
                attrs={"unique_id": model},
            ),
            Node(
                "dbt_model:missing",
                "dbt_model",
                "mart",
                "missing",
                attrs={"unique_id": "model.example.missing"},
            ),
        ]
    )
    with monkeypatch.context() as patched:
        patched.setattr(type(context.warehouse), "current_run", lambda warehouse: later)
        assert read_freshness(context, graph) == {}
        patched.setattr(
            type(context.warehouse), "current_run", lambda warehouse: original
        )
        assert read_freshness(context, graph) == {
            "dbt_model:orders": {
                "transformed_at": "2026-11-17T03:00:01Z",
                "freshness_run_id": original,
            },
            "raw_table:raw_shop.orders": {
                "ingested_at": "2026-11-17T01:00:01Z",
                "freshness_run_id": original,
            },
            "raw_table:raw_records.orders": {
                "ingested_at": "2026-11-17T02:00:01Z",
                "freshness_run_id": original,
            },
        }


def test_a_deploys_own_catalog_job_keeps_the_load_times(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A deploy of a new commit runs catalog alone, before any chain at that
    commit: what is served, and when it was loaded, did not change."""
    connection = context.connection
    model = "model.example.orders"

    def nightly(day: int, rows: int) -> str:
        run = start_run(
            connection, job="chain", trigger="schedule", git_sha=context.git_sha
        )
        for name, kind, hour, detail in (
            ("shop", "dlt_pipeline", 1, None),
            ("shop.orders", "dlt_resource", 1, {"tables": {"orders": rows}}),
            ("dbt build", "dbt_build", 3, None),
            (model, "dbt_model", 3, None),
            ("publish", "publish", 4, {"run_id": "", "marts": ["orders"]}),
        ):
            insert_step(
                connection,
                run_id=run,
                name=name,
                kind=kind,
                started_at=datetime(2026, 12, day, hour, tzinfo=UTC),
                wall_ms=1000,
                status="passed",
                detail={**detail, "run_id": run} if kind == "publish" else detail,
            )
        return run

    nightly(11, 15)
    # The source has read an unchanged copy since: every load passed with 0 rows.
    nightly(21, 0)
    served = nightly(22, 0)
    graph = Graph(
        [
            Node("source:shop", "source", "source", "shop"),
            Node("raw_table:raw_shop.orders", "raw_table", "raw", "orders"),
            Node(
                "dbt_model:orders",
                "dbt_model",
                "mart",
                "orders",
                attrs={"unique_id": model},
            ),
        ]
    )
    monkeypatch.setattr(
        type(context.warehouse), "current_run", lambda warehouse: served
    )
    expected = {
        "dbt_model:orders": {
            "transformed_at": "2026-12-22T03:00:01Z",
            "freshness_run_id": served,
        },
        "raw_table:raw_shop.orders": {
            "ingested_at": "2026-12-11T01:00:01Z",
            "freshness_run_id": served,
        },
    }
    assert read_freshness(context, graph) == expected

    monkeypatch.setattr(context, "git_sha", "f" * 40)
    assert read_freshness(context, graph) == expected

    # A chain that brought new rows and then stopped in its build serves
    # nothing, so its load is not what a page shows.
    stopped = start_run(
        connection, job="chain", trigger="schedule", git_sha=context.git_sha
    )
    for name, kind, status, detail in (
        ("shop", "dlt_pipeline", "passed", None),
        ("shop.orders", "dlt_resource", "passed", {"tables": {"orders": 40}}),
        (model, "dbt_model", "passed", None),
        ("dbt build", "dbt_build", "failed", None),
    ):
        insert_step(
            connection,
            run_id=stopped,
            name=name,
            kind=kind,
            started_at=datetime(2026, 12, 23, 1, tzinfo=UTC),
            wall_ms=1000,
            status=status,
            detail=detail,
        )
    assert read_freshness(context, graph) == expected


def test_a_load_is_no_news_to_a_model_the_build_skipped(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A chain with a selection loads every source and builds a part. What it
    skipped is served with its old rows, so its inputs keep their old dates."""
    connection = context.connection

    def chain(day: int, models: list[str], selection: dict[str, str] | None) -> str:
        run = start_run(
            connection, job="chain", trigger="manual", git_sha=context.git_sha
        )
        for name, kind, hour, detail in [
            ("shop", "dlt_pipeline", 1, None),
            *(
                (f"shop.{table}", "dlt_resource", 1, {"tables": {table: 9}})
                for table in ("orders", "refunds")
            ),
            ("dbt build", "dbt_build", 3, {"selection": selection}),
            *((f"model.example.{model}", "dbt_model", 3, None) for model in models),
            ("publish", "publish", 4, {"run_id": run, "marts": models}),
        ]:
            insert_step(
                connection,
                run_id=run,
                name=name,
                kind=kind,
                started_at=datetime(2026, 12, day, hour, tzinfo=UTC),
                wall_ms=1000,
                status="passed",
                detail=None if detail == {"selection": None} else detail,
            )
        return run

    models = ["stg_orders", "fct_orders", "fct_refunds"]
    chain(11, models, None)
    served = chain(22, ["stg_orders", "fct_refunds"], {"exclude": "fct_orders"})
    graph = Graph(
        [
            Node("source:shop", "source", "source", "shop"),
            *(
                Node(f"raw_table:raw_shop.{table}", "raw_table", "raw", table)
                for table in ("orders", "refunds")
            ),
            *(
                Node(
                    f"dbt_model:{model}",
                    "dbt_model",
                    "mart",
                    model,
                    attrs={"unique_id": f"model.example.{model}"},
                )
                # The last is new in this commit, so nothing built it yet.
                for model in (*models, "fct_new")
            ),
        ],
        [
            Edge(f"dbt_model:{child}", parent, "table", "depends_on")
            for child, parent in (
                ("stg_orders", "raw_table:raw_shop.orders"),
                ("fct_orders", "dbt_model:stg_orders"),
                ("fct_refunds", "raw_table:raw_shop.refunds"),
                ("fct_new", "raw_table:raw_shop.refunds"),
            )
        ],
    )
    monkeypatch.setattr(
        type(context.warehouse), "current_run", lambda warehouse: served
    )
    found = read_freshness(context, graph)
    assert {
        id: each["ingested_at"] for id, each in found.items() if "ingested_at" in each
    } == {
        "raw_table:raw_shop.orders": "2026-12-11T01:00:01Z",
        "raw_table:raw_shop.refunds": "2026-12-22T01:00:01Z",
    }

    # Once a build takes it along, the load counts.
    rebuilt = chain(23, models, None)
    monkeypatch.setattr(
        type(context.warehouse), "current_run", lambda warehouse: rebuilt
    )
    assert (
        read_freshness(context, graph)["raw_table:raw_shop.orders"]["ingested_at"]
        == "2026-12-23T01:00:01Z"
    )


def test_a_failed_freshness_read_says_so_in_the_log(
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    graph = Graph([Node("dbt_model:orders", "dbt_model", "mart", "orders")])

    def unreadable(warehouse: object) -> str:
        raise WarehouseError("marker at /srv/private: login refused")

    monkeypatch.setattr(type(context.warehouse), "current_run", unreadable)
    assert read_freshness(context, graph) == {}
    said = capsys.readouterr().err
    assert "mbr: catalog.freshness_unread: " in said
    assert "WarehouseError" in said
    assert "private" not in said

    # Nothing published yet is no failure, and says nothing.
    monkeypatch.setattr(type(context.warehouse), "current_run", lambda warehouse: None)
    assert read_freshness(context, graph) == {}
    assert capsys.readouterr().err == ""


def test_a_model_a_partial_build_skipped_keeps_the_time_it_was_last_built(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    connection = context.connection
    built, skipped = "model.example.orders", "model.example.events"

    def chain(hour: int, models: list[str], selection: dict[str, str] | None) -> str:
        run = start_run(
            connection, job="chain", trigger="manual", git_sha=context.git_sha
        )
        for name, kind, detail in [
            ("dbt build", "dbt_build", {"selection": selection} if selection else None),
            *((model, "dbt_model", None) for model in models),
            ("publish", "publish", {"run_id": run, "marts": ["orders", "events"]}),
        ]:
            insert_step(
                connection,
                run_id=run,
                name=name,
                kind=kind,
                started_at=datetime(2026, 12, 8, hour, tzinfo=UTC),
                wall_ms=1000,
                status="passed",
                detail=detail,
            )
        return run

    chain(1, [built, skipped], None)
    chain(2, [built], {"exclude": "events"})
    served = chain(3, [built], {"exclude": "events"})
    graph = Graph(
        [
            Node(
                f"dbt_model:{name}",
                "dbt_model",
                "mart",
                name,
                attrs={"unique_id": model},
            )
            for name, model in (("orders", built), ("events", skipped))
        ]
    )
    monkeypatch.setattr(
        type(context.warehouse), "current_run", lambda warehouse: served
    )

    # Both are evidence for the served publication; events was built at 1.
    assert read_freshness(context, graph) == {
        "dbt_model:orders": {
            "transformed_at": "2026-12-08T03:00:01Z",
            "freshness_run_id": served,
        },
        "dbt_model:events": {
            "transformed_at": "2026-12-08T01:00:01Z",
            "freshness_run_id": served,
        },
    }
