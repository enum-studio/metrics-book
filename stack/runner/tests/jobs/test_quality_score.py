"""The quality job: key mapping, the measured checks, the CLI's arithmetic, one
transactional write with 400 days of history, and the post-run hook."""

from collections.abc import Iterator
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import psycopg
import pytest
from jobs.quality_score_support import (
    catalog,
    check,
    document,
    resource,
    save_build,
    write_document,
)
from testkit.postgres import Database

from metrics_book.quality.score import resource_scores, rollup
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.jobs import chain
from metrics_book_runner.jobs import quality_score as quality


def test_each_catalog_id_maps_to_the_kind_and_key_the_api_stores() -> None:
    assert quality.resource_identity("metric:shop.total_sales", "metric") == (
        "metric",
        "shop.total_sales",
    )
    assert quality.resource_identity("dataset:shop", "dataset") == ("dataset", "shop")
    assert quality.resource_identity("dbt_model:fct_orders", "model") == (
        "model",
        "fct_orders",
    )
    assert quality.resource_identity("raw_table:raw.orders", "source") == (
        "source",
        "raw.orders",
    )
    assert quality.resource_identity("page:partners/[partner]", "page") == (
        "page",
        "partners/[partner]",
    )
    assert quality.resource_identity("model:fct_orders", "model") is None
    assert quality.resource_identity("dbt_model:", "model") is None


def measures(**values: Any) -> quality.Measures:
    now = datetime(2026, 11, 30, 12, tzinfo=UTC)
    given: dict[str, Any] = {
        "loaded": {"raw_table:raw.orders": now - timedelta(hours=52)},
        "targets": {"raw_table:raw.orders": 26.0},
        "upstream": {
            "metric:shop.total_sales": frozenset(
                {"dbt_model:fct_orders", "raw_table:raw.orders"}
            ),
            "dataset:shop": frozenset({"dbt_model:fct_orders", "raw_table:raw.orders"}),
        },
        **values,
    }
    return quality.Measures(
        now=now,
        tests={"dbt_model:fct_orders": (1, 2), "raw_table:raw.orders": (1, 1)},
        built=frozenset({"dbt_model:fct_orders"}),
        **given,
    )


def by_check(filled: dict[str, Any], key: str) -> dict[str, dict[str, Any]]:
    found = next(r for r in filled["resources"] if r["key"] == key)
    return {c["check"]: c for c in found["checks"]}


def test_measured_checks_earn_their_share_with_fixed_phrasing() -> None:
    filled = quality.fill(document(), measures(owners=frozenset({"shop.total_sales"})))

    metric = by_check(filled, "metric:shop.total_sales")
    assert (metric["business_owner"]["earned"], metric["business_owner"]["detail"]) == (
        1.0,
        "owner assigned",
    )
    assert metric["tests_pass"]["earned"] == 0.5
    assert metric["tests_pass"]["detail"] == "1 of 2 tests passing"
    assert metric["inputs_fresh"]["earned"] == 0.0
    assert (
        metric["inputs_fresh"]["detail"]
        == "0 of 1 inputs within their freshness target"
    )
    # An input that never loaded is named apart from a stale one.
    unloaded = by_check(
        quality.fill(document(), measures(loaded={})), "metric:shop.total_sales"
    )
    assert unloaded["inputs_fresh"]["detail"] == (
        "0 of 1 inputs within their freshness target, 1 with no load recorded"
    )
    model = by_check(filled, "dbt_model:fct_orders")
    assert model["built_in_last_run"]["earned"] == 1.0
    assert model["key_tested"]["detail"] == "written"
    source = by_check(filled, "raw_table:raw.orders")
    assert source["tests_pass"]["detail"] == "1 of 1 tests passing"
    assert source["loaded_within_target"]["earned"] == 0.0
    assert source["loaded_within_target"]["detail"] == "loaded 52 hours ago, target 26"


