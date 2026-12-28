import errno
import json
import os
import shutil
import uuid
from collections.abc import Callable
from decimal import Decimal
from pathlib import Path

import dlt
import duckdb
import pytest
import yaml
from lake_support import prepare
from runner_support import REPOSITORY
from testkit.compose_memory import memory_mib
from testkit.postgres import container_name
from warehouses_support import (
    ORDER_COLUMNS,
    PUBLISH_MANIFEST,
    Reader,
    dbt_debug,
    forget_tables,
    mart_node,
    orders_manifest,
    planning_query,
    served_path,
    write_duckdb_run,
    write_manifest,
)

from metrics_book import dbt_profile
from metrics_book.project import WarehouseConfig
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import (
    SwitchOutcomeUnknownError,
    WarehouseError,
    ddl,
    load_warehouse,
)
from metrics_book_runner.warehouses import duckdb as duckdb_module
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

# Run ids are the run table's uuids; each name here says which run is which.
A, B, C, D, E, FAILED = (str(uuid.uuid4()) for _ in range(6))


@pytest.mark.parametrize(
    "folders,layer",
    [
        (["staging", "marts"], "staging"),
        (["intermediate", "marts"], "intermediate"),
        (["orders_base", "marts"], "mart"),
        (["templates", "ecommerce", "orders_base", "marts"], "mart"),
        (["other"], "intermediate"),
    ],
)
def test_first_layer(tmp_path: Path, folders: list[str], layer: str) -> None:
    node = mart_node("fct_orders", ORDER_COLUMNS)
    node["fqn"] = ["acme", *folders, "fct_orders"]
    path = write_manifest(tmp_path / "manifest.json", {"model.acme.fct_orders": node})
    assert bool(duckdb_module.read_marts(path)) == (layer == "mart")


def served_net_sales(serve: Path) -> list[Decimal]:
    with duckdb.connect(str(serve), read_only=True) as connection:
        rows = connection.execute("select net_sales from marts.fct_orders").fetchall()
    return [row[0] for row in rows]


@pytest.mark.parametrize("prepared", [False, True])
def test_publish_recovers_an_interrupted_first_switch(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    prepared: bool,
) -> None:
    warehouse = duckdb_warehouse
    if prepared:
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "manifest.json"), tmp_path / "anfra"
        )
    write_duckdb_run(warehouse, A, net_sales=1)

    from metrics_book_runner.warehouses import duckdb as module

    def interrupted(out_dir: Path, source: dict[str, object]) -> None:
        raise OSError("test switch interrupted")

    with monkeypatch.context() as fault:
        fault.setattr(module, "write_data_sources", interrupted)
        with pytest.raises(OSError, match="test switch interrupted"):
            warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == A
    assert warehouse._served() == [A]


