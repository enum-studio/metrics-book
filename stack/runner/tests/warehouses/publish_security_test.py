"""A run id is the run table's uuid on both warehouses, so publish and rollback
never point the served marts at current, a staged link or a parent folder."""

import json
import os
import uuid
from pathlib import Path

import duckdb
import psycopg
import pytest
from testkit.postgres import Database
from warehouses.lake_support import ORDERS, built_lake, generation_files, orders
from warehouses_support import (
    PUBLISH_MANIFEST,
    served_path,
    write_duckdb_run,
    write_postgres_run,
)

from metrics_book.project import Project
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse

NOT_RUN_IDS = ("current", "../x", ".current-x")


@pytest.mark.parametrize("name", ["Upper", "has space", "has-dash", "1start", 'a"b'])
def test_duckdb_rejects_mart_names_before_moving_serving_evidence(
    duckdb_warehouse: DuckdbWarehouse, name: str
) -> None:
    import copy

    warehouse = duckdb_warehouse
    first, second = (str(uuid.uuid4()) for _ in range(2))
    write_duckdb_run(warehouse, first, 7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    history = (warehouse.anfra_config / "served.json").read_bytes()
    from warehouses.lake_support import attach, prepare

    prepare(warehouse)
    quoted = '"' + name.replace('"', '""') + '"'
    with attach(warehouse) as connection:
        connection.execute(f"alter table lake.marts.fct_orders rename to {quoted}")
    manifest = copy.deepcopy(PUBLISH_MANIFEST)
    manifest["nodes"]["model.acme.fct_orders"]["alias"] = name
    with pytest.raises(WarehouseError):
        warehouse.publish(second, export_models=(), manifest=manifest)
    assert warehouse.current_run() == first
    assert (warehouse.anfra_config / "served.json").read_bytes() == history
    assert not (warehouse.marts / second).exists()


def test_duckdb_legacy_links_are_ignored_before_first_publish(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    import duckdb
    from warehouses_support import orders_manifest

    warehouse = duckdb_warehouse
    first, second = (str(uuid.uuid4()) for _ in range(2))
    write_duckdb_run(warehouse, first, 7)
    (warehouse.marts / "served.json").write_text(json.dumps([first]))
    os.symlink(first, warehouse.marts / "current")
    manifest = orders_manifest(tmp_path / "manifest.json")
    document = json.loads(manifest.read_text())
    absent = dict(document["nodes"]["model.acme.fct_orders"])
    absent["alias"] = "absent"
    document["nodes"]["model.acme.absent"] = absent
    manifest.write_text(json.dumps(document))
    warehouse.prepare_serving(manifest, tmp_path / "anfra")
    assert not (warehouse.marts / first / ".marts.json").exists()
    assert not (warehouse.marts / first / "absent").exists()
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as c:
        assert c.execute("select net_sales from marts.fct_orders").fetchall() == []
        assert c.execute("select net_sales from marts.absent").fetchall() == []
    assert warehouse.current_run() is None
    assert os.readlink(warehouse.marts / "current") == first
    assert json.loads((warehouse.marts / "served.json").read_text()) == [first]
    write_duckdb_run(warehouse, second, 11)
    warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.prepare_serving(manifest, tmp_path / "anfra")
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as c:
        assert c.execute("select net_sales from marts.fct_orders").fetchone() == (11,)


@pytest.mark.parametrize("fixture", ["duckdb_warehouse", "postgres_warehouse"])
def test_publish_mismatch_names_the_missing_mart(
    request: pytest.FixtureRequest, fixture: str
) -> None:
    import copy

    warehouse = request.getfixturevalue(fixture)
    run_id = str(uuid.uuid4())
    if isinstance(warehouse, DuckdbWarehouse):
        write_duckdb_run(warehouse, run_id, 7)
    else:
        write_postgres_run(warehouse.url, run_id, 7)
    manifest = copy.deepcopy(PUBLISH_MANIFEST)
    manifest["nodes"]["model.acme.fct_orders"]["alias"] = "missing_mart"
    if isinstance(warehouse, DuckdbWarehouse):
        # The lake has no such table: refused while validating the catalog.
        with pytest.raises(WarehouseRefusal) as caught:
            warehouse.publish(run_id, export_models=(), manifest=manifest)
        assert (caught.value.code, caught.value.field, caught.value.value) == (
            "partial_build_mart_unserved",
            "args.select",
            ["missing_mart"],
        )
        assert warehouse.current_run() is None
        assert not (warehouse.marts / run_id).exists()
        return
    with pytest.raises(WarehouseError, match=r"publish_marts_mismatch.*missing_mart"):
        warehouse.publish(run_id, export_models=(), manifest=manifest)


def test_duckdb_startup_ignores_corrupt_mart_names_after_catalog_loss(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    from warehouses_support import forget_tables, orders_manifest

    warehouse = duckdb_warehouse
    run_id = str(uuid.uuid4())
    write_duckdb_run(warehouse, run_id, 7)
    warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    forget_tables(warehouse)
    (warehouse.marts / run_id / ".marts.json").write_text("invalid json")
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), tmp_path / "anfra"
    )
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as connection:
        assert (
            connection.execute("select net_sales from marts.fct_orders").fetchall()
            == []
        )
    assert (warehouse.marts / run_id / ".marts.json").read_text() == "invalid json"


def test_duckdb_serving_lock_has_a_deadline(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    import fcntl
    from types import SimpleNamespace

    from metrics_book_runner.warehouses import duckdb as implementation

    ticks = 0
    retries: list[float] = []

    def advance(seconds: float) -> None:
        nonlocal ticks
        assert seconds == pytest.approx(0.05)
        assert ticks < 100, "serving deadline exceeded five fake seconds"
        retries.append(ticks / 20)
        ticks += 1

    monkeypatch.setattr(
        implementation,
        "time",
        SimpleNamespace(monotonic=lambda: ticks / 20, sleep=advance),
    )
    warehouse = duckdb_warehouse
    warehouse.anfra_config.mkdir()
    with (warehouse.anfra_config / ".serve.lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with pytest.raises(WarehouseError, match=r"serving_lock_timeout.*retry"):
            warehouse.publish(str(uuid.uuid4()), export_models=(), empty=True)
        assert ticks == 100
        assert retries == [attempt / 20 for attempt in range(100)]
        assert retries[-1] == 4.95
    assert not (warehouse.anfra_config / "data_sources.yml").exists()
    assert not (warehouse.anfra_config / "served.json").exists()


def test_duckdb_publish_removes_only_stale_unique_serving_stages(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.anfra_config.mkdir()
    stale = warehouse.anfra_config / f".serve.duckdb.{uuid.uuid4()}.new"
    stale.write_bytes(b"interrupted serving build")
    unrelated = warehouse.anfra_config / ".serve.duckdb.operator.new"
    unrelated.write_bytes(b"operator file")
    run_id = str(uuid.uuid4())
    write_duckdb_run(warehouse, run_id, 7)
    warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    assert not stale.exists()
    assert unrelated.read_bytes() == b"operator file"


def test_duckdb_explicit_empty_publish_and_rollback_guard(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    import duckdb
    from warehouses_support import orders_manifest

    warehouse = duckdb_warehouse
    first, empty, last = (str(uuid.uuid4()) for _ in range(3))
    write_duckdb_run(warehouse, first, net_sales=1)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), tmp_path / "anfra"
    )
    with pytest.raises(WarehouseError):
        warehouse.publish(
            first, export_models=(), empty=True, manifest=PUBLISH_MANIFEST
        )
    (warehouse.marts / empty).mkdir()
    with pytest.raises(WarehouseError):
        warehouse.publish(empty, export_models=(), manifest=PUBLISH_MANIFEST)
    (warehouse.marts / empty).rmdir()
    warehouse.publish(empty, export_models=(), empty=True, manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == empty
    with duckdb.connect(str(served_path(warehouse))) as connection:
        assert (
            connection.execute(
                "select view_name from duckdb_views() where schema_name = 'marts'"
            ).fetchall()
            == []
        )
    write_duckdb_run(warehouse, last, net_sales=2)
    warehouse.publish(last, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.rollback() == first
    assert warehouse.current_run() == first


def test_postgres_explicit_empty_publish_and_rollback_guard(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    warehouse = postgres_warehouse
    first, empty, last = (str(uuid.uuid4()) for _ in range(3))
    write_postgres_run(warehouse.url, first, net_sales=1)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    with pytest.raises(WarehouseError):
        warehouse.publish(
            first, export_models=(), empty=True, manifest=PUBLISH_MANIFEST
        )
    with pytest.raises(WarehouseError):
        warehouse.publish(empty, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.publish(empty, export_models=(), empty=True, manifest=PUBLISH_MANIFEST)
    with psycopg.connect(warehouse.url) as connection:
        assert (
            connection.execute(
                "select table_name from information_schema.views "
                "where table_schema = 'marts'"
            ).fetchall()
            == []
        )
        assert connection.execute(
            "select run_id::text from serving.served_run "
            "order by published_at desc limit 1"
        ).fetchone() == (empty,)
    write_postgres_run(warehouse.url, last, net_sales=2)
    warehouse.publish(last, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.rollback() == first
    with psycopg.connect(warehouse.url) as connection:
        assert connection.execute(
            "select run_id::text from serving.served_run "
            "order by published_at desc limit 1"
        ).fetchone() == (first,)
        assert connection.execute(
            "select net_sales from marts.fct_orders"
        ).fetchone() == (1,)


@pytest.mark.parametrize("run_id", NOT_RUN_IDS)
def test_duckdb_publishes_only_a_run_id(
    duckdb_warehouse: DuckdbWarehouse, run_id: str
) -> None:
    marts = duckdb_warehouse.marts
    served = str(uuid.uuid4())
    write_duckdb_run(duckdb_warehouse, served, net_sales=1)
    duckdb_warehouse.publish(served, export_models=(), manifest=PUBLISH_MANIFEST)
    # Each name is a directory, so only the run id check stands in the way.
    (marts.parent / "x").mkdir()
    (marts / ".current-x").mkdir()

    with pytest.raises(WarehouseError, match="not a run id"):
        duckdb_warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    assert duckdb_warehouse.current_run() == served
    assert json.loads((duckdb_warehouse.anfra_config / "served.json").read_text()) == [
        served
    ]


def test_duckdb_rolls_back_only_to_a_run_id(duckdb_warehouse: DuckdbWarehouse) -> None:
    marts = duckdb_warehouse.marts
    served = str(uuid.uuid4())
    write_duckdb_run(duckdb_warehouse, served, net_sales=1)
    duckdb_warehouse.publish(served, export_models=(), manifest=PUBLISH_MANIFEST)
    (marts.parent / "x").mkdir()
    (duckdb_warehouse.anfra_config / "served.json").write_text(
        json.dumps(["../x", served])
    )

    with pytest.raises(WarehouseError, match="not a run id"):
        duckdb_warehouse.rollback()
    assert duckdb_warehouse.current_run() == served


@pytest.mark.parametrize("run_id", NOT_RUN_IDS)
def test_postgres_publishes_only_a_run_id(
    postgres_warehouse: PostgresWarehouse, run_id: str
) -> None:
    served = str(uuid.uuid4())
    write_postgres_run(postgres_warehouse.url, served, net_sales=1)
    postgres_warehouse.publish(served, export_models=(), manifest=PUBLISH_MANIFEST)

    with pytest.raises(WarehouseError, match="not a run id"):
        postgres_warehouse.publish(run_id, export_models=(), manifest=PUBLISH_MANIFEST)
    with psycopg.connect(postgres_warehouse.url) as connection:
        runs = connection.execute("select run_id::text from serving.served_run")
        assert runs.fetchall() == [(served,)]


@pytest.mark.parametrize("fixture", ["duckdb_warehouse", "postgres_warehouse"])
def test_empty_runs_remain_missing_and_never_replace_last_nonempty_history(
    request: pytest.FixtureRequest, fixture: str, tmp_path: Path
) -> None:
    import duckdb
    from psycopg.sql import SQL, Identifier
    from warehouses_support import orders_manifest

    from metrics_book_runner.warehouses.postgres import run_schema

    warehouse = request.getfixturevalue(fixture)
    first, *empties, last = [str(uuid.uuid4()) for _ in range(5)]
    if isinstance(warehouse, DuckdbWarehouse):
        write_duckdb_run(warehouse, first, net_sales=1)
    else:
        write_postgres_run(warehouse.url, first, net_sales=1)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    manifest = orders_manifest(tmp_path / "manifest.json")
    for run in empties:
        warehouse.publish(run, export_models=(), empty=True, manifest=PUBLISH_MANIFEST)
        warehouse.prepare_serving(manifest, tmp_path / "anfra")
        if isinstance(warehouse, DuckdbWarehouse):
            assert generation_files(warehouse, first, "fct_orders")
            assert not list((warehouse.marts / run).rglob("*.parquet"))
            with (
                duckdb.connect(str(served_path(warehouse)), read_only=True) as c,
                pytest.raises(duckdb.CatalogException),
            ):
                c.execute("select * from marts.fct_orders")
        else:
            with psycopg.connect(warehouse.url) as c:
                # The run's mart and its publication marker, nothing dropped.
                assert c.execute(
                    "select table_name from information_schema.tables "
                    "where table_schema = %s order by table_name",
                    (run_schema(first),),
                ).fetchall() == [("_metrics_book_publication",), ("fct_orders",)]
                with pytest.raises(psycopg.errors.UndefinedTable):
                    c.execute("select * from marts.fct_orders")
    # A stray file or relation must not override the warehouse's empty marker.
    if isinstance(warehouse, DuckdbWarehouse):
        (shutil_source,) = generation_files(warehouse, first, "fct_orders")
        stray = warehouse.marts / empties[-1] / "fct_orders"
        stray.mkdir(exist_ok=True)
        (stray / "0.parquet").write_bytes(shutil_source.read_bytes())
        write_duckdb_run(warehouse, last, net_sales=2)
    else:
        with psycopg.connect(warehouse.url) as c:
            c.execute(
                SQL("create schema {}").format(Identifier(run_schema(empties[-1])))
            )
            c.execute(
                SQL("create table {}.fct_orders(id integer)").format(
                    Identifier(run_schema(empties[-1]))
                )
            )
        write_postgres_run(warehouse.url, last, net_sales=2)
    warehouse.publish(last, export_models=(), manifest=PUBLISH_MANIFEST)
    with pytest.raises(
        WarehouseError, match=r"rollback_no_nonempty_run.*build and publish"
    ):
        warehouse.rollback()


def test_duckdb_empty_publish_and_rollback_replace_file_with_live_reader(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    import subprocess
    import sys

    import duckdb
    from warehouses_support import orders_manifest

    warehouse = duckdb_warehouse
    first, empty = [str(uuid.uuid4()) for _ in range(2)]
    write_duckdb_run(warehouse, first, net_sales=7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    with subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import duckdb,sys; c=duckdb.connect(sys.argv[1],read_only=True); "
            "print('held',flush=True); sys.stdin.read(1)",
            str(served_path(warehouse)),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as holder:
        assert holder.stdout is not None and holder.stdin is not None
        assert holder.stdout.readline().strip() == "held"
        try:
            warehouse.publish(
                empty, export_models=(), empty=True, manifest=PUBLISH_MANIFEST
            )
            with (
                duckdb.connect(str(served_path(warehouse)), read_only=True) as c,
                pytest.raises(duckdb.CatalogException),
            ):
                c.execute("select * from marts.fct_orders")
            assert warehouse.rollback() == first
            with duckdb.connect(str(served_path(warehouse)), read_only=True) as c:
                assert c.execute(
                    "select net_sales from marts.fct_orders"
                ).fetchone() == (7,)
        finally:
            holder.stdin.write("x")
            holder.stdin.flush()
        assert holder.wait(timeout=10) == 0


@pytest.mark.parametrize("fixture", ["duckdb_warehouse", "postgres_warehouse"])
def test_unrequested_empty_publish_has_common_refusal_code(
    request: pytest.FixtureRequest, fixture: str
) -> None:
    warehouse = request.getfixturevalue(fixture)
    if isinstance(warehouse, DuckdbWarehouse):
        # The duckdb warehouse publishes the lake, not a run's folder: with no
        # build there is no lake, and publish refuses it before serving anything.
        with pytest.raises(WarehouseRefusal) as caught:
            warehouse.publish(
                str(uuid.uuid4()), export_models=(), manifest=PUBLISH_MANIFEST
            )
        assert caught.value.code == "publish.lake_refused"
        assert warehouse.current_run() is None
        assert not [p for p in warehouse.marts.iterdir() if p.name != ".staging"]
        return
    with pytest.raises(WarehouseError, match="publish_no_marts"):
        warehouse.publish(
            str(uuid.uuid4()), export_models=(), manifest=PUBLISH_MANIFEST
        )


def test_duckdb_publish_of_an_empty_lake_serves_nothing(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    from warehouses.lake_support import prepare

    prepare(duckdb_warehouse)
    with pytest.raises(WarehouseRefusal) as caught:
        duckdb_warehouse.publish(
            str(uuid.uuid4()), export_models=(), manifest=PUBLISH_MANIFEST
        )
    assert (caught.value.code, caught.value.value) == (
        "partial_build_mart_unserved",
        ["fct_orders"],
    )
    assert duckdb_warehouse.current_run() is None


def test_postgres_prune_lock_wait_is_bounded(
    postgres_warehouse: PostgresWarehouse, database: Database, project: Project
) -> None:

    from jobs.jobs_support import Runs

    from metrics_book_runner.lock import take_build_lock
    from metrics_book_runner.warehouses import PrunePlan

    warehouse = postgres_warehouse
    with psycopg.connect(warehouse.url) as c:
        c.execute("create schema staging")
        c.execute("create table staging.locked(id integer)")
    with (
        psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as app,
        psycopg.connect(warehouse.url) as holder,
        psycopg.connect(warehouse.url) as waiter,
    ):
        assert take_build_lock(app, 0)
        context = Runs(app, project, warehouse).start("prune")
        assert context.warehouse is warehouse
        holder.execute("select * from staging.locked")
        # A statement deadline bounds even a missing lock timeout.
        waiter.execute("set statement_timeout = '3s'")
        from metrics_book.project.warehouse_drops import DropEntry

        entry = DropEntry("lock", "review", (), (("staging", "locked"),))
        plan = PrunePlan(entry, entry.relations, (), (), {}, frozenset())
        with pytest.raises(WarehouseError, match="prune_apply_dependency") as refused:
            warehouse.prune_lock(waiter, plan)
        cause = refused.value.__cause__
        assert isinstance(cause, psycopg.errors.LockNotAvailable)
        assert cause.sqlstate == "55P03"
        holder.rollback()
    with psycopg.connect(warehouse.url) as c:
        assert c.execute("select count(*) from staging.locked").fetchone() == (0,)


def test_held_duckdb_reader_stays_pinned_through_publish_empty_and_rollback(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    import duckdb

    warehouse = duckdb_warehouse
    first, second, empty = [str(uuid.uuid4()) for _ in range(3)]
    write_duckdb_run(warehouse, first, net_sales=7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    with duckdb.connect(
        str(warehouse.anfra_config / f"serve-{first}.duckdb"), read_only=True
    ) as reader:
        query = "select net_sales from marts.fct_orders"
        assert reader.execute(query).fetchone() == (7,)
        write_duckdb_run(warehouse, second, net_sales=11)
        warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
        assert reader.execute(query).fetchone() == (7,)
        with duckdb.connect(
            str(warehouse.anfra_config / f"serve-{second}.duckdb"), read_only=True
        ) as fresh:
            assert fresh.execute(query).fetchone() == (11,)
        warehouse.publish(
            empty, export_models=(), empty=True, manifest=PUBLISH_MANIFEST
        )
        assert reader.execute(query).fetchone() == (7,)
        with (
            duckdb.connect(
                str(warehouse.anfra_config / f"serve-{empty}.duckdb"), read_only=True
            ) as fresh,
            pytest.raises(duckdb.CatalogException),
        ):
            fresh.execute(query).fetchall()
        assert warehouse.rollback() == second
        assert reader.execute(query).fetchone() == (7,)
        assert warehouse.rollback() == first
        assert reader.execute(query).fetchone() == (7,)


@pytest.mark.parametrize("fixture", ["duckdb_warehouse", "postgres_warehouse"])
def test_rollback_skips_empty_runs_and_explains_when_none_is_available(
    request: pytest.FixtureRequest,
    fixture: str,
) -> None:
    warehouse = request.getfixturevalue(fixture)
    with pytest.raises(
        WarehouseError, match=r"rollback_no_nonempty_run.*build and publish"
    ):
        warehouse.rollback()
    first, *empties = [str(uuid.uuid4()) for _ in range(4)]
    if isinstance(warehouse, DuckdbWarehouse):
        write_duckdb_run(warehouse, first, net_sales=7)
    else:
        write_postgres_run(warehouse.url, first, net_sales=7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    for run in empties:
        warehouse.publish(run, export_models=(), empty=True, manifest=PUBLISH_MANIFEST)
    assert warehouse.rollback() == first
    with pytest.raises(
        WarehouseError, match=r"rollback_no_nonempty_run.*build and publish"
    ):
        warehouse.rollback()


def test_duckdb_publish_serves_only_manifest_marts(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
) -> None:
    import duckdb
    from warehouses_support import ORDER_COLUMNS, mart_node, orders_manifest

    warehouse = duckdb_warehouse
    first, second = [str(uuid.uuid4()) for _ in range(2)]
    write_duckdb_run(warehouse, first, net_sales=7)
    manifest = json.loads(orders_manifest(tmp_path / "manifest.json").read_text())
    warehouse.publish(first, export_models=(), manifest=manifest)
    built_lake(
        warehouse,
        {
            **orders(11),
            "operator_private": ORDERS.format(net_sales=11),
            "dim_customers": ORDERS.format(net_sales=11),
        },
    )
    manifest["nodes"]["model.acme.dim_customers"] = mart_node(
        "dim_customers", ORDER_COLUMNS
    )
    warehouse.publish(second, export_models=(), manifest=manifest)
    # A table outside the manifest gets no folder, no sealed file and no view.
    assert sorted(
        path.name for path in (warehouse.marts / second).iterdir() if path.is_dir()
    ) == [".serve", "dim_customers", "fct_orders"]
    record = json.loads((warehouse.marts / second / ".publication.json").read_text())
    assert "operator_private" not in json.dumps(record)
    warehouse.prepare_serving(tmp_path / "manifest.json", warehouse.anfra_config)
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute("select net_sales from marts.fct_orders").fetchone() == (
            11,
        )
        assert reader.execute(
            "select net_sales from marts.dim_customers"
        ).fetchone() == (11,)
        with pytest.raises(duckdb.CatalogException):
            reader.execute("select * from marts.operator_private")


def test_duckdb_serving_writers_share_a_lock_and_unique_staged_files(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
) -> None:
    import fcntl
    import select
    import subprocess
    import sys

    import duckdb
    from warehouses_support import orders_manifest

    warehouse = duckdb_warehouse
    first, second = [str(uuid.uuid4()) for _ in range(2)]
    write_duckdb_run(warehouse, first, net_sales=7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    built_lake(warehouse, {**orders(11), "dim_customers": ORDERS.format(net_sales=11)})
    manifest = orders_manifest(tmp_path / "manifest.json")
    from warehouses_support import ORDER_COLUMNS, mart_node

    new_manifest = tmp_path / "published.json"
    document = json.loads(manifest.read_text())
    document["nodes"]["model.acme.dim_customers"] = mart_node(
        "dim_customers", ORDER_COLUMNS
    )
    new_manifest.write_text(json.dumps(document))
    sentinel = warehouse.anfra_config / ".serve.duckdb.new"
    sentinel.write_text("another writer's staged file")
    script = (
        "import json,sys; from pathlib import Path; "
        "from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse; "
        "w=DuckdbWarehouse(build_path=Path(sys.argv[1]),marts=Path(sys.argv[2])); "
        "print('ready',flush=True); "
        "w.publish(sys.argv[4],export_models=(),"
        "manifest=json.loads(Path(sys.argv[3]).read_text())) "
        "if sys.argv[4] != 'prepare' else "
        "w.prepare_serving(Path(sys.argv[3]),Path(sys.argv[5])); "
        "print('done',flush=True)"
    )
    with (warehouse.anfra_config / ".serve.lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        children = [
            subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    script,
                    str(warehouse.build_path),
                    str(warehouse.marts),
                    str(manifest if action == "prepare" else new_manifest),
                    action,
                    str(warehouse.anfra_config),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for action in ("prepare", second)
        ]
        try:
            for child in children:
                assert child.stdout is not None
                assert child.stdout.readline().strip() == "ready"
            assert not select.select([child.stdout for child in children], [], [], 0.5)[
                0
            ]
            assert not list(warehouse.anfra_config.glob(".serve.duckdb.*.new"))
            assert warehouse.current_run() == first
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
            results = [child.communicate(timeout=30) for child in children]
        for child, (out, error) in zip(children, results, strict=True):
            assert child.returncode == 0, out + error
        assert sentinel.read_text() == "another writer's staged file"
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute("select net_sales from marts.fct_orders").fetchone() == (
            11,
        )
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(
            "select net_sales from marts.dim_customers"
        ).fetchone() == (11,)


def test_duckdb_refuses_files_without_manifest_evidence(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    run_id = str(uuid.uuid4())
    write_duckdb_run(duckdb_warehouse, run_id, net_sales=7)
    with pytest.raises(WarehouseError, match="publish_manifest_required"):
        duckdb_warehouse.publish(run_id, export_models=())
    assert not (duckdb_warehouse.anfra_config / "data_sources.yml").exists()
