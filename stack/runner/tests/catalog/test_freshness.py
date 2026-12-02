from datetime import UTC, datetime
from decimal import Decimal
from typing import Literal

import pytest

from metrics_book_runner.catalog.freshness import read_freshness
from metrics_book_runner.catalog.graph import Graph, Node
from metrics_book_runner.context import JobContext
from metrics_book_runner.records import insert_step, start_run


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
        }