def test_rollback_serves_the_run_published_before(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    write_duckdb_run(duckdb_warehouse, A, net_sales=1)
    duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    write_duckdb_run(duckdb_warehouse, B, net_sales=2)
    duckdb_warehouse.publish(B, export_models=(), manifest=PUBLISH_MANIFEST)
    assert duckdb_warehouse.current_run() == B

    assert duckdb_warehouse.rollback() == A
    assert duckdb_warehouse.current_run() == A


def failed_publish(
    warehouse: DuckdbWarehouse, run: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A publish that installs its generation and stops before the switch: the
    folder a later prune has to retire."""

    def interrupted(out_dir: Path, source: dict[str, object]) -> None:
        raise OSError("test switch interrupted")

    with monkeypatch.context() as fault:
        fault.setattr(duckdb_module, "write_data_sources", interrupted)
        with pytest.raises(OSError, match="test switch interrupted"):
            warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert (warehouse.marts / run / ".publication.json").is_file()


def test_publish_keeps_the_three_newest_runs(
    duckdb_warehouse: DuckdbWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(duckdb_module, "READER_GRACE_SECONDS", 0)
    marts = duckdb_warehouse.marts
    for net_sales, run_id in enumerate((A, B, C, D), start=1):
        write_duckdb_run(duckdb_warehouse, run_id, net_sales)
        duckdb_warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    # A generation that was installed but never served is retired by prune after
    # a later successful publish. A failed build leaves no folder at all.
    write_duckdb_run(duckdb_warehouse, FAILED, net_sales=0)
    failed_publish(duckdb_warehouse, FAILED, monkeypatch)
    write_duckdb_run(duckdb_warehouse, E, net_sales=5)
    duckdb_warehouse.publish(E, export_models=(), manifest=PUBLISH_MANIFEST)

    assert (marts / A).is_dir()
    duckdb_warehouse.bind_run(context.connection, context.run_id)
    assert set(duckdb_warehouse.prune_published().removed) == {A, B, FAILED}

    runs = sorted(
        path.name for path in marts.iterdir() if path.is_dir() and not path.is_symlink()
    )
    assert runs == sorted([C, D, E])
    assert duckdb_warehouse.rollback() == D
    assert duckdb_warehouse.rollback() == C
    with pytest.raises(
        WarehouseError, match=r"rollback_no_nonempty_run.*build and publish"
    ):
        duckdb_warehouse.rollback()
    assert duckdb_warehouse.current_run() == C


def test_prune_keeps_runs_inside_the_reader_grace(
    duckdb_warehouse: DuckdbWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    marts = duckdb_warehouse.marts
    for net_sales, run_id in enumerate((A, B, C, D), start=1):
        write_duckdb_run(duckdb_warehouse, run_id, net_sales)
        duckdb_warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    write_duckdb_run(duckdb_warehouse, FAILED, net_sales=0)
    failed_publish(duckdb_warehouse, FAILED, monkeypatch)
    duckdb_warehouse.bind_run(context.connection, context.run_id)
    catalog = duckdb_warehouse.anfra_config / f"serve-{A}.duckdb"

    # A stopped being served at B's publish and FAILED was never served: both
    # are inside the grace an anfra reader still holding them gets.
    for dry_run in (True, False):
        pruned = duckdb_warehouse.prune_published(dry_run=dry_run)
        assert pruned.removed == ()
        assert set(pruned.waiting) == {A, FAILED}
    assert (marts / A).is_dir()
    assert (marts / FAILED).is_dir()
    assert catalog.is_file()

    monkeypatch.setattr(duckdb_module, "READER_GRACE_SECONDS", 0)
    pruned = duckdb_warehouse.prune_published()
    assert set(pruned.removed) == {A, FAILED}
    assert pruned.waiting == ()
    assert not (marts / A).exists()
    assert not catalog.exists()


def test_rollback_fails_before_any_publish(duckdb_warehouse: DuckdbWarehouse) -> None:
    duckdb_warehouse.prepare_serving(
        orders_manifest(duckdb_warehouse.marts.parent / "manifest.json"),
        duckdb_warehouse.marts.parent / "anfra",
    )
    with pytest.raises(
        WarehouseError, match=r"rollback_no_nonempty_run.*build and publish"
    ):
        duckdb_warehouse.rollback()


def test_publish_refuses_a_build_that_left_no_lake(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    with pytest.raises(WarehouseError, match=r"publish\.lake_refused"):
        duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    assert not (duckdb_warehouse.marts / A).exists()
    assert duckdb_warehouse.current_run() is None
    with pytest.raises(WarehouseError, match="not a run id"):
        duckdb_warehouse.publish("../a", export_models=(), manifest=PUBLISH_MANIFEST)


def test_publish_reads_its_materialization_requirement(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    requirement = tmp_path / "publish_materialization.json"
    # The shipped requirement is none: any table mart publishes. A requirement the
    # manifest's tables do not meet leaves nothing to publish.
    requirement.write_text(json.dumps({duckdb_warehouse.type: "external"}))
    monkeypatch.setattr(
        "metrics_book_runner.warehouses.__file__", str(tmp_path / "__init__.py")
    )
    write_duckdb_run(duckdb_warehouse, A, net_sales=1)
    with pytest.raises(
        WarehouseError, match="publish_no_marts: manifest names no marts"
    ):
        duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)


def test_serving_views_read_each_published_run(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    write_duckdb_run(duckdb_warehouse, A, net_sales=1)
    duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    duckdb_warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), duckdb_warehouse.anfra_config
    )
    assert served_net_sales(served_path(duckdb_warehouse)) == [Decimal(1)]

    write_duckdb_run(duckdb_warehouse, B, net_sales=2)
    duckdb_warehouse.publish(B, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_net_sales(served_path(duckdb_warehouse)) == [Decimal(2)]

    duckdb_warehouse.rollback()
    assert served_net_sales(served_path(duckdb_warehouse)) == [Decimal(1)]


@pytest.mark.parametrize("alias", ["dependency", "fct_orders"])
def test_serving_writes_a_view_for_each_mart_only(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, alias: str
) -> None:
    path = orders_manifest(tmp_path / "manifest.json")
    manifest = json.loads(path.read_text())
    manifest["nodes"]["model.dependency.shadow"] = mart_node(
        alias, (("private", "varchar"),), package="dependency"
    )
    path.write_text(json.dumps(manifest))
    duckdb_warehouse.prepare_serving(path, tmp_path / "anfra")
    with duckdb.connect(str(served_path(duckdb_warehouse))) as connection:
        views = connection.execute(
            "select schema_name, view_name from duckdb_views() where not internal"
        ).fetchall()
    assert views == [("marts", "fct_orders")]

    assert served_net_sales(served_path(duckdb_warehouse)) == []


def test_a_mart_with_no_files_yet_answers_no_rows(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    manifest = orders_manifest(tmp_path / "manifest.json")
    duckdb_warehouse.prepare_serving(manifest, tmp_path / "anfra")
    assert served_net_sales(served_path(duckdb_warehouse)) == []

    write_duckdb_run(duckdb_warehouse, A, net_sales=1)
    duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    assert served_net_sales(served_path(duckdb_warehouse)) == [Decimal(1)]
    with pytest.raises(
        WarehouseError, match=r"rollback_no_nonempty_run.*build and publish"
    ):
        duckdb_warehouse.rollback()

    # A newer deploy cannot serve a mart absent from the successful run's manifest.
    customers = (("customer_id", "varchar"), ("first_order_date", "date"))
    write_manifest(
        manifest,
        {
            "model.acme.fct_orders": mart_node("fct_orders", ORDER_COLUMNS),
            "model.acme.dim_customers": mart_node("dim_customers", customers),
        },
    )
    duckdb_warehouse.prepare_serving(manifest, tmp_path / "anfra")
    with (
        duckdb.connect(
            str(served_path(duckdb_warehouse)), read_only=True
        ) as connection,
        pytest.raises(duckdb.CatalogException),
    ):
        connection.execute("from marts.dim_customers")
    assert served_net_sales(served_path(duckdb_warehouse)) == [Decimal(1)]


def test_serving_refuses_a_mart_without_column_types(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    untyped = mart_node("fct_orders", (("order_id", ""),))
    manifest = write_manifest(
        tmp_path / "manifest.json", {"model.acme.fct_orders": untyped}
    )
    with pytest.raises(WarehouseError, match="declares no type for order_id"):
        duckdb_warehouse.prepare_serving(manifest, tmp_path / "anfra")


def test_a_reader_sees_the_old_or_the_new_marts_during_a_switch(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    write_duckdb_run(duckdb_warehouse, A, net_sales=1)
    duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    write_duckdb_run(duckdb_warehouse, B, net_sales=2)
    duckdb_warehouse.publish(B, export_models=(), manifest=PUBLISH_MANIFEST)
    duckdb_warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), duckdb_warehouse.anfra_config
    )

    def read() -> object:
        source = yaml.safe_load(
            (duckdb_warehouse.anfra_config / "data_sources.yml").read_text()
        )["data_sources"]["serve"]["connection"]["path"].split("?")[0]
        with duckdb.connect(source, read_only=True) as connection:
            return connection.execute(
                "select net_sales from marts.fct_orders"
            ).fetchall()

    reader = Reader(read)
    reader.start()
    try:
        for _ in range(100):
            duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
            duckdb_warehouse.publish(B, export_models=(), manifest=PUBLISH_MANIFEST)
    finally:
        reader.stop()

    assert reader.errors == []
    assert {str(answer) for answer in reader.answers} == {
        "[(Decimal('1.0000'),)]",
        "[(Decimal('2.0000'),)]",
    }


def test_anfra_reads_serve_duckdb_read_only_from_a_file_with_no_secret(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    duckdb_warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), tmp_path / "anfra"
    )
    written = yaml.safe_load((tmp_path / "anfra" / "data_sources.yml").read_text())
    serve = duckdb_warehouse.anfra_config / "serve-.unpublished.duckdb"
    assert written == {
        "data_sources": {
            "serve": {
                "type": "duckdb",
                "connection": {
                    "path": f"{serve}?access_mode=read_only"
                    "&disabled_optimizers=statistics_propagation"
                },
            }
        }
    }


def test_explain_plans_a_select_over_what_is_served(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    write_duckdb_run(duckdb_warehouse, A, net_sales=1)
    duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    duckdb_warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), duckdb_warehouse.anfra_config
    )
    plan = duckdb_warehouse.explain("select sum(net_sales) from marts.fct_orders")
    assert plan.format == "text"
    assert "SEQ_SCAN" in plan.plan.upper()
    assert "Total Time" not in plan.plan
    forget_tables(duckdb_warehouse)
    plan = duckdb_warehouse.explain("select sum(net_sales) from marts.fct_orders")
    assert "READ_PARQUET" in plan.plan.upper()


def test_explain_runs_nothing_but_a_select_inside_the_marts_store(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    duckdb_warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), tmp_path / "anfra"
    )
    outside = tmp_path / "outside.csv"
    outside.write_text("secret\nvalue\n")
    target = duckdb_warehouse.marts / "written.csv"
    with pytest.raises(WarehouseError, match="exactly one select"):
        duckdb_warehouse.explain(f"copy (select 1) to '{target}'")
    with pytest.raises(WarehouseError, match="exactly one select"):
        duckdb_warehouse.explain("select 1; select 2")
    with pytest.raises(WarehouseError, match=r"^diagnostics_failed$"):
        duckdb_warehouse.explain(f"select * from read_csv('{outside}')")
    assert not target.exists()


def test_query_explain_cancels_expensive_planning(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.warehouses import diagnostics

    duckdb_warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), tmp_path / "anfra"
    )
    monkeypatch.setattr(diagnostics, "TIMEOUT_MS", 1)
    with pytest.raises(WarehouseError, match=r"^diagnostics_timeout$"):
        duckdb_warehouse.explain(planning_query())


def test_storage_sizes_the_build_file_the_lake_each_run_and_serve_duckdb(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    duckdb_warehouse.build_path.parent.mkdir()
    duckdb.connect(str(duckdb_warehouse.build_path)).close()
    write_duckdb_run(duckdb_warehouse, A, net_sales=1)
    duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    duckdb_warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), duckdb_warehouse.anfra_config
    )
    parts = duckdb_warehouse.storage().parts
    assert [(part.kind, Path(part.name).name) for part in parts] == [
        ("build", "build.duckdb"),
        ("lake", "lake"),
        ("run", A),
        ("serve", f"serve-{A}.duckdb"),
    ]
    # The tables count with their generation, whose disk they are on.
    generation = duckdb_warehouse.marts / A
    lake = duckdb_warehouse.lake.folder
    assert parts[1].bytes == sum(
        path.stat().st_size for path in lake.rglob("*") if path.is_file()
    )
    assert parts[2].bytes == sum(
        path.stat().st_size for path in generation.rglob("*") if path.is_file()
    )
    assert (generation / "fct_orders" / "0.parquet").is_file()
    assert (generation / ".lake.ducklake").is_file()
    assert all(part.bytes > 0 for part in parts)


def test_dlt_loads_into_the_build_file(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    duckdb_warehouse.build_path.parent.mkdir()
    pipeline = dlt.pipeline(
        pipeline_name="warehouse_test",
        destination=duckdb_warehouse.dlt_destination(),
        dataset_name="raw_test",
        pipelines_dir=str(tmp_path / "dlt"),
    )
    pipeline.run([{"order_id": "o1"}], table_name="orders")
    with duckdb.connect(str(duckdb_warehouse.build_path), read_only=True) as connection:
        rows = connection.execute("select order_id from raw_test.orders").fetchall()
    assert rows == [("o1",)]


def test_dbt_makes_no_folder_for_a_run_in_the_marts_store(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    marts = duckdb_warehouse.marts
    assert duckdb_warehouse.dbt_environment(A) == {}
    assert sorted(marts.iterdir()) == []
    with pytest.raises(WarehouseError, match="is not a run id"):
        duckdb_warehouse.dbt_environment("current")


def attach_as_dbt_would(target: dict[str, object]) -> None:
    attachments = target["attach"]
    options = target["config_options"]
    assert isinstance(attachments, list) and isinstance(options, dict)
    config = {"extension_directory": options["extension_directory"]}
    with duckdb.connect(config=config) as connection:
        connection.execute("load ducklake")
        for attached in attachments:
            connection.execute(
                f"attach '{attached['path']}' as {attached['alias']} "
                f"(data_path '{attached['options']['data_path']}')"
            )


def test_a_catalog_compile_before_the_first_build_attaches_a_lake_it_can_open(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, ducklake_extension: None
) -> None:
    warehouse = duckdb_warehouse
    scratch = tmp_path / "scratch"
    scratch.mkdir()

    # The build's own target cannot attach yet: no build has made the folder.
    with pytest.raises(duckdb.IOException, match="No such file or directory"):
        attach_as_dbt_would(warehouse.dbt_target())
    attach_as_dbt_would(warehouse.dbt_catalog_target(scratch))

    assert not warehouse.lake.folder.exists()

    write_duckdb_run(warehouse, A, net_sales=1)
    warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    # No package loads into the raw lake here, so a compile gets an empty one.
    served = warehouse.dbt_target()
    assert isinstance(served["attach"], list)
    attached = [*served["attach"], warehouse.raw_lake.attachment(scratch)]
    assert warehouse.dbt_catalog_target(scratch) == {**served, "attach": attached}
    # A served lake that went missing is not read as an empty one.
    shutil.rmtree(warehouse.lake.folder)
    assert warehouse.dbt_catalog_target(scratch) == {**served, "attach": attached}


def test_dbt_catalog_environment_points_at_the_current_marts_and_makes_nothing(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    marts = duckdb_warehouse.marts
    expected = {"MB_RUN_ID": "00000000-0000-0000-0000-000000000000"}

    assert duckdb_warehouse.dbt_catalog_environment() == expected
    assert sorted(marts.iterdir()) == []

    write_duckdb_run(duckdb_warehouse, A, net_sales=1)
    duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    before = sorted(marts.iterdir())
    expected = {"MB_RUN_ID": A}
    assert duckdb_warehouse.dbt_catalog_environment() == expected
    assert sorted(marts.iterdir()) == before
    assert not duckdb_warehouse.build_path.exists()


def test_the_dbt_target_passes_dbt_debug(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prepare(duckdb_warehouse)
    for name, value in duckdb_warehouse.dbt_environment(A).items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("DBT_SEND_ANONYMOUS_USAGE_STATS", "false")
    output = dbt_debug(tmp_path, duckdb_warehouse.dbt_target())
    assert "All checks passed!" in output


def write_build_view(warehouse: DuckdbWarehouse, view_statement: str) -> None:
    """The same raw table in the build file and another database, and a view on
    one of them."""
    warehouse.build_path.parent.mkdir(exist_ok=True)
    other = warehouse.build_path.with_name("other.duckdb")
    with duckdb.connect(str(other)) as other_connection:
        other_connection.execute("create schema raw_source")
        other_connection.execute("create table raw_source.orders (id int)")
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create schema raw_source")
        connection.execute("create table raw_source.orders (id int)")
        ddl.attach_read_only(connection, other, "other")
        connection.execute("create schema staging")
        connection.execute(view_statement)


def test_prune_catalog_resolves_a_view_naming_its_own_database(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    write_build_view(
        duckdb_warehouse,
        "create view staging.orders as select * from build.raw_source.orders",
    )
    with duckdb_warehouse.prune_session(write=False) as connection:
        catalog = duckdb_warehouse.prune_catalog(connection)
    assert catalog.dependencies[("staging", "orders")] == frozenset(
        {("raw_source", "orders")}
    )


def test_prune_catalog_refuses_a_view_into_another_database(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    write_build_view(
        duckdb_warehouse,
        "create view staging.orders as select * from other.raw_source.orders",
    )
    with (
        duckdb_warehouse.prune_session(write=False) as connection,
        pytest.raises(WarehouseError, match="prune_unresolved_dependent"),
    ):
        duckdb_warehouse.prune_catalog(connection)


def jobs_memory_default() -> int:
    """The jobs container's memory limit in MiB when MB_JOBS_MEMORY is unset."""
    compose = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())
    limit = compose["services"]["jobs"]["deploy"]["resources"]["limits"]["memory"]
    return memory_mib(limit)


@pytest.fixture
def jobs_cgroup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A cgroup v2 root limited to the jobs container's default memory."""
    root = tmp_path / "cgroup"
    root.mkdir()
    (root / "memory.max").write_text(f"{jobs_memory_default() * 2**20}\n")
    monkeypatch.setattr(duckdb_module, "CGROUP_ROOT", root)
    return root


def test_the_dbt_target_leaves_the_jobs_container_room_for_dbt_itself(
    duckdb_warehouse: DuckdbWarehouse, jobs_cgroup: Path
) -> None:
    for limit_mib in (jobs_memory_default(), 6 * 1024, 16 * 1024):
        (jobs_cgroup / "memory.max").write_text(str(limit_mib * 2**20))
        options = duckdb_warehouse.dbt_target()["config_options"]
        assert isinstance(options, dict)
        budget = int(options["memory_limit"].removesuffix("MiB"))
        assert limit_mib - budget >= 1024


def memory_limit(warehouse: DuckdbWarehouse) -> object:
    options = warehouse.dbt_target()["config_options"]
    assert isinstance(options, dict)
    return options["memory_limit"]


def test_the_dbt_target_follows_the_containers_memory_limit(
    duckdb_warehouse: DuckdbWarehouse, jobs_cgroup: Path
) -> None:
    (jobs_cgroup / "memory.max").write_text(str(6 * 2**30))
    assert memory_limit(duckdb_warehouse) == "5120MiB"
    (jobs_cgroup / "memory.max").write_text("max\n")
    assert memory_limit(duckdb_warehouse) == "1536MiB"


def test_dbt_keeps_duckdb_buffers_below_the_jobs_memory_limit(
    duckdb_warehouse: DuckdbWarehouse, jobs_cgroup: Path
) -> None:
    limit = str(memory_limit(duckdb_warehouse))
    with duckdb.connect(config={"memory_limit": limit}) as connection:
        assert connection.execute(
            "select current_setting('memory_limit')"
        ).fetchone() == ("1.5 GiB",)


def test_load_warehouse_reads_the_marts_store_and_settings_from_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MARTS_URI", f"file://{tmp_path}/marts%20store")
    config = WarehouseConfig(
        type="duckdb", settings={"path": str(tmp_path / "b.duckdb"), "threads": 2}
    )
    warehouse = load_warehouse(config)
    assert isinstance(warehouse, DuckdbWarehouse)
    assert warehouse.marts == tmp_path / "marts store"
    assert warehouse.dbt_target()["path"] == str(tmp_path / "b.duckdb")
    assert warehouse.dbt_target()["threads"] == 2

    with pytest.raises(WarehouseError, match="memory_limt mean nothing"):
        load_warehouse(WarehouseConfig(type="duckdb", settings={"memory_limt": "1GB"}))
    monkeypatch.setenv("MARTS_URI", "s3://bucket/marts")
    with pytest.raises(WarehouseError) as error:
        load_warehouse(WarehouseConfig(type="duckdb", settings={}))
    refusal = json.loads(str(error.value))
    assert refusal["code"] == "local_uri_invalid"
    assert refusal["field"] == "MARTS_URI"


def test_load_warehouse_counts_only_warehouse_modules_as_types() -> None:
    with pytest.raises(
        WarehouseError,
        match=r"the types it has are: bigquery, duckdb, snowflake$",
    ):
        load_warehouse(WarehouseConfig(type="ddl", settings={}))


def test_the_dbt_target_matches_the_dev_profile_but_for_its_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, jobs_cgroup: Path
) -> None:
    monkeypatch.setenv("MARTS_URI", f"file://{tmp_path}/marts")
    runtime = load_warehouse(WarehouseConfig(type="duckdb", settings={})).dbt_target()
    dev = dict(dbt_profile.duckdb_target(tmp_path / "dev.duckdb"))
    assert runtime.pop("path") == "/data/build/build.duckdb"
    assert dev.pop("path") == str(tmp_path / "dev.duckdb")
    # What the runtime adds is the lake and the baked extension: no fetch, and
    # the lake attached under the alias the project's database macro names.
    assert runtime.pop("extensions") == ["ducklake"]
    [attached] = runtime.pop("attach")  # type: ignore[misc]
    assert attached["alias"] == "lake"
    assert attached["path"] == "ducklake:/data/build/lake/lake.ducklake"
    # The connection opens with both loaders off, so settings applied after the
    # extensions load cannot be what keeps the build from fetching one.
    options = dict(runtime.pop("config_options"))  # type: ignore[call-overload]
    assert options.pop("autoinstall_known_extensions") is False
    assert options.pop("autoload_known_extensions") is False
    assert options.pop("allow_community_extensions") is False
    options.pop("extension_directory", None)
    runtime_limit = options.pop("memory_limit")
    assert options.pop("disabled_optimizers") == "statistics_propagation"
    assert options.pop("allow_extension_repositories") == "forbidden"
    assert options.pop("allow_persistent_secrets") is False
    assert options == dbt_profile.DUCKDB_LOCK
    # The rest is the dev profile's. Its own lake beside the dev build file is the
    # CLI's (task B), so only what both sides share is compared here.
    assert {"type", "threads"} <= runtime.keys() & dev.keys()
    assert runtime["type"] == dev["type"] and runtime["threads"] == dev["threads"]
    dev_options = dict(dev["config_options"])  # type: ignore[call-overload]
    assert runtime_limit == dev_options["memory_limit"]
    assert {name: dev_options[name] for name in dbt_profile.DUCKDB_LOCK} == options


