"""Builds of part of a project in BigQuery: what is served afterwards, and what is
refused before dbt starts (D10 of docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).
After each run every served mart is compared with the run's own dataset, since the next
run starts from that one."""

from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from cloud_build_support import Shop, lose_the_volumes, run_schema

from metrics_book.output.refusal import RefusalError
from metrics_book.project.syncs import SyncDefinition
from metrics_book_runner.artifacts import carried_results
from metrics_book_runner.catalog.dbt import (
    generate_artifacts,
    read_artifacts,
    read_dbt,
)
from metrics_book_runner.catalog.graph import Graph
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.dbt_select import NAMED_VIEWS
from metrics_book_runner.jobs import transform
from metrics_book_runner.jobs.policy_tag_lineage import relation_types
from metrics_book_runner.jobs.transform import BUILD_STEP
from metrics_book_runner.warehouses import WarehouseRefusal
from metrics_book_runner.warehouses.cloud_build import (
    PREPARE_STEP,
    names_marts,
    view_left_out,
    with_upstream,
)

TOTALS = "select count(*) as orders from {{ ref('fct_orders') }}"


@pytest.fixture
def shop(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Shop:
    made = Shop(tmp_path, monkeypatch)
    made.cloud.source([(1, "ann")])
    return made


def run(shop: Shop, **arguments: object) -> JobContext:
    """One run, whose dataset holds what is served and nothing else."""
    context = shop.build(**arguments)
    shop.publish(context)
    assert shop.warehouse.current_run() == context.run_id
    assert shop.served_marts() == shop.cloud_marts(context.run_id)
    return context


def refused(
    shop: Shop, error: type[Exception] = WarehouseRefusal, **arguments: object
) -> Any:
    """What refuses the run, before dbt builds anything and with nothing changed."""
    run_id, served = shop.warehouse.current_run(), shop.served_marts()
    assert run_id is not None
    failed = shop.failed(error, **arguments)
    assert BUILD_STEP not in shop.step_names(failed)
    assert shop.served_marts() == served
    assert run_schema(run_id) in shop.cloud.runs()
    return getattr(shop.error, "refusals", [shop.error])[0]


def test_a_mart_left_out_is_served_as_it_was_and_not_read(shop: Shop) -> None:
    shop.add_visits()
    shop.cloud.visits([(1, "2026-01-05", "north")])
    first = run(shop)
    before = shop.served_marts()
    # Both change at the source, and one of the marts is built.
    shop.cloud.source([(2, "bo")])
    shop.cloud.visits([(1, "2026-01-05", "west")])
    shop.cloud.copied.clear()
    second = run(shop, select="stg_orders dim_customers")
    assert shop.served_marts() == {**before, "dim_customers": [("bo",)]}
    assert shop.copied_marts(second) == {"dim_customers"}
    # Their partitions were not asked for either, and dim_customers is made anew.
    assert shop.cloud.readings == []
    assert sorted(shop.cloud.copied) == [
        (run_schema(first.run_id), "fct_orders"),
        (run_schema(first.run_id), "fct_visits"),
    ]
    # An incremental mart that was left out adds to its own rows when it is built.
    third = run(shop, select="fct_visits fct_orders")
    assert shop.served() == [1, 2]
    assert shop.served_visits()[0][2] == "west"
    assert shop.visits_read(third)["read"] == "partitions"
    assert shop.copied_marts(third) == {"fct_orders", "fct_visits"}


def test_a_built_model_reads_the_marts_left_out(shop: Shop) -> None:
    shop.add("marts/fct_totals", "table", TOTALS)
    shop.cloud.source([(1, "ann"), (2, "bo")])
    run(shop)
    shop.cloud.source([(3, "cy")])
    context = run(shop, select="fct_totals")
    assert shop.copied_marts(context) == {"fct_totals"}
    assert (shop.served(), shop.served_marts()["fct_totals"]) == ([1, 2], [(2,)])


def test_whole_and_partial_runs_and_a_rollback_follow_each_other(shop: Shop) -> None:
    run(shop)
    shop.cloud.source([(2, "bo")])
    second = run(shop, select="stg_orders+", exclude="dim_customers")
    assert (shop.served(), shop.served("dim_customers")) == ([1, 2], ["ann"])
    shop.cloud.source([(3, "cy")])
    third = run(shop)
    assert (shop.served(), shop.served("dim_customers")) == ([1, 2, 3], ["cy"])
    # A whole run copies only what it adds to.
    assert shop.step(third, PREPARE_STEP)["detail"]["marts"] == ["fct_orders"]
    assert shop.roll_back() == second.run_id
    # The staging table is the third run's, as on duckdb: nothing rolls it back.
    fourth = run(shop, select="dim_customers")
    assert shop.step(fourth, PREPARE_STEP)["detail"]["served_run"] == second.run_id
    assert (shop.served(), shop.served("dim_customers")) == ([1, 2], ["cy"])


def test_a_failed_partial_run_is_no_start_for_the_next(shop: Shop) -> None:
    first = run(shop)
    shop.cloud.source([(9, "wrong")])
    shop.cloud.script(fail_test=True)
    failed = shop.failed(StepFailed, select="stg_orders fct_orders")
    assert "marts_copy" not in shop.step_names(failed)
    assert (shop.warehouse.current_run(), shop.served()) == (first.run_id, [1])
    shop.cloud.script()
    shop.cloud.source([(2, "bo")])
    run(shop, select="stg_orders fct_orders")
    assert (shop.served(), shop.served("dim_customers")) == ([1, 2], ["ann"])


def test_full_refresh_rebuilds_what_is_selected_and_nothing_else(shop: Shop) -> None:
    shop.add_visits()
    shop.cloud.visits([(1, "2026-01-05", "north")])
    run(shop)
    shop.cloud.source([(2, "bo")])
    shop.cloud.visits([])
    run(shop, select="stg_orders fct_orders", full_refresh=True)
    assert shop.served() == [2]
    # It would be empty, had it been rebuilt.
    assert len(shop.served_visits()) == 1


def test_a_mart_taken_out_of_the_project_leaves_with_a_partial_run(shop: Shop) -> None:
    run(shop)
    (shop.project.root / "transform/models/marts/dim_customers.sql").unlink()
    run(shop, select="stg_orders")
    assert shop.served_marts().keys() == {"fct_orders"}


def test_a_state_selector_finds_the_changed_mart_alone(shop: Shop) -> None:
    """Every mart has another dataset in each run, which is no change of the mart."""
    shop.add("marts/fct_totals", "table", TOTALS)
    run(shop)
    unchanged = run(shop, select="state:modified+")
    assert shop.step(unchanged, "dbt select")["detail"]["building"] == []
    assert "marts_copy" not in shop.step_names(unchanged)
    shop.edit("marts/dim_customers.sql", "distinct customer", "distinct  customer")
    changed = run(shop, select="state:modified+")
    assert shop.step(changed, "dbt select")["detail"]["building"] == [
        "model.shop.dim_customers"
    ]
    assert shop.copied_marts(changed) == {"dim_customers"}
    # The run before last built it, and the served one left it out.
    assert shop.roll_back() == unchanged.run_id
    again = run(shop, select="state:modified+")
    assert shop.copied_marts(again) == {"dim_customers"}


def test_a_served_mart_without_its_table_is_refused(shop: Shop) -> None:
    first = run(shop)
    (shop.cloud.folder / run_schema(first.run_id) / "dim_customers.arrow").unlink()
    refusal = refused(shop, select="fct_orders")
    assert refusal.code == "build.served_mart_missing"
    assert refusal.value == "dim_customers"
    # dbt makes it from nothing, so no row is at stake.
    assert "Build dim_customers in the same run" in refusal.suggestion
    assert "full_refresh" not in refusal.suggestion
    # What it advises works.
    run(shop, select="dim_customers fct_orders")


def test_an_incremental_mart_without_its_table_may_have_lost_rows(shop: Shop) -> None:
    first = run(shop)
    (shop.cloud.folder / run_schema(first.run_id) / "fct_orders.arrow").unlink()
    context = shop.context(select="dim_customers")
    with pytest.raises(WarehouseRefusal, match=r"build\.served_mart_missing"):
        context.warehouse.refuse_unreadable_served_generation(context)
    for selected in ("dim_customers", "fct_orders"):
        refusal = refused(shop, select=selected)
        assert refusal.code == "build.served_mart_missing"
        assert "Restore the table" in refusal.suggestion
        assert '{"full_refresh": true}' in refusal.suggestion
        assert ("build fct_orders too" in refusal.suggestion) is (
            selected == "dim_customers"
        )
    run(shop, select="fct_orders", full_refresh=True)


def test_a_mart_that_was_never_served_is_refused_before_the_build(shop: Shop) -> None:
    run(shop)
    shop.add("marts/fct_totals", "table", TOTALS)
    refusal = refused(shop, select="dim_customers")
    assert refusal.code == "partial_build_mart_unserved"
    assert refusal.value == ["fct_totals"]
    assert refusal.suggestion.endswith("or run without select and exclude.")
    run(shop, select="dim_customers fct_totals")


def test_a_function_that_read_a_mart_is_built_when_its_sql_changed(shop: Shop) -> None:
    """BigQuery keeps the SQL it had, which names an older run's dataset."""
    folder = shop.project.root / "transform/functions"
    folder.mkdir()
    (folder / "schema.yml").write_text(
        "functions:\n  - name: newest\n    returns: {data_type: int64}\n"
    )
    body = "(select max(order_id) from {{ ref('fct_orders') }})"
    (folder / "newest.sql").write_text(body)
    run(shop)
    (folder / "newest.sql").write_text(body.replace("fct_", "stg_"))
    refusal = refused(shop, RefusalError, select="stg_orders fct_orders")
    assert refusal.code == "partial_build_view_skipped"
    assert refusal.value == "function.shop.newest"
    run(shop, select="stg_orders fct_orders newest")
    # Its SQL is what it was, and names no mart.
    run(shop, select="fct_orders")


def test_a_first_run_builds_every_mart(shop: Shop) -> None:
    failed = shop.failed(WarehouseRefusal, select="stg_orders fct_orders")
    assert BUILD_STEP not in shop.step_names(failed)
    assert getattr(shop.error, "code", None) == "partial_build_mart_unserved"
    assert getattr(shop.error, "value", None) == ["dim_customers"]
    run(shop, select="stg_orders fct_orders dim_customers")


@pytest.mark.parametrize("arguments", [{}, {"full_refresh": True}])
def test_a_lost_volume_is_named_before_a_mart_that_is_left_out(
    shop: Shop, tmp_path: Path, arguments: dict[str, object]
) -> None:
    """Its rows may be in the dataset of the last run alone."""
    run(shop)
    lose_the_volumes(tmp_path)
    failed = shop.failed(WarehouseRefusal, select="dim_customers", **arguments)
    assert BUILD_STEP not in shop.step_names(failed)
    assert getattr(shop.error, "code", None) == "build.served_mart_missing"
    assert "fct_orders" in str(getattr(shop.error, "value", None))


def test_many_views_of_marts_are_named_by_a_selector(shop: Shop) -> None:
    for number in range(NAMED_VIEWS + 1):
        shop.add(
            f"intermediate/int_{number}",
            "view",
            "select * from {{ ref('fct_orders') }}",
        )
    run(shop)
    refusal = refused(shop, select="dim_customers")
    assert refusal.suggestion.endswith("add to select: config.materialized:view.")
    run(shop, select="dim_customers config.materialized:view")


def test_no_selector_is_named_for_many_tables_that_are_still_views() -> None:
    left = [f"model.shop.int_{number}" for number in range(NAMED_VIEWS + 1)]
    refusal = view_left_out(left, {"select": "dim_customers"}, "")
    assert refusal.suggestion == "Run without select and exclude."


def test_a_view_of_a_mart_is_built_in_every_run(shop: Shop) -> None:
    """It names the dataset of the run that made it, so it would answer from there."""
    shop.add(
        "intermediate/int_cte", "ephemeral", "select * from {{ ref('fct_orders') }}"
    )
    shop.add("intermediate/int_orders", "view", "select * from {{ ref('int_cte') }}")
    shop.add(
        "marts/fct_totals", "table", "select count(*) as n from {{ ref('int_orders') }}"
    )
    shop.add("staging/stg_other", "view", "select * from {{ ref('stg_orders') }}")
    run(shop)
    shop.cloud.source([(2, "bo")])
    refusal = refused(shop, select="stg_orders fct_orders fct_totals")
    assert refusal.code == "partial_build_view_skipped"
    assert refusal.value == "model.shop.int_orders"
    assert refusal.suggestion.endswith("add to select: int_orders.")
    refusal = refused(shop, exclude="int_orders")
    assert refusal.suggestion.endswith("leave them out of exclude.")
    refusal = refused(shop, select="state:modified+")
    assert refusal.value == "model.shop.int_orders"
    # stg_other reads no mart, so it may stay as it is.
    run(shop, select="stg_orders fct_orders fct_totals int_orders")
    assert shop.served_marts()["fct_totals"] == [(2,)]


def test_no_run_builds_a_materialized_view_of_a_mart(shop: Shop) -> None:
    """dbt refreshes the one that is there, whose SQL names an older run's dataset."""
    run(shop)
    shop.add(
        "staging/stg_kept", "materialized_view", "select * from {{ ref('stg_orders') }}"
    )
    run(shop)
    shop.add(
        "staging/stg_kept", "materialized_view", "select * from {{ ref('fct_orders') }}"
    )
    for arguments in ({}, {"select": "stg_kept"}, {"select": "dim_customers"}):
        refusal = refused(shop, **arguments)
        assert refusal.code == "project.unusable"
        assert refusal.suggestion.endswith("a view or a table: stg_kept.")


@pytest.mark.parametrize("now", ["table", "materialized_view"])
def test_a_view_that_the_project_now_makes_as_something_else_is_still_a_view(
    shop: Shop, monkeypatch: pytest.MonkeyPatch, now: str
) -> None:
    """BigQuery says so, also where no earlier build is known to compare with."""
    shop.add("intermediate/int_orders", "view", "select * from {{ ref('fct_orders') }}")
    shop.add(
        "marts/fct_totals", "table", "select count(*) as n from {{ ref('int_orders') }}"
    )
    run(shop)
    shop.edit("intermediate/int_orders.sql", "'view'", f"'{now}'")
    # No materialized view may read a mart.
    shop.edit("intermediate/int_orders.sql", "fct_orders", "stg_orders")
    shop.cloud.source([(2, "bo"), (3, "cy")])
    monkeypatch.setattr(transform, "find_baseline", lambda context, chosen: None)
    refusal = refused(shop, select="stg_orders fct_orders fct_totals")
    assert refusal.code == "partial_build_view_skipped"
    assert refusal.value == "model.shop.int_orders"
    run(shop, select="stg_orders fct_orders int_orders fct_totals")
    assert shop.served_marts()["fct_totals"] == [(2,)]
    # It was built as what it is now, so it may be left out.
    run(shop, select="dim_customers")


def test_a_view_whose_sql_changed_is_still_refused(shop: Shop) -> None:
    shop.add("staging/stg_other", "view", "select * from {{ ref('stg_orders') }}")
    run(shop)
    shop.edit("staging/stg_other.sql", "select *", "select order_id")
    refusal = refused(shop, RefusalError, select="fct_orders")
    assert refusal.code == "partial_build_view_skipped"
    assert refusal.value == "model.shop.stg_other"


@pytest.mark.parametrize(
    ("kind", "materialized", "left"),
    [
        ("model", "view", True),
        ("model", "materialized_view", True),
        ("model", "a_materialization_of_the_project", True),
        ("function", "function", True),
        ("model", "table", False),
        ("model", "incremental", False),
        ("model", "ephemeral", False),
        ("snapshot", "snapshot", False),
        ("test", "test", False),
    ],
)
def test_what_keeps_the_name_of_a_mart(
    kind: str, materialized: str, left: bool
) -> None:
    def node(kind: str, layer: str, materialized: str, *reads: str) -> dict[str, Any]:
        return {
            "resource_type": kind,
            "package_name": "shop",
            "fqn": ["shop", layer, "x"],
            "alias": "x",
            "config": {"materialized": materialized},
            "depends_on": {"nodes": list(reads)},
        }

    mart = "model.shop.fct"
    reader = {f"{kind}.shop.reader": node(kind, "staging", materialized, mart)}
    of_functions = kind == "function"
    manifest = {
        "metadata": {"project_name": "shop"},
        "nodes": {
            mart: node("model", "marts", "table"),
            "model.shop.apart": node("model", "staging", "view"),
            **({} if of_functions else reader),
        },
        "functions": reader if of_functions else {},
    }
    assert names_marts(manifest) == (
        dict.fromkeys(reader, materialized) if left else {}
    )
    assert with_upstream(manifest, reader) == {mart, *reader}


def test_a_materialized_view_counts_through_a_view() -> None:
    def node(layer: str, materialized: str, *reads: str) -> dict[str, Any]:
        return {
            "resource_type": "model",
            "package_name": "shop",
            "fqn": ["shop", layer, "x"],
            "alias": layer,
            "config": {"materialized": materialized},
            "depends_on": {"nodes": [f"model.shop.{each}" for each in reads]},
        }

    manifest = {
        "metadata": {"project_name": "shop"},
        "nodes": {
            "model.shop.fct": node("marts", "table"),
            "model.shop.plain": node("staging", "view", "fct"),
            "model.shop.kept": node("staging", "materialized_view", "plain"),
            "model.shop.over": node("staging", "view", "plain"),
        },
    }
    assert names_marts(manifest) == {
        "model.shop.plain": "view",
        "model.shop.kept": "materialized_view",
    }


def test_the_lineage_of_a_mart_left_out_is_read_in_this_runs_dataset(
    shop: Shop, tmp_path: Path
) -> None:
    """What says which policy tags its columns hold: its SQL as dbt compiles it now,
    and that its table is there."""
    shop.add("marts/fct_names", "table", "select customer from {{ ref('fct_orders') }}")
    run(shop)
    context = run(shop, select="stg_orders")
    generate_artifacts(context, tmp_path / "docs", run_id=context.run_id)
    manifest, catalog = read_artifacts(tmp_path / "docs")
    names = manifest["nodes"]["model.shop.fct_names"]
    assert run_schema(context.run_id) in names["compiled_code"]
    graph = read_dbt(manifest, catalog, Graph(), "bigquery").graph
    assert {
        ("dbt_column:fct_names.customer", "dbt_column:fct_orders.customer"),
        ("dbt_column:fct_orders.customer", "dbt_column:stg_orders.customer"),
    } <= {(edge.child_id, edge.parent_id) for edge in graph.edges}
    assert relation_types(catalog)["model.shop.fct_names"] == "table"


def test_what_a_mart_left_out_last_built_is_carried(shop: Shop) -> None:
    """The quality score reads it, and the next state: selector."""
    first = run(shop)
    second = run(shop, select="dim_customers")
    third = run(shop, select="dim_customers")
    for context in (second, third):
        ran = {
            each["unique_id"]: each["run_id"]
            for each in carried_results(context, context.run_id)
        }
        assert ran["model.shop.fct_orders"] == first.run_id
        assert ran["model.shop.dim_customers"] == context.run_id


def test_a_mart_a_sync_sends_is_built_too(shop: Shop) -> None:
    sync = SimpleNamespace(
        model="model.shop.fct_orders", destination=SimpleNamespace(secret_names=())
    )
    run(shop)
    shop.project = replace(shop.project, syncs=(cast(SyncDefinition, sync),))
    context = shop.build(select="stg_orders")
    assert shop.copied_marts(context) == {"fct_orders"}
    refusal = refused(shop, RefusalError, exclude="fct_orders")
    assert refusal.code == "partial_build_synced_mart_skipped"


def test_a_dataset_somebody_else_can_write_is_not_read_either(shop: Shop) -> None:
    run(shop)
    meta = shop.cloud.folder / "staging/dataset.json"
    meta.write_text(meta.read_text().replace("true", "false"))
    assert refused(shop, select="dim_customers").code == "publish_foreign_marts"
