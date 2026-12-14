import json
import os
import random
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import duckdb
import pytest
from warehouses_support import (
    PUBLISH_MANIFEST,
    finishes,
    forget_tables,
    orders_manifest,
    served_path,
    write_duckdb_run,
)

from metrics_book_runner import artifacts
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import (
    WarehouseError,
    WarehouseRefusal,
    ddl,
    replace_file,
)
from metrics_book_runner.warehouses import duckdb as module
from metrics_book_runner.warehouses.duckdb import (
    READER_GRACE_SECONDS,
    DuckdbWarehouse,
)

POINTS = (
    "before_serve_rename",
    "after_history_rename",
    "before_manifest_write",
    "before_manifest_rename",
    "after_manifest_rename",
    "before_write_served",
    "before_retention",
)
FAULT_SUPPORT = str(Path(__file__).with_name("serving_fault_support.py"))
QUERY = "select net_sales from marts.fct_orders"


def mart_file(warehouse: DuckdbWarehouse, run: str) -> Path:
    """The one file a generation holds for fct_orders."""
    return warehouse.marts / run / "fct_orders" / "0.parquet"


def staged_names(warehouse: DuckdbWarehouse) -> list[str]:
    config = warehouse.anfra_config
    return [
        path.name for path in (*config.glob(".*.new"), *config.glob(".serve-build-*"))
    ]