def test_a_store_without_access_lists_refuses_install_and_grants_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # tmpfs answers ENOTSUP. Install refuses there, so sync never holds access a
    # grant could extend, and publishing must still serve the run.
    written: list[str] = []

    def unsupported(descriptor: int, attribute: str) -> bytes:
        raise OSError(errno.ENOTSUP, "acl unsupported")

    def refused(descriptor: int, attribute: str, value: bytes) -> None:
        written.append(attribute)
        raise OSError(errno.ENOTSUP, "acl unsupported")

    monkeypatch.setattr(duckdb_module.platform, "system", lambda: "Linux")
    monkeypatch.setattr(duckdb_module.os, "getxattr", unsupported, raising=False)
    monkeypatch.setattr(duckdb_module.os, "setxattr", refused, raising=False)
    monkeypatch.setattr(duckdb_module.os, "geteuid", lambda: 1001)
    owned = os.stat_result((0o40755, 0, 0, 1, 1001, 1000, 0, 0, 0, 0))
    monkeypatch.setattr(duckdb_module.os, "fstat", lambda descriptor: owned)
    with pytest.raises(WarehouseError, match="export_permissions"):
        duckdb_module.install_published_input_acl(tmp_path)
    (tmp_path / A).mkdir()
    duckdb_module.grant_published_input_access(
        tmp_path, A, ("fct_orders",), installed={}
    )
    assert written == []


