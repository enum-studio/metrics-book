from dataclasses import replace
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
                "read_at": "2026-11-17T01:00:00Z",
                "freshness_run_id": original,
            },
            # Its last load failed: nothing counts as loaded, and what the load
            # before it read still says how far the data goes.
            "raw_table:raw_other.orders": {
                "read_at": "2026-11-17T01:00:00Z",
                "freshness_run_id": original,
            },
            "raw_table:raw_records.orders": {
                "ingested_at": "2026-11-17T02:00:01Z",
                "read_at": "2026-11-17T02:00:00Z",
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
        steps: list[tuple[str, str, int, dict[str, object] | None]] = [
            ("shop", "dlt_pipeline", 1, None),
            ("shop.orders", "dlt_resource", 1, {"tables": {"orders": rows}}),
            ("dbt build", "dbt_build", 3, None),
            (model, "dbt_model", 3, None),
            ("publish", "publish", 4, {"run_id": run, "marts": ["orders"]}),
        ]
        for name, kind, hour, detail in steps:
            insert_step(
                connection,
                run_id=run,
                name=name,
                kind=kind,
                started_at=datetime(2026, 12, day, hour, tzinfo=UTC),
                wall_ms=1000,
                status="passed",
                detail=detail,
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
            "read_at": "2026-12-11T01:00:00Z",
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


MODELS = ["stg_orders", "fct_orders", "fct_daily", "fct_refunds"]


def _chain(
    context: JobContext,
    day: int,
    skipped: tuple[str, ...] = (),
    *,
    recorded: bool = True,
    loaded: bool = True,
) -> str:
    """A chain that loads new orders and refunds, builds and publishes."""
    connection = context.connection
    run = start_run(connection, job="chain", trigger="manual", git_sha=context.git_sha)
    selection: dict[str, object] | None = (
        {"selection": {"exclude": " ".join(skipped)}} if skipped else None
    )
    steps: list[tuple[str, str, int, dict[str, object] | None]] = [
        ("shop", "dlt_pipeline", 1, None),
        ("shop.orders", "dlt_resource", 1, {"tables": {"orders": 9}}),
        ("shop.refunds", "dlt_resource", 1, {"tables": {"refunds": 9}}),
    ]
    if not loaded:
        steps.clear()
    if recorded:
        steps.append(("dbt build", "dbt_build", 3, selection))
        steps += [
            (f"model.example.{model}", "dbt_model", 3, None)
            for model in MODELS
            if model not in skipped
        ]
    steps.append(("publish", "publish", 4, {"run_id": run, "marts": MODELS}))
    for name, kind, hour, detail in steps:
        insert_step(
            connection,
            run_id=run,
            name=name,
            kind=kind,
            started_at=datetime(2026, 12, day, hour, tzinfo=UTC),
            wall_ms=1000,
            status="passed",
            detail=detail,
        )
    return run


def _load(
    context: JobContext, day: int, tables: dict[str, int], *, nothing_new: bool = True
) -> None:
    """A load alone, in which the resource of the orders names these tables."""
    run = start_run(
        context.connection, job="load", trigger="manual", git_sha=context.git_sha
    )
    detail = {"answered": True, "nothing_new": nothing_new, "tables": tables}
    for name, kind, extra in (
        ("shop", "dlt_pipeline", None),
        ("shop.orders", "dlt_resource", detail),
    ):
        insert_step(
            context.connection,
            run_id=run,
            name=name,
            kind=kind,
            started_at=datetime(2026, 12, day, 1, tzinfo=UTC),
            wall_ms=1000,
            status="passed",
            detail=extra,
        )


def _shop(
    renamed: dict[str, str] | None = None,
    tables: tuple[str, ...] = ("orders", "refunds"),
) -> Graph:
    """Orders is read by stg_orders, that by fct_orders and that by fct_daily;
    refunds by fct_refunds, and by a model new in this commit that nothing has
    built. `renamed` gives models new names."""
    names = {model: model for model in (*MODELS, "fct_new")} | (renamed or {})
    return Graph(
        [
            Node("source:shop", "source", "source", "shop"),
            *(
                Node(f"raw_table:raw_shop.{table}", "raw_table", "raw", table)
                for table in tables
            ),
            *(
                Node(
                    f"dbt_model:{model}",
                    "dbt_model",
                    "mart",
                    model,
                    attrs={"unique_id": f"model.example.{model}"},
                )
                for model in names.values()
            ),
        ],
        [
            Edge(f"dbt_model:{names[child]}", parent, "table", "depends_on")
            for child, parent in (
                ("stg_orders", "raw_table:raw_shop.orders"),
                ("fct_orders", f"dbt_model:{names['stg_orders']}"),
                ("fct_daily", f"dbt_model:{names['fct_orders']}"),
                ("fct_refunds", "raw_table:raw_shop.refunds"),
                ("fct_new", "raw_table:raw_shop.refunds"),
            )
        ],
    )


def _dates(context: JobContext, graph: Graph, name: str) -> dict[str, str]:
    """The day under this name of each raw table that has one."""
    return {
        id.removeprefix("raw_table:raw_shop."): evidence[name][:10]
        for id, evidence in read_freshness(context, graph).items()
        if name in evidence
    }


def _loaded(
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    served: str,
    renamed: dict[str, str] | None = None,
) -> dict[str, str]:
    """The load date of each raw table."""
    monkeypatch.setattr(
        type(context.warehouse), "current_run", lambda warehouse: served
    )
    return _dates(context, _shop(renamed), "ingested_at")


def test_a_source_that_answers_with_nothing_new_was_still_read(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`read_at` moves with every load whose source answered, rows or not, and
    stays where a load asked nobody. `ingested_at` moves with rows only.
    `checked_at` is a load that says it had nothing new, unless one has failed
    since."""
    connection = context.connection

    def load(hour: int, detail: dict[str, object], *, failed: bool = False) -> str:
        run = start_run(
            connection, job="chain", trigger="manual", git_sha=context.git_sha
        )
        steps: list[tuple[str, str, int, dict[str, object] | None]] = [
            ("shop", "dlt_pipeline", hour, None),
            ("shop.orders", "dlt_resource", hour, detail),
            ("dbt build", "dbt_build", hour + 1, None),
            ("model.example.fct_orders", "dbt_model", hour + 1, None),
            ("publish", "publish", hour + 1, {"run_id": run}),
        ]
        for name, kind, at, extra in steps:
            insert_step(
                connection,
                run_id=run,
                name=name,
                kind=kind,
                started_at=datetime(2026, 12, 9, at, tzinfo=UTC),
                wall_ms=1000,
                status="failed" if failed and name == "shop" else "passed",
                detail=extra,
            )
        return run

    graph = Graph(
        [
            Node("source:shop", "source", "source", "shop"),
            Node("raw_table:raw_shop.orders", "raw_table", "raw", "orders"),
            Node(
                "dbt_model:fct_orders",
                "dbt_model",
                "mart",
                "fct_orders",
                attrs={"unique_id": "model.example.fct_orders"},
            ),
        ],
        [
            Edge(
                "dbt_model:fct_orders",
                "raw_table:raw_shop.orders",
                "table",
                "depends_on",
            )
        ],
    )

    def seen(run: str) -> tuple[object, ...]:
        monkeypatch.setattr(
            type(context.warehouse), "current_run", lambda warehouse: run
        )
        table = read_freshness(context, graph)["raw_table:raw_shop.orders"]
        return tuple(
            table.get(each) for each in ("ingested_at", "read_at", "checked_at")
        )

    answered: dict[str, object] = {"answered": True, "tables": {}}
    nothing: dict[str, object] = {
        "answered": True,
        "nothing_new": True,
        "tables": {"orders": 0},
    }
    # Asked, and never a row: only the check is known.
    asked = "2026-12-09T00:00:00Z"
    assert seen(load(0, nothing)) == (None, asked, asked)
    first = "2026-12-09T01:00:01Z"
    assert seen(load(1, {"answered": True, "tables": {"orders": 9}})) == (
        first,
        "2026-12-09T01:00:00Z",
        None,
    )
    # Answered, with no table to name. An older runner's step says no more, and one
    # that got rows it had already, or fills several tables, says it is not so.
    assert seen(load(2, answered)) == (first, "2026-12-09T02:00:00Z", None)
    said: dict[str, object] = {**nothing, "nothing_new": False}
    assert seen(load(3, said)) == (first, "2026-12-09T03:00:00Z", None)
    quiet = "2026-12-09T04:00:00Z"
    assert seen(load(4, nothing)) == (first, quiet, quiet)
    # Asked nobody: the read before it stands.
    served = load(7, {"tables": {}})
    assert seen(served) == (first, quiet, quiet)
    # A copy is judged by its own load, whatever its source answers.
    table = graph.nodes["raw_table:raw_shop.orders"]
    graph.nodes[table.id] = replace(table, attrs={"frozen": True})
    assert seen(served) == (first, quiet, None)
    graph.nodes[table.id] = table
    # A failed load may have written a part, so nothing before it counts.
    assert seen(load(10, nothing, failed=True)) == (None, quiet, None)
    # The source has answered since, with rows it had, and then with none.
    assert seen(load(12, said)) == (None, "2026-12-09T12:00:00Z", None)
    later = "2026-12-09T13:00:00Z"
    assert seen(load(13, nothing)) == (None, later, later)


def test_a_check_counts_for_the_tables_its_own_load_names(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A child table follows its root. A table that another load of the resource
    filled is not in this one's answer."""
    _chain(context, 11)
    _load(context, 12, {"orders": 3, "orders_old": 3}, nothing_new=False)
    _load(context, 20, {"orders": 0, "orders__items": 0})
    served = _chain(context, 21, loaded=False)
    graph = _shop(tables=("orders", "orders__items", "orders_old", "refunds"))
    monkeypatch.setattr(
        type(context.warehouse), "current_run", lambda warehouse: served
    )
    assert _dates(context, graph, "checked_at") == {
        "orders": "2026-12-20",
        "orders__items": "2026-12-20",
    }


def test_a_check_counts_once_a_build_that_took_every_reader_has_followed(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    """As a load does: what a partial build skipped serves what it had."""
    whole = _chain(context, 11)
    _load(context, 20, {"orders": 0})
    partial = _chain(context, 21, ("fct_orders",), loaded=False)
    graph = _shop()

    def checked(served: str) -> dict[str, str]:
        monkeypatch.setattr(
            type(context.warehouse), "current_run", lambda warehouse: served
        )
        return _dates(context, graph, "checked_at")

    assert checked(partial) == {}
    after = _chain(context, 22, loaded=False)
    assert checked(after) == {"orders": "2026-12-20"}
    # A load that finished after the served build is in nothing that is served.
    _load(context, 23, {"orders": 0, "refunds": 0})
    assert checked(after) == {"orders": "2026-12-20"}
    # Back to the build before the check: nobody had asked by then.
    insert_step(
        context.connection,
        run_id=start_run(
            context.connection,
            job="rollback",
            trigger="manual",
            git_sha=context.git_sha,
        ),
        name="rollback",
        kind="rollback",
        started_at=datetime(2026, 12, 24, tzinfo=UTC),
        wall_ms=1000,
        status="passed",
        detail={"run_id": whole},
    )
    assert checked(whole) == {}
    assert _dates(context, graph, "ingested_at")["orders"] == "2026-12-11"


def test_a_load_is_no_news_to_a_model_the_build_skipped(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A chain with a selection loads every source and builds a part. What it
    skipped is served with its old rows, so its inputs keep their old dates."""
    _chain(context, 11)
    served = _chain(context, 21, ("fct_orders",))
    assert _loaded(context, monkeypatch, served) == {
        "orders": "2026-12-11",
        "refunds": "2026-12-21",
    }
    # fct_daily is built from the old fct_orders, and the next chain builds
    # fct_orders without it: each is newer than day 11, the rows of one are not.
    _chain(context, 22, ("stg_orders", "fct_orders"))
    served = _chain(context, 23, ("fct_daily",))
    assert _loaded(context, monkeypatch, served) == {
        "orders": "2026-12-11",
        "refunds": "2026-12-23",
    }
    # Once one build takes them all along, the load counts.
    served = _chain(context, 24)
    assert _loaded(context, monkeypatch, served)["orders"] == "2026-12-24"


def test_a_deploy_that_renames_a_skipped_model_clears_no_warning(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    _chain(context, 11)
    # fct_daily is built on the fct_orders of day 11.
    served = _chain(context, 21, ("fct_orders",))
    monkeypatch.setattr(context, "git_sha", "f" * 40)
    assert (
        _loaded(context, monkeypatch, served, {"fct_orders": "fct_orders_v2"})["orders"]
        == "2026-12-11"
    )


def test_a_publication_with_no_build_on_record_dates_nothing_behind_it(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    _chain(context, 11)
    # Published, but its build is not on record: what it built is not known.
    _chain(context, 21, recorded=False)
    served = _chain(context, 22, ("fct_orders", "fct_daily"))
    assert "orders" not in _loaded(context, monkeypatch, served)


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
