"""Runs of a project that builds in BigQuery and is served by DuckDB, with a real
DuckLake, dbt's own parse and a folder for BigQuery (cloud_build_support)."""

import inspect
import shutil
from pathlib import Path

import duckdb
import pytest
from bigquery_support import CONFIG
from cloud_build_support import Shop, run_schema
from warehouses_support import mart_node, served_path, write_manifest

from metrics_book.output.codes import PARTIAL_BUILD_UNSUPPORTED
from metrics_book_runner.artifacts import ArtifactError
from metrics_book_runner.context import StepFailed
from metrics_book_runner.jobs.serving_tables import ServesTables
from metrics_book_runner.jobs.transform import BUILD_STEP, LAKE_FAILED
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    Warehouse,
    WarehouseError,
    WarehouseRefusal,
)
from metrics_book_runner.warehouses.cloud_build import (
    PREPARE_STEP,
    CloudBuildWarehouse,
    dbt_datasets,
    keeps_rows,
    serve_half,
    sort_keys,
)

TABLE = "materialized='table'"
# Which half answers each method (D2 of the spec), or that both take part.
HALVES = {
    "build": """sql_dialect dlt_loader_file_format prepare_load monitor_child
        dlt_destination dlt_read_destination source_tables dbt_target
        dbt_catalog_target dbt_environment explain_model orphaned_keys plan_prune
        apply_prune dlt_lake_destination refuse_unsafe_raw_lake refuse_moved_raw
        refuse_unsafe_build_file refuse_build_per_save read_model_previews
        defined_functions profile_model benchmark_environment benchmark_size_bytes""",
    "serve": """publish rollback rollback_target current_run prepare_serving
        create_unpublished_views serving_catalog_missing read_published explain
        build_disks clear_stale_build remove_stale_staging engine_limit_mib
        refuse_unbuilt_marts tables_wanted write_tables""",
    "both": """bind_run prepare_lake fill_lake refuse_unreadable_served_generation
        prune_published storage dbt_catalog_environment""",
}