def test_the_36_hour_rule_applies_without_a_declared_target() -> None:
    filled = quality.fill(document(), measures(targets={}))

    source = by_check(filled, "raw_table:raw.orders")
    assert source["loaded_within_target"]["detail"] == "loaded 52 hours ago, target 36"
    fresh = quality.fill(
        document(),
        measures(
            targets={},
            loaded={"raw_table:raw.orders": datetime(2026, 11, 29, 12, tzinfo=UTC)},
        ),
    )
    assert by_check(fresh, "raw_table:raw.orders")["loaded_within_target"][
        "earned"
    ] == (1.0)
    assert by_check(fresh, "dataset:shop")["inputs_fresh"]["earned"] == 1.0


def test_a_frozen_source_is_within_its_target_once_its_load_is_on_record() -> None:
    frozen = frozenset({"raw_table:raw.orders"})
    filled = quality.fill(document(), measures(frozen=frozen))

    source = by_check(filled, "raw_table:raw.orders")["loaded_within_target"]
    assert (source["earned"], source["detail"]) == (1.0, "frozen, loaded 52 hours ago")
    assert by_check(filled, "metric:shop.total_sales")["inputs_fresh"]["earned"] == 1.0

    undated = quality.fill(document(), measures(frozen=frozen, loaded={}))
    source = by_check(undated, "raw_table:raw.orders")["loaded_within_target"]
    assert source["earned"] == 0.0
    assert by_check(undated, "metric:shop.total_sales")["inputs_fresh"]["earned"] == 0.0


def test_a_source_asked_without_new_rows_counts_from_when_it_was_asked() -> None:
    now = datetime(2026, 11, 30, 12, tzinfo=UTC)
    orders = "raw_table:raw.orders"
    for loaded in ({orders: now - timedelta(days=90)}, {}):
        for hours, earned in ((5, 1.0), (40, 0.0)):
            checked = {orders: now - timedelta(hours=hours)}
            filled = quality.fill(
                document(),
                measures(loaded=loaded, checked=checked, targets={}),
            )
            source = by_check(filled, orders)["loaded_within_target"]
            assert (source["earned"], source["detail"]) == (
                earned,
                f"no new rows, checked {hours} hours ago, target 36",
            )
            inputs = by_check(filled, "metric:shop.total_sales")["inputs_fresh"]
            assert inputs["earned"] == earned
            assert "no load recorded" not in inputs["detail"]


def test_a_check_does_not_meet_a_target_the_source_declares() -> None:
    now = datetime(2026, 11, 30, 12, tzinfo=UTC)
    orders = "raw_table:raw.orders"
    checked = {orders: now - timedelta(hours=5)}
    for loaded, detail in (
        ({orders: now - timedelta(hours=52)}, "loaded 52 hours ago, target 26"),
        ({}, "no load recorded, target 26 hours"),
    ):
        filled = quality.fill(document(), measures(loaded=loaded, checked=checked))
        source = by_check(filled, orders)["loaded_within_target"]
        assert (source["earned"], source["detail"]) == (0.0, detail)
        inputs = by_check(filled, "metric:shop.total_sales")["inputs_fresh"]
        assert inputs["earned"] == 0.0


def test_inputs_fresh_earns_nothing_without_lineage() -> None:
    filled = quality.fill(document(), measures(upstream={}))

    inputs = by_check(filled, "metric:shop.total_sales")["inputs_fresh"]
    assert (inputs["earned"], inputs["detail"]) == (
        0.0,
        "no inputs in the catalog lineage",
    )
    # Lineage that reaches no loaded source still reads none.
    reads_models = quality.fill(
        document(),
        measures(upstream={"dataset:shop": frozenset({"dbt_model:fct_orders"})}),
    )
    assert by_check(reads_models, "dataset:shop")["inputs_fresh"]["earned"] == 1.0