def test_uncertain_manifest_reports_served(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    write_duckdb_run(warehouse, A, net_sales=1)
    original = duckdb_module.write_data_sources

    def interrupted(out_dir: Path, source: dict[str, object]) -> None:
        original(out_dir, source)
        (out_dir / "data_sources.yml").chmod(0)
        raise OSError("manifest durability uncertain")

    monkeypatch.setattr(duckdb_module, "write_data_sources", interrupted)
    with pytest.raises(WarehouseError, match="publish_outcome_unknown:") as caught:
        warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    assert not str(caught.value).startswith("publish_served:")


def test_an_unknown_switch_outcome_keeps_its_class_when_its_text_is_rebuilt(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_duckdb_run(duckdb_warehouse, A, net_sales=1)

    def fail(self: DuckdbWarehouse, *positional: object, **named: object) -> None:
        raise SwitchOutcomeUnknownError(
            "switch_failed", field="marts.uri", suggestion="Check the marts disk."
        )

    monkeypatch.setattr(DuckdbWarehouse, "_switch", fail)
    with pytest.raises(SwitchOutcomeUnknownError) as caught:
        duckdb_warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    assert str(caught.value) == "switch_failed: marts.uri; Check the marts disk."


@pytest.mark.parametrize("unsafe", [False, True])
def test_first_publish_refuses_before_switching(duckdb_warehouse, tmp_path, unsafe):
    warehouse = duckdb_warehouse
    # The build reads what is served, so the lake is built before the file is spoilt.
    write_duckdb_run(warehouse, A, net_sales=1)
    warehouse.check_serving()
    warehouse._write_served([])
    manifest = warehouse.anfra_config / "data_sources.yml"
    if unsafe:
        manifest.symlink_to(tmp_path / "outside")
    else:
        manifest.write_text("invalid")
        manifest.chmod(0o640)
    with pytest.raises(WarehouseError) as caught:
        warehouse.publish(A, export_models=(), manifest=PUBLISH_MANIFEST)
    assert not str(caught.value).startswith("publish_served:")
    assert warehouse._served() == []


def test_the_jobs_image_reads_its_cgroup_limit(
    runner_image: str, docker: Callable[..., str]
) -> None:
    """The real container's cgroup, not a stand-in directory: 3 GiB less the
    default headroom of 1 GiB."""
    output = docker(
        "run",
        "--rm",
        "--name=" + container_name() + "_cgroup",
        "--network=none",
        "--memory=3g",
        "--entrypoint=python",
        runner_image,
        "-c",
        "import os; from pathlib import Path;"
        "from metrics_book.dbt_profile import duckdb_memory_limit;"
        "print(duckdb_memory_limit(Path('/sys/fs/cgroup')));"
        "print(os.environ['DUCKDB_JE_MALLOC_CONF'])",
    )
    # DuckDB's allocator returns freed memory at once in every jobs process.
    assert output.split() == ["2048MiB", "dirty_decay_ms:0,muzzy_decay_ms:0"]