@pytest.fixture
def shop(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Shop:
    return Shop(tmp_path, monkeypatch)


def members(kind: type) -> set[str]:
    return {name for name in vars(kind) if not name.startswith("_")}


def test_every_method_of_the_protocol_is_given_to_a_half_on_purpose() -> None:
    """A method the protocol gains has to be placed here and in cloud_build."""
    wanted = members(Warehouse) | members(ServesTables)
    placed = [name for names in HALVES.values() for name in names.split()]
    assert sorted(placed) == sorted(wanted)
    # On the class itself, so none is inherited or falls through to a half.
    assert wanted <= members(CloudBuildWarehouse)
    for half, names in HALVES.items():
        for name in names.split():
            member = inspect.getattr_static(CloudBuildWarehouse, name)
            source = inspect.getsource(getattr(member, "fget", None) or member)
            asked = {each for each in ("build", "serve") if f"self.{each}." in source}
            if half != "both":
                assert asked == {half}, name


def test_the_next_run_adds_to_the_marts_that_are_served(shop: Shop) -> None:
    shop.cloud.source([(1, "ann"), (2, "bo")])
    first = shop.run()
    assert shop.served() == [1, 2]
    # The source no longer has order 1: only the served mart does.
    shop.cloud.source([(2, "bo"), (3, "cy")])
    context = shop.build()
    second = context.run_id
    assert shop.cloud.copied == [(run_schema(first), "fct_orders")]
    assert shop.step(context, PREPARE_STEP)["detail"] == {
        "dropped_runs": [],
        "served_run": first,
        "marts": ["fct_orders"],
    }
    assert shop.step_names(context)[:6] == [
        "dbt select",
        PREPARE_STEP,
        BUILD_STEP,
        "lake_restore",
        "marts_copy",
        "lake_maintain",
    ]
    # Nothing is served before publish.
    assert shop.served() == [1, 2]
    shop.publish(context)
    assert shop.served() == [1, 2, 3]
    assert shop.served("dim_customers") == ["bo", "cy"]
    assert shop.warehouse.current_run() == second


def test_full_refresh_builds_from_nothing(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    shop.run()
    shop.cloud.source([(2, "bo")])
    context = shop.build(full_refresh=True)
    assert shop.step(context, PREPARE_STEP)["detail"]["marts"] == []
    shop.publish(context)
    assert shop.served() == [2]
    assert shop.cloud.copied == []


def test_full_refresh_keeps_a_mart_that_says_not_to(shop: Shop) -> None:
    shop.edit("marts/fct_orders.sql", "sorted_by=", "full_refresh=false, sorted_by=")
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    shop.cloud.source([(2, "bo")])
    context = shop.build(full_refresh=True)
    assert shop.step(context, PREPARE_STEP)["detail"]["marts"] == ["fct_orders"]
    shop.publish(context)
    assert shop.served() == [1, 2]
    # Without its table, full_refresh alone is no way on, and the refusal says so.
    second = context.run_id
    assert second != first
    (shop.cloud.folder / run_schema(second) / "fct_orders.arrow").unlink()
    shop.failed(WarehouseRefusal, full_refresh=True)
    assert "needs that setting taken out" in str(shop.error)


def test_a_mart_the_served_generation_does_not_hold_is_not_copied(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    context = shop.context()
    manifest = {
        "metadata": {"project_name": "shop"},
        "nodes": {
            f"model.shop.{name}": mart_node(
                name, [], package="shop", materialized="incremental"
            )
            for name in ("fct_orders", "dim_people")
        },
    }
    assert shop.warehouse._to_copy(context, first, manifest) == ["fct_orders"]


@pytest.mark.parametrize("run", [False, True])
@pytest.mark.parametrize(("own", "kept"), [(None, None), (True, False), (False, True)])
def test_a_marts_own_full_refresh_decides_before_the_runs(
    own: bool | None, run: bool, kept: bool | None
) -> None:
    node = mart_node("fct_orders", [], package="shop", materialized="incremental")
    node["config"]["full_refresh"] = own
    manifest = {
        "metadata": {"project_name": "shop"},
        "nodes": {"model.shop.fct_orders": node},
    }
    expected = not run if kept is None else kept
    assert bool(keeps_rows(manifest, full_refresh=run)) is expected


def test_a_failed_test_leaves_what_is_served_and_is_no_start(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    shop.cloud.source([(9, "wrong")])
    shop.cloud.script(fail_test=True)
    failed = shop.failed(StepFailed)
    # Its rows are in BigQuery alone: nothing was copied to the server.
    assert shop.cloud.rows(run_schema(failed.run_id), "fct_orders") == [1, 9]
    assert "marts_copy" not in shop.step_names(failed)
    assert LAKE_FAILED not in shop.step(failed, BUILD_STEP)["detail"]
    assert (shop.warehouse.current_run(), shop.served()) == (first, [1])

    shop.cloud.script()
    shop.cloud.source([(2, "bo")])
    after = shop.build()
    assert shop.step(after, PREPARE_STEP)["detail"] == {
        "dropped_runs": [failed.run_id],
        "served_run": first,
        "marts": ["fct_orders"],
    }
    shop.publish(after)
    assert shop.served() == [1, 2]


def test_a_failed_copy_keeps_the_evidence_and_is_no_start(
    shop: Shop, monkeypatch: pytest.MonkeyPatch
) -> None:
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    shop.cloud.source([(9, "wrong")])
    kept: list[str] = []
    for name in ("record_models", "record_tests"):
        monkeypatch.setattr(
            f"metrics_book_runner.jobs.transform.{name}",
            lambda *_, name=name: kept.append(name),
        )
    # BigQuery answers with other rows than it said the table holds.
    shop.cloud.miscount = 1
    failed = shop.failed(StepRefusal)
    assert isinstance(shop.error, StepRefusal)
    assert shop.error.code == "copy.rows_differ"
    build = shop.step(failed, BUILD_STEP)
    assert (build["status"], build["detail"][LAKE_FAILED]) == ("passed", True)
    assert build["detail"]["artifact_sha256"]
    assert kept == ["record_models", "record_tests"]
    assert shop.step(failed, "marts_copy")["status"] == "failed"
    assert (shop.warehouse.current_run(), shop.served()) == (first, [1])

    shop.cloud.miscount = 0
    shop.cloud.source([(2, "bo")])
    after = shop.build()
    detail = shop.step(after, PREPARE_STEP)["detail"]
    assert (detail["dropped_runs"], detail["served_run"]) == ([failed.run_id], first)
    shop.publish(after)
    assert shop.served() == [1, 2]


def test_after_a_rollback_the_next_run_starts_from_what_is_served(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    shop.cloud.source([(2, "bo")])
    second = shop.run()
    held = shop.cloud.runs()
    assert shop.roll_back() == first
    # DuckDB alone moved: the cloud has no part in a rollback.
    assert (shop.cloud.runs(), shop.served()) == (held, [1])
    shop.cloud.source([(3, "cy")])
    context = shop.build()
    assert shop.step(context, PREPARE_STEP)["detail"]["served_run"] == first
    assert shop.cloud.copied[-1] == (run_schema(first), "fct_orders")
    shop.publish(context)
    assert shop.served() == [1, 3]
    assert shop.warehouse.current_run() not in (first, second)


def test_a_missing_served_table_refuses_before_a_load(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    (shop.cloud.folder / run_schema(first) / "fct_orders.arrow").unlink()
    context = shop.context()
    with pytest.raises(WarehouseRefusal) as refused:
        context.warehouse.refuse_unreadable_served_generation(context)
    assert refused.value.code == "build.served_mart_missing"
    assert "fct_orders" in str(refused.value)
    # The build itself asks too, and says so in a step that failed.
    failed = shop.failed(WarehouseRefusal)
    step = shop.step(failed, PREPARE_STEP)
    assert (step["status"], step["detail"]["error"]) == (
        "failed",
        "build.served_mart_missing",
    )
    assert BUILD_STEP not in shop.step_names(failed)

    whole = shop.context(full_refresh=True)
    whole.warehouse.refuse_unreadable_served_generation(whole)
    shop.cloud.source([(2, "bo")])
    context = shop.build(full_refresh=True)
    shop.publish(context)
    assert shop.served() == [2]


def test_a_commit_that_no_longer_needs_the_missing_table_is_not_stopped(
    shop: Shop,
) -> None:
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    (shop.cloud.folder / run_schema(first) / "fct_orders.arrow").unlink()
    shop.edit("marts/fct_orders.sql", "materialized='incremental'", TABLE)
    shop.git_sha = "f" * 40
    context = shop.context()
    context.warehouse.refuse_unreadable_served_generation(context)
    shop.cloud.source([(2, "bo")])
    shop.run()
    assert shop.served() == [2]


@pytest.mark.parametrize("error", [TimeoutError("step_timeout"), ArtifactError("x")])
def test_a_copy_that_runs_out_of_time_is_marked_as_a_failed_copy(
    shop: Shop, monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    def stop(*_: object, **__: object) -> None:
        raise error

    monkeypatch.setattr("metrics_book_runner.warehouses.marts_copy.copy_marts", stop)
    shop.cloud.source([(1, "ann")])
    build = shop.step(shop.failed(type(error)), BUILD_STEP)
    assert build["detail"][LAKE_FAILED] is True
    assert build["detail"]["artifact_sha256"]


def test_the_served_dataset_stays_while_chains_keep_failing(shop: Shop) -> None:
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    shop.cloud.script(fail_test=True)
    failed = [shop.failed(StepFailed).run_id for _ in range(4)]
    # Each start drops the failed one before it, so one is left beside the served.
    assert shop.cloud.runs() == {run_schema(first), run_schema(failed[-1])}
    shop.cloud.script()
    shop.run()
    assert shop.served() == [1]


def test_retention_drops_a_dataset_with_its_generation(shop: Shop) -> None:
    runs = []
    for number in range(4):
        shop.cloud.source([(number, "ann")])
        runs.append(shop.run())
    warehouse = shop.context().warehouse
    before = shop.cloud.runs()
    current, kept = shop.warehouse.serve.served_generations()
    assert current == runs[-1]
    planned = warehouse.prune_published(dry_run=True)
    assert shop.cloud.runs() == before
    pruned = warehouse.prune_published()
    assert pruned.removed == planned.removed
    assert set(pruned.orphans) >= before - shop.cloud.runs()
    current, kept = shop.warehouse.serve.served_generations()
    assert shop.cloud.runs() == {run_schema(run) for run in {runs[-1], *kept}}


def lose_the_volumes(folder: Path) -> None:
    for name, mode in (("marts", 0o755), ("anfra_config", 0o750)):
        shutil.rmtree(folder / name)
        (folder / name).mkdir(mode=mode)


def test_a_lost_serving_volume_never_costs_the_old_rows(
    shop: Shop, tmp_path: Path
) -> None:
    shop.cloud.source([(1, "ann")])
    shop.run()
    shop.cloud.source([(2, "bo")])
    second = shop.run()
    kept = shop.cloud.runs()
    lose_the_volumes(tmp_path)
    shop.cloud.source([(3, "cy")])
    # Before a load, since a run built this commit, and in the build itself.
    context = shop.context()
    with pytest.raises(WarehouseRefusal, match="not mounted") as refused:
        context.warehouse.refuse_unreadable_served_generation(context)
    assert refused.value.code == "build.served_mart_missing"
    assert second in str(refused.value)
    # What a person can save before the last way on.
    assert f"copy fct_orders from {run_schema(second)}" in str(refused.value)
    failed = shop.failed(WarehouseRefusal)
    assert BUILD_STEP not in shop.step_names(failed)
    assert kept <= shop.cloud.runs()
    # A person says the rows may go. The old datasets stay until that is published.
    shop.publish(shop.build(full_refresh=True))
    assert shop.served() == [3]
    shop.context().warehouse.prune_published()
    assert not kept & shop.cloud.runs()


def test_a_run_that_is_refused_drops_nothing(shop: Shop, tmp_path: Path) -> None:
    shop.cloud.source([(1, "ann")])
    shop.run()
    failed = shop.build()
    lose_the_volumes(tmp_path)
    shop.failed(WarehouseRefusal)
    assert run_schema(failed.run_id) in shop.cloud.runs()


def test_a_server_from_an_older_backup_drops_no_newer_run(
    shop: Shop, tmp_path: Path
) -> None:
    shop.cloud.source([(1, "ann")])
    first = shop.run()
    for name in ("marts", "anfra_config"):
        shutil.copytree(tmp_path / name, tmp_path / "backup" / name)
    shop.cloud.source([(2, "bo")])
    newest = shop.run()
    for name in ("marts", "anfra_config"):
        shutil.rmtree(tmp_path / name)
        shutil.copytree(tmp_path / "backup" / name, tmp_path / name)
    assert shop.context().warehouse.current_run() == first
    shutil.rmtree(shop.cloud.folder / run_schema(first))
    # Only the newest run's dataset still has order 1 and order 2.
    shop.failed(WarehouseRefusal)
    shop.context().warehouse.prune_published()
    assert run_schema(newest) in shop.cloud.runs()
    # What a person decides then is published, and clears the rest away.
    shop.publish(shop.build(full_refresh=True))
    shop.context().warehouse.prune_published()
    assert run_schema(newest) not in shop.cloud.runs()


def test_an_app_database_from_an_older_backup_drops_no_newer_run(
    shop: Shop, tmp_path: Path
) -> None:
    shop.cloud.source([(1, "ann")])
    shop.run()
    steps, shas = len(shop.ledger.steps), dict(shop.ledger.shas)
    shop.cloud.source([(2, "bo")])
    newest = shop.run()
    del shop.ledger.steps[steps:]
    shop.ledger.shas = shas
    lose_the_volumes(tmp_path)
    kept = shop.cloud.runs()
    shop.failed(WarehouseRefusal)
    shop.context().warehouse.prune_published()
    assert run_schema(newest) in kept <= shop.cloud.runs()
    # Nor is it dropped later: only a person knows what is in it.
    shop.publish(shop.build(full_refresh=True))
    shop.context().warehouse.prune_published()
    assert run_schema(newest) in shop.cloud.runs()


def test_a_project_without_incremental_marts_starts_over_on_a_new_volume(
    shop: Shop, tmp_path: Path
) -> None:
    shop.cloud.source([(1, "ann")])
    shop.edit("marts/fct_orders.sql", "materialized='incremental'", TABLE)
    shop.run()
    lose_the_volumes(tmp_path)
    shop.cloud.source([(2, "bo")])
    shop.run()
    assert shop.served() == [2]


def test_a_copy_over_the_run_or_the_day_is_refused_before_it_is_made(
    shop: Shop,
) -> None:
    shop.cloud.source([(1, "ann")])
    shop.ledger.daily_limit = 0
    failed = shop.failed(WarehouseError)
    assert "marts_copy" not in shop.step_names(failed)
    assert shop.ledger.reserved[-1] > 0
    # Two marts and no staging, each for the least that BigQuery bills a query.
    assert shop.ledger.reserved[-1] == 2 * 10 * 1024**2


def test_the_lake_is_never_filled_from_another_start(shop: Shop) -> None:
    context = shop.context()
    with pytest.raises(WarehouseError, match="fill_lake_unprepared"):
        shop.warehouse.fill_lake(context, Path("manifest.json"))


def test_empty_views_have_the_types_of_the_copied_marts(
    shop: Shop, tmp_path: Path
) -> None:
    columns = [
        ("id", "int64"),
        ("flag", "bool"),
        ("day", "date"),
        ("amount", "numeric(18, 4)"),
        ("ratio", "float64"),
        ("moment", "timestamp"),
        ("wall_clock", "datetime"),
        ("name", "string"),
    ]
    manifest = write_manifest(
        tmp_path / "manifest.json",
        {"model.acme.typed": {**mart_node("typed", columns), "database": "test"}},
    )
    shop.warehouse.prepare_serving(manifest, tmp_path / "anfra_config")
    with duckdb.connect(
        str(served_path(shop.warehouse.serve)), read_only=True
    ) as connection:
        assert connection.sql(
            "select column_name, data_type from duckdb_columns() "
            "where table_name = 'typed' order by column_index"
        ).fetchall() == [
            ("id", "BIGINT"),
            ("flag", "BOOLEAN"),
            ("day", "DATE"),
            ("amount", "DECIMAL(18,4)"),
            ("ratio", "DOUBLE"),
            ("moment", "TIMESTAMP WITH TIME ZONE"),
            ("wall_clock", "TIMESTAMP"),
            ("name", "VARCHAR"),
        ]


def test_a_contract_type_the_lake_cannot_hold_is_refused(
    shop: Shop, tmp_path: Path
) -> None:
    manifest = write_manifest(
        tmp_path / "manifest.json",
        {"model.acme.typed": mart_node("typed", [("place", "geography")])},
    )
    with pytest.raises(WarehouseRefusal, match=r"^copy\.type_refused"):
        shop.warehouse.prepare_serving(manifest, tmp_path / "anfra_config")


def test_what_a_cloud_build_cannot_do_yet(shop: Shop) -> None:
    warehouse = shop.warehouse
    with pytest.raises(WarehouseRefusal) as per_save:
        warehouse.refuse_build_per_save()
    assert per_save.value.code == PARTIAL_BUILD_UNSUPPORTED
    assert "billed" in str(per_save.value)
    with pytest.raises(WarehouseRefusal):
        warehouse.refuse_unsafe_raw_lake()
    assert warehouse.read_model_previews({}) == {}
    assert warehouse.defined_functions() is None
    with pytest.raises(WarehouseError):
        warehouse.benchmark_environment("run")


def test_dbts_datasets_are_those_of_every_relation_it_makes() -> None:
    def node(kind: str, schema: str, **config: object) -> dict[str, object]:
        return {
            "resource_type": kind,
            "database": "test",
            "schema": schema,
            "config": config,
        }

    nodes = {
        "model.a.stg": node("model", "staging", materialized="view"),
        "model.a.cte": node("model", "nowhere", materialized="ephemeral"),
        "seed.a.rates": node("seed", "seeds", materialized="seed"),
        "snapshot.a.old": node("snapshot", "snapshots", materialized="snapshot"),
        "test.a.kept": node("test", "failures", store_failures=True),
        "test.a.plain": node("test", "dbt_test__audit"),
        "model.a.other": node("model", "not_built", materialized="table"),
    }
    building = [*(name for name in nodes if name != "model.a.other"), "unit_test.a.u"]
    manifest = {"nodes": nodes, "functions": {}}
    kept = {"staging", "seeds", "snapshots", "failures"}
    assert dbt_datasets(manifest, building, "test", store_failures=False) == kept
    assert dbt_datasets(manifest, building, "test", store_failures=True) == {
        *kept,
        "dbt_test__audit",
    }
    with pytest.raises(WarehouseRefusal) as refused:
        dbt_datasets(manifest, building, "another", store_failures=False)
    assert refused.value.value == "test"


def test_a_marts_sort_keys_come_from_its_config() -> None:
    values: dict[str, object] = {
        "one": "day",
        "two": "day, shop_id",
        "listed": ["day", "shop_id"],
        "none": None,
    }
    nodes = {
        f"model.acme.{name}": {
            **mart_node(name, []),
            "config": {"materialized": "table", "sorted_by": value},
        }
        for name, value in values.items()
    }
    manifest = {"metadata": {"project_name": "acme"}, "nodes": nodes}
    assert sort_keys(manifest) == {
        "one": ("day",),
        "two": ("day", "shop_id"),
        "listed": ("day", "shop_id"),
        "none": (),
    }


def test_the_serve_half_takes_no_setting_of_the_cloud(shop: Shop) -> None:
    half = serve_half(CONFIG)
    assert half.type == "duckdb"
    assert half.marts == shop.warehouse.serve.marts