def run_killed(
    warehouse: DuckdbWarehouse, operation: str, run: str, point: str
) -> None:
    child = subprocess.run(
        [
            sys.executable,
            FAULT_SUPPORT,
            str(warehouse.marts),
            str(warehouse.anfra_config),
            operation,
            run,
            point,
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert child.returncode == -signal.SIGKILL, child.stdout + child.stderr


@pytest.fixture(scope="module")
def recovery_seed(
    tmp_path_factory: pytest.TempPathFactory, ducklake_extension_folder: str
) -> tuple[Path, list[str]]:
    """Two runs published and a third built in the lake and not published, which a
    test publishes under the id `killed`. The fourth id is for a test to build."""
    root = tmp_path_factory.mktemp("recovery")
    (root / "marts").mkdir()
    warehouse = DuckdbWarehouse(build_path=root / "build.duckdb", marts=root / "marts")
    runs = [str(uuid4()) for _ in range(4)]
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("MB_DUCKDB_EXTENSION_DIR", ducklake_extension_folder)
        for number, run in enumerate(runs[:3], start=1):
            write_duckdb_run(warehouse, run, number)
            if number <= 2:
                warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    shutil.copytree(root, root.with_name(root.name + "-saved"))
    return root, runs


@pytest.fixture
def recovery_warehouse(recovery_seed: tuple[Path, list[str]]) -> DuckdbWarehouse:
    root, _ = recovery_seed
    shutil.rmtree(root)
    shutil.copytree(root.with_name(root.name + "-saved"), root)
    return DuckdbWarehouse(build_path=root / "build.duckdb", marts=root / "marts")


@pytest.fixture(scope="module")
def published_recovery_template(
    tmp_path_factory: pytest.TempPathFactory,
) -> Callable[[int], tuple[DuckdbWarehouse, list[str], float]]:
    root = tmp_path_factory.mktemp("published-recovery")
    (root / "marts").mkdir()
    runs: list[str] = []
    now = time.time()

    def saved(count: int) -> Path:
        return root.with_name(f"{root.name}-saved-{count}")

    def warehouse() -> DuckdbWarehouse:
        return DuckdbWarehouse(build_path=root / "build.duckdb", marts=root / "marts")

    def restore(count: int) -> None:
        shutil.rmtree(root)
        shutil.copytree(saved(count), root)

    def copy(count: int) -> tuple[DuckdbWarehouse, list[str], float]:
        if count > len(runs):
            if runs:
                restore(len(runs))
            # Save each prefix of one real publication sequence. Every catalog
            # names this root, so restoring a prefix preserves its absolute paths.
            with pytest.MonkeyPatch.context() as patch:
                patch.setattr(time, "time", lambda: now)
                while len(runs) < count:
                    run = str(uuid4())
                    write_duckdb_run(warehouse(), run, len(runs) + 1)
                    warehouse().publish(
                        run, export_models=(), manifest=PUBLISH_MANIFEST
                    )
                    runs.append(run)
                    shutil.copytree(root, saved(len(runs)))
        restore(count)
        return warehouse(), runs[:count], now

    return copy


@pytest.fixture
def published_single(
    published_recovery_template: Callable[
        [int], tuple[DuckdbWarehouse, list[str], float]
    ],
) -> tuple[DuckdbWarehouse, str]:
    warehouse, (run,), _ = published_recovery_template(1)
    return warehouse, run


@pytest.fixture
def pending_pair(
    published_recovery_template: Callable[
        [int], tuple[DuckdbWarehouse, list[str], float]
    ],
) -> tuple[DuckdbWarehouse, str, str]:
    warehouse, (first,), _ = published_recovery_template(1)
    second = str(uuid4())
    write_duckdb_run(warehouse, second, 7)
    return warehouse, first, second


@pytest.fixture
def published_pair(
    published_recovery_template: Callable[
        [int], tuple[DuckdbWarehouse, list[str], float]
    ],
) -> tuple[DuckdbWarehouse, str, str]:
    warehouse, (first, second), _ = published_recovery_template(2)
    return warehouse, first, second


@pytest.mark.xdist_group("serving_recovery")
@pytest.mark.parametrize("point", POINTS)
def test_killed_publish_recovers_history(
    recovery_warehouse: DuckdbWarehouse,
    recovery_seed: tuple[Path, list[str]],
    point: str,
) -> None:
    warehouse = recovery_warehouse
    first, second, killed, _ = recovery_seed[1]
    run_killed(warehouse, "publish", killed, point)
    actual = warehouse.current_run()
    assert actual in (second, killed)
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(QUERY).fetchone() == (2 if actual == second else 3,)
    target = first if actual == second else second
    assert warehouse.rollback_target() == (actual, target)
    assert staged_names(warehouse) == []
    assert not (warehouse.anfra_config / "switch.json").exists()


@pytest.mark.xdist_group("serving_recovery")
@pytest.mark.parametrize("point", POINTS[1:])
def test_killed_rollback_recovers_history(
    recovery_warehouse: DuckdbWarehouse,
    recovery_seed: tuple[Path, list[str]],
    point: str,
) -> None:
    warehouse = recovery_warehouse
    first, second, _, _ = recovery_seed[1]
    run_killed(warehouse, "rollback", first, point)
    actual = warehouse.current_run()
    assert actual in (first, second)
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(QUERY).fetchone() == (1 if actual == first else 2,)
    if actual == second:
        assert warehouse.rollback_target() == (second, first)
    else:
        with pytest.raises(WarehouseError, match="rollback_no_nonempty_run"):
            warehouse.rollback_target()
    history = json.loads((warehouse.anfra_config / "served.json").read_text())
    assert history == ([first, second] if actual == second else [first])
    assert staged_names(warehouse) == []
    assert not (warehouse.anfra_config / "switch.json").exists()


@pytest.mark.xdist_group("serving_recovery")
@pytest.mark.parametrize("operation", ["publish", "rollback"])
def test_recovered_switch_can_rollback_and_publish_again(
    recovery_warehouse: DuckdbWarehouse,
    recovery_seed: tuple[Path, list[str]],
    operation: str,
) -> None:
    warehouse = recovery_warehouse
    first, second, killed, following = recovery_seed[1]
    run_killed(
        warehouse,
        operation,
        killed if operation == "publish" else first,
        "after_manifest_rename",
    )
    assert warehouse.current_run() == (killed if operation == "publish" else first)
    if operation == "publish":
        assert warehouse.rollback(expected=(killed, second)) == second
    target = second if operation == "publish" else first
    write_duckdb_run(warehouse, following, 4)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == following
    assert warehouse.rollback() == target


def test_publish_survives_being_killed_at_random_moments(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    seed = str(uuid4())
    write_duckdb_run(warehouse, seed, 0)
    warehouse.publish(seed, export_models=(), manifest=PUBLISH_MANIFEST)
    legitimate = {(0,)}
    for number in range(1, 7):
        run = str(uuid4())
        write_duckdb_run(warehouse, run, number)
        legitimate.add((number,))
        child = subprocess.Popen(
            [
                sys.executable,
                FAULT_SUPPORT,
                str(warehouse.marts),
                str(warehouse.anfra_config),
                "publish",
                run,
                "random",
            ],
            stdout=subprocess.PIPE,
            text=True,
        )
        assert child.stdout is not None
        assert child.stdout.readline().strip() == "ready"
        time.sleep(random.Random(number).uniform(0, 0.08))
        child.kill()
        child.communicate()
        with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
            assert reader.execute(QUERY).fetchone() in legitimate
        after = str(uuid4())
        write_duckdb_run(warehouse, after, number)
        warehouse.publish(after, export_models=(), manifest=PUBLISH_MANIFEST)
        assert warehouse.current_run() == after
        assert staged_names(warehouse) == []


def test_publish_is_not_wedged_when_history_lost_the_served_run(
    pending_pair: tuple[DuckdbWarehouse, str, str],
) -> None:
    warehouse, _, second = pending_pair
    replace_file(
        warehouse.anfra_config / "served.json",
        json.dumps([str(uuid4())]),
        mode=0o644,
    )
    warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == second


def test_a_finished_switch_leaves_no_intent_to_reconcile(
    published_pair: tuple[DuckdbWarehouse, str, str],
) -> None:
    warehouse, _, _ = published_pair
    assert not (warehouse.anfra_config / "switch.json").exists()
    retired = (warehouse.anfra_config / "retired.json").read_bytes()
    warehouse.rollback_target()
    assert (warehouse.anfra_config / "retired.json").read_bytes() == retired


def test_post_commit_error_reports_that_the_run_is_served(
    pending_pair: tuple[DuckdbWarehouse, str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, first, second = pending_pair
    replace = os.replace

    def fail_after_commit(
        source: Path | str, destination: Path | str, **kwargs: int | None
    ) -> None:
        replace(source, destination, **kwargs)
        if os.path.basename(os.fspath(destination)) == "data_sources.yml":
            raise OSError("simulated directory sync failure after the switch")

    with monkeypatch.context() as fault:
        fault.setattr(os, "replace", fail_after_commit)
        with pytest.raises(WarehouseError, match="publish_served"):
            warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == second
    assert warehouse.rollback() == first


def test_failure_in_retention_still_reports_that_the_run_is_served(
    pending_pair: tuple[DuckdbWarehouse, str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, _, second = pending_pair

    def fail_retention(kept: set[str]) -> None:
        raise ValueError("retired.json is corrupt")

    with monkeypatch.context() as fault:
        fault.setattr(warehouse, "_retention", fail_retention)
        with pytest.raises(WarehouseError, match=f"publish_served: run {second}"):
            warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == second


def test_a_folder_the_worker_cannot_remove_does_not_fail_pruning(
    published_recovery_template: Callable[
        [int], tuple[DuckdbWarehouse, list[str], float]
    ],
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    warehouse, runs, _ = published_recovery_template(5)
    monkeypatch.setattr(module, "READER_GRACE_SECONDS", 0)
    warehouse.bind_run(context.connection, context.run_id)
    locked = warehouse.marts / runs[0] / "locked"
    locked.mkdir()
    (locked / "file").touch()
    locked.chmod(0)
    try:
        assert runs[0] not in warehouse.prune_published().removed
        assert warehouse.current_run() == runs[-1]
        assert "retention could not remove run" in caplog.text
    finally:
        locked.chmod(0o755)
    # The next pass tries again, so the folder does not stay for good.
    assert runs[0] in warehouse.prune_published().removed
    assert not (warehouse.marts / runs[0]).exists()


def test_retention_gives_readers_a_grace_period_and_states_its_limit(
    duckdb_warehouse: DuckdbWarehouse,
    context: JobContext,
    tmp_path: Path,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    unpublished = duckdb.connect(str(served_path(warehouse)), read_only=True)
    assert unpublished.execute(QUERY).fetchall() == []
    runs = [str(uuid4()) for _ in range(6)]
    held = None
    try:
        for number, run in enumerate(runs):
            write_duckdb_run(warehouse, run, number)
            warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
            if number == 0:
                held = duckdb.connect(str(served_path(warehouse)), read_only=True)
        # Inside the grace period: the unpublished run and a run that fell out of
        # the kept three both still answer.
        assert unpublished.execute(QUERY).fetchall() == []
        assert (warehouse.anfra_config / "serve-.unpublished.duckdb").is_file()
        assert held is not None
        assert held.execute(QUERY).fetchone() == (0,)
        rolled_away = duckdb.connect(str(served_path(warehouse)), read_only=True)
        assert warehouse.rollback() == runs[-2]
        next_run = str(uuid4())
        write_duckdb_run(warehouse, next_run, 9)
        warehouse.publish(next_run, export_models=(), manifest=PUBLISH_MANIFEST)
        assert rolled_away.execute(QUERY).fetchone() == (5,)
        rolled_away.close()

        retired = warehouse.anfra_config / "retired.json"
        stamps = json.loads(retired.read_text())
        assert runs[0] in stamps
        assert ".unpublished" in stamps
        retired.write_text(
            json.dumps({run: time.time() - READER_GRACE_SECONDS for run in stamps})
        )
        orphan = warehouse.anfra_config / f"serve-{uuid4()}.duckdb"
        orphan.write_bytes(b"unused serving file")
        # Run folders go through prune, which honours the stamps and sync leases.
        warehouse.bind_run(context.connection, context.run_id)
        assert runs[0] in warehouse.prune_published().removed
        final = str(uuid4())
        write_duckdb_run(warehouse, final, 10)
        warehouse.publish(final, export_models=(), manifest=PUBLISH_MANIFEST)
        # Past the grace period: gone. A reader still holding the run's tables has
        # the whole file, so it goes on with that run's own numbers.
        assert not (warehouse.marts / runs[0]).exists()
        assert not (warehouse.anfra_config / f"serve-{runs[0]}.duckdb").exists()
        assert not (warehouse.anfra_config / ".unpublished").exists()
        assert not (warehouse.anfra_config / "serve-.unpublished.duckdb").exists()
        assert not orphan.exists()
        assert held.execute(QUERY).fetchone() == (0,)
        # A retained rollback target is never removed, however old its stamp.
        assert (warehouse.anfra_config / f"serve-{next_run}.duckdb").exists()
        assert warehouse.rollback() == next_run
    finally:
        unpublished.close()
        if held is not None:
            held.close()


def test_retention_counts_grace_from_when_a_run_stopped_being_served(
    published_pair: tuple[DuckdbWarehouse, str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = time.time()
    monkeypatch.setattr(
        module,
        "time",
        SimpleNamespace(time=lambda: now, monotonic=time.monotonic, sleep=time.sleep),
    )
    warehouse, first, _ = published_pair
    retired = warehouse.anfra_config / "retired.json"
    retired.write_text(json.dumps({first: now - READER_GRACE_SECONDS}))
    assert warehouse.rollback() == first
    # first was served again, so leaving service again restarts its grace period.
    third = str(uuid4())
    write_duckdb_run(warehouse, third, 8)
    warehouse.publish(third, export_models=(), manifest=PUBLISH_MANIFEST)
    stamp = json.loads(retired.read_text())[first]
    assert stamp == now


def test_redeploying_before_the_first_publish_serves_a_new_mart(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    manifest = orders_manifest(tmp_path / "dbt.json")
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    document = json.loads(manifest.read_text())
    node = dict(document["nodes"]["model.acme.fct_orders"])
    node["alias"] = "dim_customers"
    node["fqn"] = ["acme", "marts", "dim_customers"]
    document["nodes"]["model.acme.dim_customers"] = node
    manifest.write_text(json.dumps(document))
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute("from marts.dim_customers").fetchall() == []


# About 60 bytes a folder, so this many pass the cap as 560,000 pass the real one.
PLANTED_FOLDERS = 96
FAKE_CAP = 4 * 1024


def plant_run_folders(warehouse: DuckdbWarehouse) -> list[Path]:
    planted = [warehouse.marts / str(uuid4()) for _ in range(PLANTED_FOLDERS)]
    for folder in planted:
        folder.mkdir()
    return planted


def test_folders_a_step_plants_cannot_wedge_publish_rollback_or_redeploy(
    published_recovery_template: Callable[
        [int], tuple[DuckdbWarehouse, list[str], float]
    ],
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    warehouse, runs, published_at = published_recovery_template(3)
    monkeypatch.setattr(artifacts, "MAX_BYTES", FAKE_CAP)
    planted = plant_run_folders(warehouse)
    run = str(uuid4())
    runs.append(run)
    write_duckdb_run(warehouse, run, 4)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == run
    retired = warehouse.anfra_config / "retired.json"
    assert set(json.loads(retired.read_text())) == set(runs[:-1])
    assert not (warehouse.anfra_config / "switch.json").exists()
    assert warehouse.rollback() == runs[-2]
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    assert warehouse.current_run() == runs[-2]
    # Inside the grace period nothing was removed, so a build still has its folder.
    warehouse.bind_run(context.connection, context.run_id)
    # The template stamped its runs when the module first used it, so the
    # grace period is measured from then, not from however long ago that was.
    with pytest.MonkeyPatch.context() as clock:
        clock.setattr(module.time, "time", lambda: published_at)
        assert warehouse.prune_published().removed == ()
    assert all(folder.is_dir() for folder in planted)
    monkeypatch.setattr(module, "READER_GRACE_SECONDS", 0)
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 9)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.prune_published()
    assert not any(folder.exists() for folder in planted)
    assert retired.stat().st_size < FAKE_CAP


def test_oversized_retirement_history_refuses_recovery_until_restored(
    pending_pair: tuple[DuckdbWarehouse, str, str],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    warehouse, first, second = pending_pair
    run_killed(warehouse, "publish", second, "after_manifest_rename")
    retired = warehouse.anfra_config / "retired.json"
    intent = warehouse.anfra_config / "switch.json"
    manifest = warehouse.anfra_config / module.DATA_SOURCES_FILE
    trusted = retired.read_text()
    before_intent, before_manifest = intent.read_bytes(), manifest.read_bytes()
    monkeypatch.setattr(artifacts, "MAX_BYTES", FAKE_CAP)
    oversized = {str(uuid4()): time.time() for _ in range(PLANTED_FOLDERS)}
    corrupt = json.dumps(oversized)
    replace_file(retired, corrupt, mode=0o640)
    with pytest.raises(WarehouseError, match="serving_retirement_unreadable"):
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
        )
    assert warehouse.current_run() == second
    assert intent.read_bytes() == before_intent
    assert manifest.read_bytes() == before_manifest
    assert retired.read_text() == corrupt
    replace_file(retired, trusted, mode=0o640)
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    assert warehouse.current_run() == second
    assert not intent.exists()
    assert first in json.loads(retired.read_text())
    assert warehouse.rollback() == first


def test_unreadable_retirement_history_refuses_publish_before_switch(
    pending_pair: tuple[DuckdbWarehouse, str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, first, second = pending_pair
    retired = warehouse.anfra_config / "retired.json"
    before = retired.read_bytes()
    retired.chmod(0)

    def rebuild(*args: object, **kwargs: object) -> Path:
        raise AssertionError("catalog rebuild started before history refusal")

    monkeypatch.setattr(warehouse, "_replace_serving", rebuild)
    try:
        with pytest.raises(WarehouseError) as error:
            warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
        refusal = json.loads(str(error.value))
        assert refusal["code"] == "serving_retirement_unreadable"
        assert refusal["field"] == "retired.json"
        assert refusal["value"] in {"owner", "mode", "links", "type"}
        assert warehouse.current_run() == first
        assert not (warehouse.anfra_config / "switch.json").exists()
    finally:
        retired.chmod(0o640)
    monkeypatch.undo()
    assert retired.read_bytes() == before
    warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == second
    assert warehouse.rollback_target() == (second, first)
    assert not (warehouse.anfra_config / "switch.json").exists()
    assert first in json.loads(retired.read_text())

    before = retired.read_bytes()
    retired.write_text("not json")
    retired.chmod(0o640)
    monkeypatch.setattr(warehouse, "_replace_serving", rebuild)
    with pytest.raises(WarehouseError) as error:
        warehouse.rollback()
    refusal = json.loads(str(error.value))
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["value"] == "parse"
    assert warehouse.current_run() == second
    assert retired.read_text() == "not json"


def test_a_folder_nobody_published_keeps_its_contents_until_it_goes_quiet(
    duckdb_warehouse: DuckdbWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.bind_run(context.connection, context.run_id)
    building = str(uuid4())
    # A build writes the lake, not the marts store, so a folder of a run id that
    # nothing published is not a build's. It is kept through the reader grace.
    folder = warehouse.marts / building
    folder.mkdir()
    (folder / "half_written.parquet").write_bytes(b"in progress")
    for number in range(4):
        run = str(uuid4())
        write_duckdb_run(warehouse, run, number)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert building not in warehouse.prune_published().removed
    assert (folder / "half_written.parquet").read_bytes() == b"in progress"
    retired = json.loads((warehouse.anfra_config / "retired.json").read_text())
    assert building not in retired
    monkeypatch.setattr(module, "READER_GRACE_SECONDS", 0)
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 9)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    assert building in warehouse.prune_published().removed
    assert not folder.exists()


def test_a_folder_a_step_backdates_keeps_its_grace_period(
    duckdb_warehouse: DuckdbWarehouse, context: JobContext
) -> None:
    warehouse = duckdb_warehouse
    folder = warehouse.marts / str(uuid4())
    folder.mkdir()
    # A step owns its folders, so it can set st_mtime to anything, but not st_ctime.
    os.utime(folder, (0, 0))
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 1)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    warehouse.bind_run(context.connection, context.run_id)
    assert folder.name not in warehouse.prune_published().removed
    assert folder.is_dir()


@pytest.mark.parametrize("elapsed", [READER_GRACE_SECONDS - 1, READER_GRACE_SECONDS])
def test_history_keeps_stamps_until_grace_passes_and_the_folder_is_gone(
    published_recovery_template: Callable[
        [int], tuple[DuckdbWarehouse, list[str], float]
    ],
    monkeypatch: pytest.MonkeyPatch,
    elapsed: int,
) -> None:
    warehouse, runs, now = published_recovery_template(5)
    monkeypatch.setattr(module.time, "time", lambda: now)
    retired = warehouse.anfra_config / "retired.json"
    now += elapsed
    warehouse.publish(runs[-1], export_models=(), manifest=PUBLISH_MANIFEST)
    assert set(json.loads(retired.read_text())) == set(runs[:-1])
    assert all((warehouse.marts / run).is_dir() for run in runs[:2])
    for run in runs[:2]:
        shutil.rmtree(warehouse.marts / run)
    warehouse.publish(runs[-1], export_models=(), manifest=PUBLISH_MANIFEST)
    expected = runs[:-1] if elapsed < READER_GRACE_SECONDS else runs[-3:-1]
    assert set(json.loads(retired.read_text())) == set(expected)


def test_history_keeps_a_kept_runs_stamp_without_its_folder_past_grace(
    published_recovery_template: Callable[
        [int], tuple[DuckdbWarehouse, list[str], float]
    ],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse, runs, now = published_recovery_template(2)
    monkeypatch.setattr(time, "time", lambda: now)
    first, second = runs
    retired = warehouse.anfra_config / "retired.json"
    stamps = json.loads(retired.read_text())
    assert stamps == {first: now}
    shutil.rmtree(warehouse.marts / first)
    now += READER_GRACE_SECONDS + 1
    warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert json.loads(retired.read_text()) == stamps


@pytest.mark.parametrize(
    ("content", "rule", "stale"),
    [
        ("not json", "parse", False),
        ("[" * 1100 + "]" * 1100, "stamp", False),
        pytest.param(
            "[" * 100_000 + "]" * 100_000,
            "parse",
            False,
            id="json_exceeds_recursion_limit",
        ),
        ('["a list"]', "stamp", False),
        ('{"run": "not a time"}', "stamp", False),
        ('{"run": null}', "stamp", False),
        ("not json", "parse", True),
        ('{"run": NaN}', "stamp", True),
    ],
)
def test_same_folder_start_keeps_garbled_history_and_publish_refuses_inside_grace(
    pending_pair: tuple[DuckdbWarehouse, str, str],
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    content: str,
    rule: str,
    stale: bool,
) -> None:
    warehouse, first, second = pending_pair
    retired = warehouse.anfra_config / "retired.json"
    replace_file(retired, content, mode=0o640)
    if stale:
        old = retired.stat().st_ctime + READER_GRACE_SECONDS + 1
        monkeypatch.setattr(module.time, "time", lambda: old)
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    assert retired.read_text() == content
    if stale:
        warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
        assert warehouse.current_run() == second
        assert first in json.loads(retired.read_text())
        assert sum("retired.json" in item.message for item in caplog.records) == 1
        assert rule in caplog.records[-1].message
        return
    with pytest.raises(WarehouseError) as error:
        warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    refusal = json.loads(str(error.value))
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["field"] == "retired.json"
    assert refusal["value"] == rule
    assert refusal["rule"]
    assert "retry after " in refusal["suggestion"]
    assert warehouse.current_run() == first
    assert retired.read_text() == content


def test_a_folder_a_step_removes_under_retention_does_not_fail_publishing(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 1)
    vanished = warehouse.marts / str(uuid4())
    monkeypatch.setattr(warehouse, "_run_directories", lambda: iter([vanished]))
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == run


def test_a_step_planted_unpublished_folder_is_ignored_by_retention(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    legacy = warehouse.marts / ".unpublished"
    legacy.mkdir()
    (legacy / "fct_orders.parquet").write_bytes(b"old stub")
    first, second = str(uuid4()), str(uuid4())
    write_duckdb_run(warehouse, first, 1)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    assert legacy.is_dir()
    monkeypatch.setattr(module, "READER_GRACE_SECONDS", 0)
    write_duckdb_run(warehouse, second, 2)
    warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    assert legacy.is_dir()
    assert (legacy / "fct_orders.parquet").read_bytes() == b"old stub"


@pytest.mark.parametrize("kind", ["fifo", "link"])
def test_rollback_refuses_a_file_swapped_in_after_the_seal_check(
    published_pair: tuple[DuckdbWarehouse, str, str],
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
) -> None:
    warehouse, first, second = published_pair
    parquet = mart_file(warehouse, first)
    moved = warehouse.marts / "moved.parquet"
    check = warehouse._require_sealed_generation

    def check_then_swap(run_id: str, names: tuple[str, ...]) -> None:
        check(run_id, names)
        parquet.rename(moved)
        if kind == "fifo":
            os.mkfifo(parquet)
        else:
            parquet.symlink_to(moved)

    monkeypatch.setattr(warehouse, "_require_sealed_generation", check_then_swap)
    # The sync before the swap opens each file without following a link and
    # without blocking on a FIFO, and refuses what is no longer the sealed file.
    refused = finishes(warehouse.rollback, parquet)
    assert isinstance(refused, WarehouseError)
    assert str(refused) == "rollback_empty_target"
    monkeypatch.undo()
    assert warehouse.current_run() == second


def plant_in_unpublished(warehouse: DuckdbWarehouse, kind: str, outside: Path) -> Path:
    directory = warehouse.marts / ".unpublished"
    directory.mkdir(exist_ok=True)
    planted = directory / "fct_orders.parquet"
    planted.unlink(missing_ok=True)
    if kind == "garbage":
        planted.write_bytes(b"not parquet")
    elif kind == "fifo":
        os.mkfifo(planted)
    else:
        planted.symlink_to(outside)
    return planted


@pytest.mark.parametrize("kind", ["garbage", "fifo", "dangling_link"])
def test_redeploying_before_the_first_publish_reads_nothing_from_marts(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, kind: str
) -> None:
    warehouse = duckdb_warehouse
    manifest = orders_manifest(tmp_path / "dbt.json")
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    outside = warehouse.anfra_config / "written_through_the_link"
    planted = plant_in_unpublished(warehouse, kind, outside)
    refused = finishes(
        lambda: warehouse.prepare_serving(manifest, warehouse.anfra_config), planted
    )
    assert refused is None
    assert not outside.exists()
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(QUERY).fetchall() == []


def test_the_empty_catalog_is_the_workers_own_whatever_the_umask(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    previous = os.umask(0o002)
    try:
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
        )
    finally:
        os.umask(previous)
    assert not (warehouse.anfra_config / ".unpublished").exists()
    assert served_path(warehouse).stat().st_mode & 0o777 == 0o640
    assert not (warehouse.marts / ".unpublished").exists()
    assert staged_names(warehouse) == []


def test_redeploying_before_the_first_publish_refreshes_a_changed_column(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    manifest = orders_manifest(tmp_path / "dbt.json")
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    document = json.loads(manifest.read_text())
    columns = document["nodes"]["model.acme.fct_orders"]["columns"]
    columns["added"] = {"name": "added", "data_type": "varchar"}
    manifest.write_text(json.dumps(document))
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute("select added from marts.fct_orders").fetchall() == []


def test_explain_plans_over_empty_views_before_the_first_publish(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    plan = warehouse.explain("select sum(net_sales) from marts.fct_orders")
    assert "EMPTY_RESULT" in plan.plan.upper()


def test_explain_refuses_a_run_folder_a_step_replaced_with_a_link(
    published_single: tuple[DuckdbWarehouse, str], tmp_path: Path
) -> None:
    warehouse, run = published_single
    shutil.copytree(warehouse.marts / run, tmp_path / "outside", symlinks=True)
    shutil.rmtree(warehouse.marts / run)
    (warehouse.marts / run).symlink_to(tmp_path / "outside")
    with pytest.raises(WarehouseError, match="holds something other"):
        warehouse.explain("select net_sales from marts.fct_orders")


def test_diagnostics_plan_when_marts_is_configured_through_a_link(
    tmp_path: Path,
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(marts)
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build" / "build.duckdb",
        marts=alias,
        anfra_config=tmp_path / "config",
    )
    warehouse.build_path.parent.mkdir(exist_ok=True)
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create schema staging")
        connection.execute("create table staging.b as select 1 as x")
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.explain("select net_sales from marts.fct_orders").plan
    assert warehouse.explain_model("select x from staging.b").plan


def hand_off(warehouse: DuckdbWarehouse) -> None:
    """A historical volume with only its protected manifest left."""
    for path in warehouse.anfra_config.iterdir():
        if path.name == "data_sources.yml":
            continue
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()


@pytest.mark.parametrize("saved", [True, False])
@pytest.mark.parametrize("kind", ["fifo", "directory", "link"])
def test_serve_init_ignores_saved_marts_that_are_no_regular_file(
    published_single: tuple[DuckdbWarehouse, str],
    tmp_path: Path,
    kind: str,
    saved: bool,
) -> None:
    warehouse, run = published_single
    forget_tables(warehouse)
    hand_off(warehouse)
    if not saved:
        (warehouse.marts / run / ".marts.json").unlink()
    parquet = mart_file(warehouse, run)
    moved = warehouse.marts / "moved.parquet"
    parquet.rename(moved)
    if kind == "fifo":
        os.mkfifo(parquet)
    elif kind == "directory":
        parquet.mkdir()
    else:
        parquet.symlink_to(moved)
    manifest = orders_manifest(tmp_path / "dbt.json")
    result = finishes(
        lambda: warehouse.prepare_serving(manifest, warehouse.anfra_config), parquet
    )
    assert result is None
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(QUERY).fetchall() == []


@pytest.mark.parametrize("saved", [True, False])
def test_serve_init_ignores_garbage_parquet_without_a_traceback(
    published_single: tuple[DuckdbWarehouse, str], tmp_path: Path, saved: bool
) -> None:
    warehouse, run = published_single
    forget_tables(warehouse)
    hand_off(warehouse)
    (mart_file(warehouse, run)).write_bytes(b"not parquet")
    if not saved:
        (warehouse.marts / run / ".marts.json").unlink()
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(QUERY).fetchall() == []


def test_the_recovery_after_a_damaged_handoff_starts_unpublished(
    published_single: tuple[DuckdbWarehouse, str], tmp_path: Path
) -> None:
    warehouse, run = published_single
    forget_tables(warehouse)
    hand_off(warehouse)
    (warehouse.marts / "current").symlink_to(run)
    (mart_file(warehouse, run)).write_bytes(b"not parquet")
    manifest = orders_manifest(tmp_path / "dbt.json")
    before = (warehouse.anfra_config / "data_sources.yml").read_bytes()
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    assert (warehouse.anfra_config / "data_sources.yml").read_bytes() == before
    assert (warehouse.marts / "current").is_symlink()
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(QUERY).fetchall() == []
    assert warehouse.current_run() == run
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 9)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.current_run() == following


@pytest.mark.parametrize("operation", ["explain", "explain_model", "prune", "catalog"])
def test_a_fifo_a_step_plants_cannot_hang_the_worker_while_it_holds_the_lock(
    published_single: tuple[DuckdbWarehouse, str], operation: str
) -> None:
    warehouse, run = published_single
    warehouse.build_path.parent.mkdir(parents=True, exist_ok=True)
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create schema marts")
        ddl.create_view_over_parquet(
            connection,
            "marts",
            "fct_orders",
            mart_file(warehouse, run),
        )

    def prune() -> None:
        with warehouse.prune_session(write=False):
            pass

    if operation in ("prune", "catalog"):
        warehouse.build_path.unlink()
        os.mkfifo(warehouse.build_path)
        fifo = warehouse.build_path
        action = prune if operation == "prune" else warehouse.dlt_read_destination
    else:
        fifo = mart_file(warehouse, run)
        fifo.unlink()
        os.mkfifo(fifo)
        query = "select net_sales from marts.fct_orders"
        action = (
            (lambda: warehouse.explain(query))
            if operation == "explain"
            else (lambda: warehouse.explain_model(query))
        )
    assert isinstance(finishes(action, fifo), WarehouseError)


@pytest.mark.parametrize("operation", ["explain", "explain_model"])
def test_a_fifo_in_a_folder_the_worker_cannot_list_cannot_hang_the_worker(
    published_single: tuple[DuckdbWarehouse, str], operation: str
) -> None:
    warehouse, run = published_single
    folder = warehouse.marts / run
    warehouse.build_path.parent.mkdir(parents=True, exist_ok=True)
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create schema marts")
        ddl.create_view_over_parquet(
            connection, "marts", "fct_orders", folder / "fct_orders" / "0.parquet"
        )
    fifo = folder / "fct_orders" / "0.parquet"
    fifo.unlink()
    os.mkfifo(fifo)
    # A step can swap in its own folder. Passing through it takes one mode bit and
    # listing it another, and the check lists while DuckDB only passes through.
    folder.chmod(0o100)
    query = "select net_sales from marts.fct_orders"
    action = (
        (lambda: warehouse.explain(query))
        if operation == "explain"
        else (lambda: warehouse.explain_model(query))
    )
    try:
        assert isinstance(finishes(action, fifo), WarehouseError)
    finally:
        folder.chmod(0o700)


def published_in_order(warehouse: DuckdbWarehouse, count: int) -> list[str]:
    runs = [str(uuid4()) for _ in range(count)]
    for number, run in enumerate(runs, start=1):
        write_duckdb_run(warehouse, run, number)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    return runs


@pytest.mark.parametrize(
    ("damage", "refusal"),
    [
        ("parquet_removed", "export_unsealed_generation"),
        ("parquet_fifo", "export_unsealed_generation"),
        ("saved_removed", "rollback_empty_target"),
        ("saved_garbage", "rollback_empty_target"),
    ],
)
def test_a_damaged_rollback_target_refuses_until_a_new_run_publishes(
    published_recovery_template: Callable[
        [int], tuple[DuckdbWarehouse, list[str], float]
    ],
    damage: str,
    refusal: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse, runs, now = published_recovery_template(3)
    monkeypatch.setattr(time, "time", lambda: now)
    older, target, current = runs
    parquet = mart_file(warehouse, target)
    saved = warehouse.marts / target / ".marts.json"
    if damage.startswith("parquet"):
        parquet.unlink()
    else:
        saved.unlink()
    if damage == "parquet_fifo":
        os.mkfifo(parquet)
    elif damage == "saved_garbage":
        saved.write_text("not json")
    assert warehouse.rollback_target() == (current, target)
    refused = finishes(lambda: warehouse.rollback(expected=(current, target)), parquet)
    # A damaged file of the generation is refused by the seal check; a damaged
    # record of its marts by the read of that record.
    assert refusal in str(refused)
    with pytest.raises(WarehouseError, match="rollback_conflict"):
        warehouse.rollback(expected=(current, older))
    assert warehouse.current_run() == current
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 9)
    warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
    assert warehouse.rollback() == current


def test_garbage_parquet_in_a_rollback_target_lands_and_answers_no_number(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    target, current = published_in_order(warehouse, 2)
    damaged = mart_file(warehouse, target)
    # Garbage of the recorded size: the seal check vouches for sizes and modes, and
    # nothing reads the Parquet first, so rollback lands and the view answers no number.
    # A run's tables hold its rows already, so only a run without them is asked.
    forget_tables(warehouse)
    damaged.write_bytes(b"x" * damaged.stat().st_size)
    assert warehouse.rollback(expected=(current, target)) == target
    with (
        duckdb.connect(str(served_path(warehouse)), read_only=True) as reader,
        pytest.raises(duckdb.Error),
    ):
        reader.execute(QUERY)


def legacy_manifest(warehouse: DuckdbWarehouse) -> None:
    (warehouse.anfra_config / "data_sources.yml").write_text(
        "data_sources:\n  serve:\n    connection:\n      path: "
        f"{warehouse.marts}/serve.duckdb?access_mode=read_only\n"
    )


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize(
    "kind", ["not_a_run", "missing_run", "file", "fifo", "valid_run"]
)
def test_marts_current_is_ignored_and_a_legacy_manifest_is_refused(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, legacy: bool, kind: str
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    if kind == "valid_run":
        # Built first: a build refuses to start beside a legacy manifest.
        write_duckdb_run(warehouse, run, 666)
    warehouse.anfra_config.mkdir(exist_ok=True)
    if legacy:
        legacy_manifest(warehouse)
    current = warehouse.marts / "current"
    if kind == "not_a_run":
        current.symlink_to("planted")
    elif kind == "missing_run":
        current.symlink_to(str(uuid4()))
    elif kind == "file":
        current.write_text("planted")
    elif kind == "valid_run":
        current.symlink_to(run)
    else:
        os.mkfifo(current)
    manifest = orders_manifest(tmp_path / "dbt.json")
    if legacy:
        with pytest.raises(
            WarehouseError, match=r"serving_manifest_unsupported.*remove"
        ):
            warehouse.prepare_serving(manifest, warehouse.anfra_config)
    else:
        warehouse.prepare_serving(manifest, warehouse.anfra_config)
        assert warehouse.current_run() is None
        with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
            assert reader.execute(QUERY).fetchall() == []


def test_a_legacy_manifest_with_no_marts_current_is_refused(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    warehouse.anfra_config.mkdir()
    legacy_manifest(warehouse)
    manifest = orders_manifest(tmp_path / "dbt.json")
    with pytest.raises(WarehouseError, match=r"serving_manifest_unsupported.*remove"):
        warehouse.prepare_serving(manifest, warehouse.anfra_config)


def test_a_manifest_that_names_a_catalog_ignores_marts_current(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    (run,) = published_in_order(warehouse, 1)
    (warehouse.marts / "current").symlink_to("planted")
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    assert warehouse.current_run() == run


def test_a_removed_run_folder_after_the_handoff_cannot_stop_a_start(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    (run,) = published_in_order(warehouse, 1)
    hand_off(warehouse)
    shutil.rmtree(warehouse.marts / run)
    manifest = orders_manifest(tmp_path / "dbt.json")
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(QUERY).fetchall() == []
    # The lake still holds the mart the removed generation served, so the next
    # build refuses rather than start from an empty lake (D15); a start never does.
    with pytest.raises(WarehouseRefusal) as refusal:
        write_duckdb_run(warehouse, run, 7)
    assert refusal.value.code == "publish.lake_refused"
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute(QUERY).fetchall() == []


def test_an_old_marts_current_denies_a_model_diagnostic(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    (run,) = published_in_order(warehouse, 1)
    warehouse.build_path.parent.mkdir(exist_ok=True)
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create schema staging")
        connection.execute("create table staging.b as select 1 as x")
    (warehouse.marts / "current").symlink_to(run)
    with pytest.raises(WarehouseError, match="holds something other"):
        warehouse.explain_model("select x from staging.b")


@pytest.mark.parametrize("state", ["unpublished", "saved", "handoff", "legacy"])
def test_chmod_0_of_marts_allows_unpublished_and_saved_starts(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, state: str
) -> None:
    warehouse = duckdb_warehouse
    manifest = orders_manifest(tmp_path / "dbt.json")
    if state in ("saved", "handoff"):
        published_in_order(warehouse, 1)
    if state == "handoff":
        hand_off(warehouse)
    if state == "legacy":
        (run,) = published_in_order(warehouse, 1)
        hand_off(warehouse)
        (warehouse.marts / "current").symlink_to(run)
        legacy_manifest(warehouse)
    warehouse.marts.chmod(0)
    try:
        if state == "legacy":
            with pytest.raises(WarehouseError, match="serving_manifest_unsupported"):
                warehouse.prepare_serving(manifest, warehouse.anfra_config)
            return
        warehouse.prepare_serving(manifest, warehouse.anfra_config)
        with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
            if state in {"unpublished", "handoff"}:
                assert reader.execute(QUERY).fetchall() == []
            elif state == "saved":
                with pytest.raises(duckdb.IOException):
                    reader.execute(QUERY)
    finally:
        warehouse.marts.chmod(0o755)


def test_chmod_0_of_marts_stops_publish_new_runs_rollback_and_a_model_diagnostic(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    target, current = published_in_order(warehouse, 2)
    following = str(uuid4())
    write_duckdb_run(warehouse, following, 9)
    warehouse.build_path.parent.mkdir(exist_ok=True)
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create schema staging")
        connection.execute("create table staging.b as select 1 as x")
    warehouse.marts.chmod(0)
    try:
        with pytest.raises(PermissionError):
            warehouse.publish(following, export_models=(), manifest=PUBLISH_MANIFEST)
        # A build touches no part of the marts store.
        assert warehouse.dbt_environment(str(uuid4())) == {}
        with pytest.raises(WarehouseError, match="rollback_empty_target"):
            warehouse.rollback(expected=(current, target))
        with pytest.raises(WarehouseError, match="could not be read"):
            warehouse.explain_model("select x from staging.b")
    finally:
        warehouse.marts.chmod(0o755)
    assert warehouse.current_run() == current