def test_scores_use_the_cli_arithmetic() -> None:
    filled = quality.fill(document(), measures(owners=frozenset()))
    # The score module returns the API's kinds and bare keys, whole-number scores.
    scored = {(r["kind"], r["key"]): r for r in resource_scores(filled)}

    # 55 + 0 + 5 + 7.5 + 0, out of 100, rounded half up.
    assert scored["metric", "shop.total_sales"]["score"] == 68
    assert scored["dataset", "shop"]["score"] == 60
    assert scored["model", "fct_orders"]["score"] == 60
    assert scored["model", "fct_orders"]["documentation_score"] == 50
    assert scored["source", "raw.orders"]["score"] == 75
    totals = rollup(filled, list(scored.values()))
    # 0.4 * 68 + 0.25 * 60 + 0.2 * 60 + 0.15 * 75 = 65.45, rounded once to 65
    # (rounding to 65.5 first would give 66 and could flip a band).
    assert totals["project"]["score"] == 65
    assert quality.whole(67.5) == 68 and quality.whole(65.2) == 65
    assert quality.dimensions(
        next(r for r in filled["resources"] if r["kind"] == "metric")["checks"]
    ) == [
        {"name": "documentation", "points": 55.0, "max": 55},
        {"name": "ownership", "points": 5.0, "max": 15},
        {"name": "tests", "points": 7.5, "max": 15},
        {"name": "freshness", "points": 0.0, "max": 15},
    ]


def test_an_absent_type_leaves_the_project_score_to_the_others() -> None:
    only_metric = {**document(), "resources": document()["resources"][:1]}
    filled = quality.fill(only_metric, measures(owners=frozenset()))
    totals = rollup(filled, resource_scores(filled))

    assert set(totals["types"]) == {"metric"}
    assert totals["project"]["score"] == totals["types"]["metric"]["score"]


@pytest.fixture
def scored_context(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[JobContext]:
    # A chain asks this first. The stub warehouse serves nothing to read.
    monkeypatch.setattr(
        context.warehouse,
        "refuse_unreadable_served_generation",
        lambda context: None,
        raising=False,
    )
    write_document(context.project.root, document())
    save_build(context, tmp_path / "build")
    with catalog(context.connection, hours_ago=52):
        yield context


def rows(connection: psycopg.Connection[Any], sql: str) -> list[tuple[Any, ...]]:
    return connection.execute(sql).fetchall()


def test_the_job_scores_a_frozen_table_as_within_its_target(
    scored_context: JobContext,
) -> None:
    connection = scored_context.connection
    connection.execute(
        "update catalog_node set attrs = attrs || '{\"frozen\": true}'::jsonb "
        "where id = 'raw_table:raw.orders'"
    )

    quality.run(scored_context)

    ((checks,),) = rows(
        connection, "select checks from quality_score where resource_kind = 'source'"
    )
    assert "frozen, loaded 52 hours ago" in [check["detail"] for check in checks]


def test_the_job_scores_a_table_with_its_own_target_by_its_load(
    scored_context: JobContext,
) -> None:
    connection = scored_context.connection
    connection.execute(
        "update catalog_node set attrs = attrs "
        "|| jsonb_build_object('checked_at', %s::text) "
        "where id = 'raw_table:raw.orders'",
        ((datetime.now(UTC) - timedelta(hours=5)).isoformat(),),
    )
    quality.run(scored_context)
    [[checks]] = rows(
        connection,
        "select checks from quality_score where resource_kind = 'source' "
        "and resource_key = 'raw.orders'",
    )
    assert "loaded 52 hours ago, target 26" in [check["detail"] for check in checks]
    # What the 36-hour rule goes by instead, read from the same catalog.
    assert set(quality.table_times(connection, "checked_at")) == {
        "raw_table:raw.orders"
    }


def test_the_job_replaces_scores_and_keeps_400_days(
    scored_context: JobContext,
) -> None:
    connection = scored_context.connection
    today = connection.execute("select (now() at time zone 'utc')::date").fetchone()
    assert today is not None
    day: date = today[0]
    connection.execute(
        "insert into quality_score (resource_kind, resource_key, label, weight, "
        "score, documentation_score, dimensions, checks, build_sha) values "
        "('model', 'gone', 'Gone', 1, 10, 10, '[]', '[]', %s)",
        (scored_context.git_sha,),
    )
    for age in (0, 399, 400, 401):
        connection.execute(
            "insert into quality_score_day values (%s, 'model', 'gone', 10, 10, 1)",
            (day - timedelta(days=age),),
        )
        connection.execute(
            "insert into quality_project_day values (%s, 10, 10, '{}', %s)",
            (day - timedelta(days=age), scored_context.git_sha),
        )

    quality.run(scored_context)

    assert rows(
        connection,
        "select resource_kind, resource_key, score, documentation_score "
        "from quality_score order by 1, 2",
    ) == [
        ("dataset", "shop", 60, 100),
        ("metric", "shop.total_sales", 68, 100),
        ("model", "fct_orders", 60, 50),
        ("source", "raw.orders", 75, 100),
    ]
    (checks,) = connection.execute(
        "select checks from quality_score where resource_kind = 'metric'"
    ).fetchone() or (None,)
    assert {c["check"]: c["detail"] for c in checks} == {
        "definition": "written",
        "business_owner": "no owner assigned",
        "owning_team": "written",
        "tests_pass": "1 of 2 tests passing",
        "inputs_fresh": "0 of 1 inputs within their freshness target",
    }
    assert rows(
        connection,
        "select day, resource_key from quality_score_day "
        "where resource_key = 'gone' order by day",
    ) == [(day - timedelta(days=399), "gone")]
    project = rows(
        connection,
        "select day, score, type_scores->'metric'->>'count', build_sha "
        "from quality_project_day order by day",
    )
    assert project == [
        (day - timedelta(days=399), 10, None, scored_context.git_sha),
        (day, 65, "1", scored_context.git_sha),
    ]
    (step,) = rows(
        connection,
        "select status, rows, detail from run_step where name = 'quality_score'",
    )
    assert step == ("passed", 4, {"resources": 4, "skipped": {}})
    assert rows(
        connection,
        "select type_scores->'metric'->>'poor' from quality_project_day "
        "where day = (now() at time zone 'utc')::date",
    ) == [("0",)]


def test_an_owner_set_in_the_app_shows_at_the_next_run(
    scored_context: JobContext, server: Database
) -> None:
    """Through the migration's column grant: metric keys only."""
    with psycopg.connect(server.url("migrator"), autocommit=True) as migrator:
        migrator.execute(
            "insert into metric_owner (metric_key, email, assigned_by) values "
            "('shop.total_sales', 'ann@example.com', 'test')"
        )
        try:
            quality.run(scored_context)
        finally:
            migrator.execute("delete from metric_owner")

    (score,) = scored_context.connection.execute(
        "select score from quality_score where resource_kind = 'metric'"
    ).fetchone() or (None,)
    assert score == 78


def test_a_failed_chain_still_scores_and_fails(
    scored_context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    def broken(context: JobContext) -> None:
        raise RuntimeError("load failed")

    monkeypatch.setattr(chain, "find_job", lambda name, root: broken)

    with pytest.raises(RuntimeError, match="load failed"):
        chain.run(scored_context)

    assert rows(
        scored_context.connection,
        "select status from run_step where name = 'quality_score'",
    ) == [("passed",)]
    assert rows(scored_context.connection, "select count(*) from quality_score") == [
        (4,)
    ]


def test_a_failing_quality_job_is_recorded_and_never_fails_the_run(
    scored_context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    write_document(scored_context.project.root, {**document(), "format": 3})

    quality.after_run(scored_context)

    assert rows(
        scored_context.connection,
        "select status, detail from run_step where name = 'quality_score'",
    ) == [("failed", {"code": "quality.document_format", "cause": "QualityError"})]
    assert "mbr: quality.document_format" in capsys.readouterr().err


def test_an_image_without_the_document_leaves_the_score_alone(
    context: JobContext,
) -> None:
    quality.run(context)

    assert rows(context.connection, "select count(*) from run_step") == [(0,)]
    assert rows(context.connection, "select count(*) from quality_score") == [(0,)]


def test_an_ephemeral_model_counts_as_built_when_the_build_ran() -> None:
    manifest = {
        "nodes": {
            "model.p.stg": {
                "name": "stg",
                "config": {"materialized": "ephemeral"},
            },
            "model.p.fct": {"name": "fct", "config": {"materialized": "table"}},
        },
        "sources": {},
    }

    _, built, _ = quality.build_measures(manifest, {"results": []})
    _, never_ran, _ = quality.build_measures(manifest, None)

    assert built == frozenset({"dbt_model:stg"})
    assert never_ran == frozenset()


def test_poor_counts_the_stored_whole_number_score(
    scored_context: JobContext,
) -> None:
    # 49.6 rounds to the stored 50, which the API does not call poor.
    edge = resource(
        "model", "dbt_model:edge", 1, [check("documentation", "d", 100, 0.496)]
    )
    write_document(scored_context.project.root, {**document(), "resources": [edge]})

    quality.run(scored_context)

    assert rows(
        scored_context.connection,
        "select (select score from quality_score), "
        "(select type_scores->'model'->>'poor' from quality_project_day)",
    ) == [(50, "0")]


def test_a_lost_lock_writes_nothing(
    scored_context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    def lost(step: str) -> None:
        raise LockLost(step)

    monkeypatch.setattr(scored_context, "_confirm_locks", lost)

    with pytest.raises(LockLost):
        quality.run(scored_context)

    assert rows(scored_context.connection, "select count(*) from quality_score") == [
        (0,)
    ]


def test_a_refused_row_fails_the_step_and_keeps_the_others(
    scored_context: JobContext,
) -> None:
    bad = resource(
        "model", "dbt_model:a/b", 1, [check("tests", "tests_pass", 100, None)]
    )
    write_document(scored_context.project.root, document(bad))

    with pytest.raises(quality.QualityError, match=r"quality\.rows_refused"):
        quality.run(scored_context)

    assert rows(scored_context.connection, "select count(*) from quality_score") == [
        (4,)
    ]
    assert rows(
        scored_context.connection,
        "select status, rows from run_step where name = 'quality_score'",
    ) == [("failed", 4)]


@pytest.mark.parametrize("length", [299, 300, 301, 1_000_000])
def test_a_long_label_is_cut_and_refuses_no_row(
    scored_context: JobContext, length: int
) -> None:
    long = resource(
        "model",
        "dbt_model:fct_long",
        1,
        [check("tests", "tests_pass", 100, None)],
        label="x" * length,
    )
    write_document(scored_context.project.root, document(long))

    quality.run(scored_context)

    assert rows(
        scored_context.connection,
        "select label from quality_score where resource_key = 'fct_long'",
    ) == [("x" * length if length <= 300 else "x" * 299 + "…",)]


def test_every_row_refused_keeps_the_old_scores_and_fails_the_step(
    scored_context: JobContext,
) -> None:
    quality.run(scored_context)
    bad = resource(
        "model", "dbt_model:a/b", 1, [check("tests", "tests_pass", 100, None)]
    )
    value = {**document(), "resources": [bad]}
    write_document(scored_context.project.root, value)

    quality.after_run(scored_context)

    assert rows(scored_context.connection, "select count(*) from quality_score") == [
        (4,)
    ]
    assert rows(
        scored_context.connection,
        "select status, detail->>'code' from run_step "
        "where name = 'quality_score' order by id desc limit 1",
    ) == [("failed", "quality.all_rows_refused")]


def test_each_outcome_is_reported_so_an_endpoint_can_recover(
    scored_context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[str] = []
    monkeypatch.setattr(
        quality, "report", lambda outcome, environ: sent.append(outcome.status)
    )

    quality.after_run(scored_context)
    write_document(scored_context.project.root, {**document(), "format": 3})
    quality.after_run(scored_context)

    assert sent == ["passed", "failed"]


def test_a_prune_failure_after_catalog_does_not_score_twice(
    scored_context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []

    def job(name: str, root: Path) -> Any:
        def work(context: JobContext) -> None:
            calls.append(name)
            if name == "prune":
                raise RuntimeError("prune failed")
            if name == "catalog":
                quality.after_run(context)

        return work

    monkeypatch.setattr(chain, "find_job", job)

    with pytest.raises(RuntimeError, match="prune failed"):
        chain.run(scored_context)

    assert rows(
        scored_context.connection,
        "select count(*) from run_step where name = 'quality_score'",
    ) == [(1,)]
