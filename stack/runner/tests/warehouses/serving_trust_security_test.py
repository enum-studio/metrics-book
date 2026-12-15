import json
import math
import os
import shutil
import stat
import subprocess
import sys
from collections.abc import Callable, Iterable
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

import duckdb
import pytest
import yaml
from warehouses.lake_support import ORDERS, generation_files
from warehouses_support import (
    PUBLISH_MANIFEST,
    finishes,
    forget_tables,
    orders_manifest,
    served_path,
    tables_path,
    write_duckdb_run,
)

from metrics_book.project import WarehouseConfig
from metrics_book_runner import warehouses
from metrics_book_runner.artifacts import MAX_BYTES
from metrics_book_runner.warehouses import (
    ServingDirectoryError,
    ServingRefusalError,
    WarehouseError,
    local_file_uri,
    refuse_unsafe_configured_serving_directory,
    refuse_unsafe_serving_directory,
    replace_file,
    serving_directory_refusal,
)
from metrics_book_runner.warehouses import duckdb as duckdb_module
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse


def test_all_serving_authority_is_outside_the_step_writable_store(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    for name in (f"serve-{run}.duckdb", "served.json", ".serve.lock"):
        assert os.path.lexists(warehouse.anfra_config / name)
        assert not os.path.lexists(warehouse.marts / name)
    info = (warehouse.anfra_config / f"serve-{run}.duckdb").lstat()
    assert stat.S_ISREG(info.st_mode)
    assert info.st_uid == os.geteuid()
    assert stat.S_IMODE(info.st_mode) == 0o640


def test_only_the_worker_group_can_read_serving_state(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    # anfra reads as group 1000; the sync uid 1003 is outside it and may not
    # list, open or read a catalog or the manifest.
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    folder = warehouse.anfra_config.stat()
    assert (folder.st_gid, stat.S_IMODE(folder.st_mode)) == (os.getegid(), 0o750)
    for path in warehouse.anfra_config.iterdir():
        info = path.lstat()
        assert info.st_gid == os.getegid(), path.name
        assert not info.st_mode & 0o007, path.name


@pytest.mark.parametrize("mode", [0o755, 0o2755])
def test_an_old_worker_owned_config_directory_is_closed_to_other_uids(
    tmp_path: Path, mode: int
) -> None:
    config = tmp_path / "config"
    config.mkdir()
    config.chmod(mode)
    (config / "data_sources.yml").write_text("kept")
    refuse_unsafe_serving_directory(config)
    assert stat.S_IMODE(config.stat().st_mode) == 0o750
    assert config.stat().st_gid == os.getegid()
    assert (config / "data_sources.yml").read_text() == "kept"


@pytest.mark.parametrize("mode", [0o700, 0o711, 0o500, 0o770, 0o2750])
def test_a_worker_owned_directory_in_another_private_mode_is_refused_unchanged(
    tmp_path: Path, mode: int
) -> None:
    # Only the documented old 0755 is repaired: widening a private folder such
    # as a backups volume to group 1000 would open it to steps.
    config = tmp_path / "config"
    config.mkdir()
    (config / "data_sources.yml").write_text("kept")
    config.chmod(mode)
    before = config.stat()
    with pytest.raises(WarehouseError) as refused:
        refuse_unsafe_serving_directory(config)
    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "serving_directory_unsafe"
    assert refusal["value"] == {"owner": os.geteuid(), "mode": f"{mode:04o}"}
    assert "0750" in refusal["rule"]
    after = config.stat()
    assert (after.st_mode, after.st_gid) == (before.st_mode, before.st_gid)
    config.chmod(0o700)
    assert (config / "data_sources.yml").read_text() == "kept"


def test_a_config_path_that_is_a_link_is_refused_and_its_target_unchanged(
    tmp_path: Path,
) -> None:
    target = tmp_path / "elsewhere"
    target.mkdir()
    target.chmod(0o755)
    config = tmp_path / "config"
    config.symlink_to(target)
    with pytest.raises(WarehouseError, match="serving_directory_unsafe"):
        refuse_unsafe_serving_directory(config)
    assert config.is_symlink()
    assert stat.S_IMODE(target.stat().st_mode) == 0o755


@pytest.mark.parametrize("operation", ["check_serving", "worker"])
def test_a_config_inside_marts_is_refused_before_it_is_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    marts = tmp_path / "marts"
    (marts / "config").mkdir(parents=True)
    (marts / "config").chmod(0o755)
    before = (marts / "config").stat()
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb",
        marts=marts,
        anfra_config=marts / "config",
    )
    monkeypatch.setenv("MARTS_URI", marts.as_uri())
    monkeypatch.setenv("ANFRA_CONFIG_URI", (marts / "config").as_uri())
    with pytest.raises(WarehouseError, match="serving_directory_unsafe") as refused:
        if operation == "worker":
            refuse_unsafe_configured_serving_directory()
        else:
            warehouse.check_serving()
    assert json.loads(str(refused.value))["value"] == {
        "owner": os.geteuid(),
        "mode": "0755",
    }
    after = (marts / "config").stat()
    assert (after.st_mode, after.st_gid) == (before.st_mode, before.st_gid)


@pytest.mark.parametrize("operation", ["check_serving", "worker", "postgres"])
def test_a_missing_config_inside_marts_is_refused_and_not_created(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
    postgres_warehouse: PostgresWarehouse,
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    config = marts / "serving" / "config"
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=marts, anfra_config=config
    )
    monkeypatch.setenv("MARTS_URI", marts.as_uri())
    monkeypatch.setenv("ANFRA_CONFIG_URI", config.as_uri())
    with pytest.raises(WarehouseError, match="serving_directory_unsafe") as refused:
        if operation == "worker":
            refuse_unsafe_configured_serving_directory()
        elif operation == "postgres":
            postgres_warehouse.prepare_serving(tmp_path / "unused.json", config)
        else:
            warehouse.check_serving()
    assert json.loads(str(refused.value))["value"] == {"path": str(config.resolve())}
    assert not (marts / "serving").exists()


def test_a_config_swapped_after_the_check_is_refused_and_neither_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The folder the descriptor holds must be the folder the marts check
    # resolved; a rename in the parent between the two is refused.
    config, moved = tmp_path / "config", tmp_path / "moved"
    config.mkdir()
    config.chmod(0o755)
    real_open = os.open

    def swapping_open(
        path: object, flags: int, mode: int = 0o777, *, dir_fd: int | None = None
    ) -> int:
        descriptor = real_open(path, flags, mode, dir_fd=dir_fd)
        if path == config:
            config.rename(moved)
            config.mkdir()
            config.chmod(0o755)
        return descriptor

    monkeypatch.setattr(os, "open", swapping_open)
    with pytest.raises(WarehouseError, match="serving_directory_unsafe"):
        refuse_unsafe_serving_directory(config)
    monkeypatch.undo()
    assert stat.S_IMODE(moved.stat().st_mode) == 0o755
    assert stat.S_IMODE(config.stat().st_mode) == 0o755


@pytest.mark.parametrize("mode", [None, 0o644])
def test_every_atomic_writer_ignores_predictable_symlink_names(
    tmp_path: Path, mode: int | None
) -> None:
    target, victim = tmp_path / "served.json", tmp_path / "manifest.yml"
    victim.write_text("must survive")
    (tmp_path / ".served.json.new").symlink_to(victim)
    replace_file(target, "new history", mode=mode)
    assert victim.read_text() == "must survive"
    assert (tmp_path / ".served.json.new").is_symlink()
    assert target.read_text() == "new history"


def test_a_staging_name_that_was_guessed_is_refused_not_followed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    guessed = uuid4()
    monkeypatch.setattr(warehouses, "uuid4", lambda: guessed)
    target, victim = tmp_path / "served.json", tmp_path / "manifest.yml"
    victim.write_text("must survive")
    (tmp_path / f".served.json.{guessed}.new").symlink_to(victim)
    with pytest.raises(FileExistsError):
        replace_file(target, "new history", mode=0o644)
    assert victim.read_text() == "must survive"
    assert not target.exists()


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("target", ["../outside", "/etc", "current"])
def test_untrusted_legacy_current_never_becomes_a_serving_path(
    duckdb_warehouse: DuckdbWarehouse, legacy: bool, target: str
) -> None:
    warehouse = duckdb_warehouse
    warehouse.anfra_config.mkdir()
    (warehouse.marts / "current").symlink_to(target)
    if legacy:
        (warehouse.anfra_config / "data_sources.yml").write_text(
            "data_sources:\n  serve:\n    connection:\n      path: "
            f"{warehouse.marts}/serve.duckdb?access_mode=read_only\n"
        )
    if legacy:
        with pytest.raises(
            WarehouseError, match=r"serving_manifest_unsupported.*remove"
        ) as refused:
            warehouse.current_run()
        refusal = json.loads(str(refused.value))
        assert refusal["code"] == "serving_manifest_unsupported"
        assert refusal["field"] == "data_sources.serve.connection.path"
        assert (
            refusal["value"] == f"{warehouse.marts}/serve.duckdb?access_mode=read_only"
        )
        assert "read-only" in refusal["rule"]
        assert "remove" in refusal["suggestion"]
    else:
        assert warehouse.current_run() is None
        warehouse.prepare_serving(
            orders_manifest(warehouse.marts.parent / "dbt.json"), warehouse.anfra_config
        )
        assert warehouse.current_run() is None


@pytest.mark.parametrize("payload", ['["../outside"]', '["x", "x"]', "[]", "{}"])
def test_saved_mart_metadata_is_untrusted(
    duckdb_warehouse: DuckdbWarehouse, payload: str
) -> None:
    warehouse = duckdb_warehouse
    first, second = str(uuid4()), str(uuid4())
    for run in (first, second):
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    (warehouse.marts / first / ".marts.json").write_text(payload)
    with pytest.raises(WarehouseError, match="invalid saved marts"):
        warehouse.rollback()


@pytest.mark.parametrize("mode", [0o775, 0o777])
def test_worker_refuses_a_step_writable_config_directory(
    duckdb_warehouse: DuckdbWarehouse, mode: int
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.anfra_config.mkdir(mode=mode, exist_ok=True)
    warehouse.anfra_config.chmod(mode)
    # The next build refuses too: lake_prepare restores from serving state.
    for action in (
        lambda: write_duckdb_run(warehouse, run, 7),
        lambda: warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST),
    ):
        with pytest.raises(WarehouseError) as caught:
            action()
    refusal = json.loads(str(caught.value))
    assert refusal["code"] == "serving_directory_unsafe"
    assert refusal["field"] == "ANFRA_CONFIG_URI"
    assert refusal["value"] == {"owner": os.geteuid(), "mode": f"{mode:04o}"}
    assert refusal["rule"]
    assert "fresh worker-owned config volume" in refusal["suggestion"]
    assert "sudo " not in refusal["suggestion"]
    assert not (warehouse.anfra_config / "data_sources.yml").exists()


@pytest.mark.parametrize("kind", ["symlink", "group_writable"])
def test_saved_serving_catalog_is_not_reused_when_unsafe(
    duckdb_warehouse: DuckdbWarehouse, kind: str
) -> None:
    warehouse = duckdb_warehouse
    first, second = str(uuid4()), str(uuid4())
    for run in (first, second):
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    target = warehouse.anfra_config / f"serve-{first}.duckdb"
    if kind == "symlink":
        target.unlink()
        target.symlink_to(warehouse.marts / "evil.duckdb")
    else:
        target.chmod(0o664)
    with pytest.raises(WarehouseError, match="unsafe serving file"):
        warehouse.rollback()


def test_replacement_fsyncs_the_file_and_parent_before_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    events: list[str] = []
    sync, replace = os.fsync, os.replace

    def fsync(descriptor: int) -> None:
        events.append(
            "directory" if stat.S_ISDIR(os.fstat(descriptor).st_mode) else "file"
        )
        if not stat.S_ISDIR(os.fstat(descriptor).st_mode):
            assert os.fstat(descriptor).st_size == len("data"), "bytes_before_fsync"
        sync(descriptor)

    def rename(source: Path, destination: Path) -> None:
        assert "file" in events and "directory" in events
        events.append("rename")
        replace(source, destination)

    monkeypatch.setattr(os, "fsync", fsync)
    monkeypatch.setattr(os, "replace", rename)
    replace_file(tmp_path / "manifest.yml", "data", mode=0o644)
    assert events[-1] == "directory"
    assert events.count("file") == 1


def test_catalog_creation_is_exclusive_no_follow_and_durable(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    opened: set[tuple[int, int]] = set()
    synced: set[tuple[int, int]] = set()
    open_file, sync = os.open, os.fsync

    def checked_open(
        path: object, flags: int, mode: int = 0o777, *, dir_fd: int | None = None
    ) -> int:
        catalog = isinstance(path, Path) and path.name.startswith(".serve.duckdb.")
        if catalog:
            assert flags & os.O_CREAT and flags & os.O_EXCL and flags & os.O_NOFOLLOW
            assert mode == 0o640
        descriptor = open_file(path, flags, mode, dir_fd=dir_fd)
        if catalog:
            info = os.fstat(descriptor)
            opened.add((info.st_dev, info.st_ino))
        return descriptor

    def fsync(descriptor: int) -> None:
        info = os.fstat(descriptor)
        if stat.S_ISREG(info.st_mode):
            synced.add((info.st_dev, info.st_ino))
        sync(descriptor)

    monkeypatch.setattr(os, "open", checked_open)
    monkeypatch.setattr(os, "fsync", fsync)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert len(opened) == 1 and opened <= synced


def test_step_forged_history_in_marts_cannot_add_a_rollback_target(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    first, second, forged = (str(uuid4()) for _ in range(3))
    for run in (first, second):
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    (warehouse.marts / "served.json").write_text(json.dumps([first, forged, second]))
    assert warehouse.rollback_target() == (second, first)
    assert warehouse.rollback() == first


@pytest.mark.parametrize("operation", ["worker", "prepare"])
def test_postgres_refuses_a_step_writable_manifest_volume(
    postgres_warehouse: object,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
) -> None:
    from metrics_book_runner.warehouses.postgres import PostgresWarehouse

    assert isinstance(postgres_warehouse, PostgresWarehouse)
    config = tmp_path / "unsafe_config"
    config.mkdir()
    config.chmod(0o777)
    monkeypatch.setenv("ANFRA_CONFIG_URI", config.as_uri())
    with pytest.raises(WarehouseError, match="serving_directory_unsafe"):
        if operation == "worker":
            refuse_unsafe_configured_serving_directory()
        else:
            postgres_warehouse.prepare_serving(tmp_path / "manifest.json", config)
    assert not (config / "data_sources.yml").exists()


@pytest.mark.parametrize("kind", ["symlink", "hardlink", "group_writable"])
def test_publish_refuses_a_catalog_the_worker_did_not_write(
    duckdb_warehouse: DuckdbWarehouse, kind: str
) -> None:
    warehouse = duckdb_warehouse
    first, planted_run = str(uuid4()), str(uuid4())
    for run in (first, planted_run):
        write_duckdb_run(warehouse, run, 7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    before = (warehouse.anfra_config / "data_sources.yml").read_bytes()
    hostile = warehouse.marts / "hostile.duckdb"
    with duckdb.connect(str(hostile)) as connection:
        connection.execute("create schema marts")
        connection.execute(
            "create view marts.fct_orders as select 666 as net_sales from range(5)"
        )
    planted = warehouse.anfra_config / f"serve-{planted_run}.duckdb"
    if kind == "symlink":
        planted.symlink_to(hostile)
    elif kind == "hardlink":
        os.link(hostile, planted)
    else:
        planted.write_bytes(hostile.read_bytes())
        planted.chmod(0o664)
    with pytest.raises(WarehouseError, match="unsafe serving file"):
        warehouse.publish(planted_run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert (warehouse.anfra_config / "data_sources.yml").read_bytes() == before
    assert warehouse.current_run() == first


@pytest.mark.parametrize(
    "name", [".marts.json.new", "../.served.json.new", "../.serve.lock"]
)
def test_a_link_planted_at_an_old_staging_name_never_moves_the_manifest(
    duckdb_warehouse: DuckdbWarehouse, name: str
) -> None:
    warehouse = duckdb_warehouse
    first, second = str(uuid4()), str(uuid4())
    write_duckdb_run(warehouse, first, 7)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    write_duckdb_run(warehouse, second, 8)
    # The marts root takes no step write now: a step plants where it can write,
    # beside the lake's catalog and in a mart's data folder.
    lake_file = next(Path(warehouse.lake.data_path).rglob("marts/fct_orders/*"))
    for folder in (warehouse.lake.folder, lake_file.parent):
        planted = folder / name
        planted.parent.mkdir(parents=True, exist_ok=True)
        planted.symlink_to(warehouse.anfra_config / "data_sources.yml")
    warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    document = yaml.safe_load((warehouse.anfra_config / "data_sources.yml").read_text())
    assert (
        document["data_sources"]["serve"]["connection"]["path"]
        == f"{tables_path(warehouse, second)}?access_mode=read_only"
    )
    assert json.loads((warehouse.marts / second / ".marts.json").read_text())
    assert warehouse.current_run() == second


@pytest.mark.parametrize("kind", ["symlink", "fifo", "directory"])
def test_saved_mart_metadata_that_is_no_regular_file_is_refused(
    duckdb_warehouse: DuckdbWarehouse, kind: str
) -> None:
    warehouse = duckdb_warehouse
    first, second = str(uuid4()), str(uuid4())
    for run in (first, second):
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    saved = warehouse.marts / first / ".marts.json"
    saved.unlink()
    if kind == "symlink":
        outside = warehouse.marts / "outside.json"
        outside.write_text('["fct_orders"]')
        saved.symlink_to(outside)
    elif kind == "fifo":
        os.mkfifo(saved)
    else:
        saved.mkdir()
    with pytest.raises(WarehouseError, match="invalid saved marts"):
        warehouse.rollback()
    assert warehouse.current_run() == second


def test_rollback_refuses_a_target_whose_parquet_is_a_link(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    first, second = str(uuid4()), str(uuid4())
    for run in (first, second):
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    (parquet,) = generation_files(warehouse, first, "fct_orders")
    moved = warehouse.marts / "moved.parquet"
    parquet.rename(moved)
    parquet.symlink_to(moved)
    # A generation's file is sealed: a link in its place unseals the generation.
    with pytest.raises(WarehouseError, match="export_unsealed_generation"):
        warehouse.rollback(expected=(second, first))
    assert warehouse.current_run() == second


def test_a_link_planted_at_the_old_stubs_serves_none_of_what_it_names(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    # Real rows, since an empty target would miss a read through the link. Both
    # the old per-run file and a generation's mart folder are planted.
    outside = tmp_path / "outside"
    (outside / "fct_orders").mkdir(parents=True)
    with duckdb.connect() as connection:
        for path in (outside / "fct_orders.parquet", outside / "fct_orders/0.parquet"):
            connection.sql(ORDERS.format(net_sales=666)).write_parquet(str(path))
    planted = sorted(outside.rglob("*"))
    before = [path.read_bytes() for path in planted if path.is_file()]
    (warehouse.marts / ".unpublished").symlink_to(outside)
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute("select count(*) from marts.fct_orders").fetchone() == (
            0,
        )
    assert sorted(outside.rglob("*")) == planted
    assert [path.read_bytes() for path in planted if path.is_file()] == before


def test_what_a_step_did_to_marts_cannot_stop_the_stack_starting(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    (warehouse.marts / run / ".marts.json").write_text("not json")
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    assert warehouse.current_run() == run


@pytest.mark.parametrize("existing", [False, True])
def test_only_the_worker_can_open_the_serving_lock(
    duckdb_warehouse: DuckdbWarehouse,
    existing: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    lock = warehouse.anfra_config / ".serve.lock"
    if existing:
        # What a volume from before holds: flock needs only a read-only descriptor.
        lock.touch(mode=0o644)
        lock.chmod(0o644)
    created: list[int] = []
    fchmod = os.fchmod

    def recording(descriptor: int, mode: int) -> None:
        created.append(stat.S_IMODE(os.fstat(descriptor).st_mode))
        fchmod(descriptor, mode)

    monkeypatch.setattr(os, "fchmod", recording)
    with warehouse.serving_lock():
        assert stat.S_IMODE(lock.stat().st_mode) == 0o600
    # A descriptor a step opens in the moment before the fchmod stays good for flock.
    assert created == [0o644 if existing else 0o600]


def test_a_missing_config_directory_is_a_refusal_not_a_traceback(
    tmp_path: Path,
) -> None:
    blocked = tmp_path / "read_only"
    blocked.mkdir(mode=0o555)
    try:
        with pytest.raises(WarehouseError) as caught:
            refuse_unsafe_serving_directory(blocked / "config")
    finally:
        blocked.chmod(0o755)
    refusal = json.loads(str(caught.value))
    assert refusal["code"] == "serving_directory_unsafe"
    assert refusal["value"] == "PermissionError"


def test_config_inside_marts_is_refused_though_uid_and_mode_are_right(
    tmp_path: Path,
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb",
        marts=marts,
        anfra_config=marts / "config",
    )
    with pytest.raises(WarehouseError, match="serving_directory_unsafe"):
        warehouse.check_serving()


def test_a_link_planted_at_the_old_stubs_in_config_is_ignored(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    warehouse.anfra_config.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (warehouse.anfra_config / ".unpublished").symlink_to(outside)
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as connection:
        assert connection.execute("from marts.fct_orders").fetchall() == []
    assert list(outside.iterdir()) == []


def identity(path: Path | str, *, dir_fd: int | None = None) -> tuple[int, int]:
    info = os.stat(path, dir_fd=dir_fd, follow_symlinks=False)
    return info.st_dev, info.st_ino


@pytest.mark.parametrize("operation", ["publish", "rollback"])
def test_all_the_manifest_names_is_durable_before_the_manifest_moves(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
) -> None:
    warehouse = duckdb_warehouse
    first, second = str(uuid4()), str(uuid4())
    # The lake holds only its latest state, so each generation is built and
    # published in turn. Only the operation under test is watched: what a
    # rollback or a publish names must be made durable by that very call.
    write_duckdb_run(warehouse, first, 0)
    warehouse.publish(first, export_models=(), manifest=PUBLISH_MANIFEST)
    write_duckdb_run(warehouse, second, 1)
    if operation == "rollback":
        warehouse.publish(second, export_models=(), manifest=PUBLISH_MANIFEST)
    target = first if operation == "rollback" else second
    run_folder = warehouse.marts / target
    synced: set[tuple[int, int]] = set()
    moved: list[str] = []
    sync, replace = os.fsync, os.replace

    def fsync(descriptor: int) -> None:
        info = os.fstat(descriptor)
        synced.add((info.st_dev, info.st_ino))
        sync(descriptor)

    def rename(
        source: Path | str, destination: Path | str, **kwargs: int | None
    ) -> None:
        name = os.path.basename(os.fspath(destination))
        if name == f"serve-{target}.duckdb":
            assert identity(source, dir_fd=kwargs.get("src_dir_fd")) in synced
            moved.append("catalog")
        if name == "data_sources.yml":
            required = [
                *generation_files(warehouse, target, "fct_orders"),
                run_folder / "fct_orders",
                run_folder / ".serve" / "serve.duckdb",
                run_folder / ".serve",
                run_folder / ".marts.json",
                run_folder / ".publication.json",
                run_folder,
                warehouse.marts,
                warehouse.anfra_config,
            ]
            assert identity(source, dir_fd=kwargs.get("src_dir_fd")) in synced
            if operation == "publish":
                required.append(warehouse.anfra_config / f"serve-{target}.duckdb")
            assert [p for p in required if identity(p) not in synced] == []
            moved.append("manifest")
        replace(source, destination, **kwargs)

    with monkeypatch.context() as fault:
        fault.setattr(os, "fsync", fsync)
        fault.setattr(os, "replace", rename)
        if operation == "publish":
            warehouse.publish(target, export_models=(), manifest=PUBLISH_MANIFEST)
        else:
            warehouse.rollback()
    assert warehouse.current_run() == target
    assert moved == (
        ["catalog", "manifest"] if operation == "publish" else ["manifest"]
    )


def test_the_empty_catalog_is_durable_before_the_manifest_names_it(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    manifest = orders_manifest(tmp_path / "dbt.json")
    catalog = warehouse.anfra_config / "serve-.unpublished.duckdb"
    synced: set[tuple[int, int]] = set()
    moved: list[str] = []
    sync, replace = os.fsync, os.replace

    def fsync(descriptor: int) -> None:
        info = os.fstat(descriptor)
        # A sync before the catalog entry exists makes no directory entry durable.
        if not stat.S_ISDIR(info.st_mode) or catalog.exists():
            synced.add((info.st_dev, info.st_ino))
        sync(descriptor)

    def rename(source: Path, destination: Path) -> None:
        if destination.name == "data_sources.yml":
            required = [catalog, warehouse.anfra_config]
            assert not (warehouse.anfra_config / ".unpublished").exists()
            assert [path for path in required if identity(path) not in synced] == []
            moved.append("manifest")
        replace(source, destination)

    monkeypatch.setattr(os, "fsync", fsync)
    monkeypatch.setattr(os, "replace", rename)
    warehouse.prepare_serving(manifest, warehouse.anfra_config)
    assert moved == ["manifest"]


@pytest.mark.parametrize("kind", ["fifo", "link"])
def test_publish_refuses_parquet_swapped_before_the_fsync(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    (parquet,) = Path(warehouse.lake.data_path).rglob("marts/fct_orders/*.parquet")
    moved = warehouse.marts.parent / "moved.parquet"
    # Swapped after the catalog that names it was read, as a step still running
    # could, and before publish places it in the generation.
    place = warehouse._place_files

    def swap_then_place(*args: Any) -> dict[str, list[str]]:
        parquet.rename(moved)
        if kind == "fifo":
            os.mkfifo(parquet)
        else:
            parquet.symlink_to(moved)
        return place(*args)

    monkeypatch.setattr(warehouse, "_place_files", swap_then_place)
    for exports in ((), ("model.acme.fct_orders",)):
        refused = finishes(
            lambda: warehouse.publish(
                run,
                export_models=exports,  # noqa: B023 - called before the next loop
                manifest=PUBLISH_MANIFEST,
            ),
            parquet,
        )
        assert isinstance(refused, WarehouseError), refused
        assert not (warehouse.anfra_config / "data_sources.yml").exists()
        assert not (warehouse.marts / run).exists()
        parquet.unlink()
        moved.rename(parquet)


# What DuckDB opens beside a database file, as the worker's uid. The last is a spill
# file in its temp folder: the name is fixed, so a step can plant it in advance.
BESIDE_THE_BUILD_FILE = (
    "",
    ".wal",
    ".wal.checkpoint",
    ".wal.recovery",
    ".tmp",
    ".tmp/duckdb_temp_storage_DEFAULT-0.tmp",
)
BUILD_FILE_CALLS = ("prune_read", "prune_write", "explain_model", "catalog")


def build_file_call(warehouse: DuckdbWarehouse, call: str) -> Callable[[], object]:
    def prune(*, write: bool) -> None:
        with warehouse.prune_session(write=write) as connection:
            connection.execute("select 1")

    def catalog() -> None:
        warehouse.source_tables(["shop"])

    return {
        "prune_read": lambda: prune(write=False),
        "prune_write": lambda: prune(write=True),
        "explain_model": lambda: warehouse.explain_model("select x from staging.b"),
        "catalog": catalog,
    }[call]


def built_and_published(warehouse: DuckdbWarehouse) -> bytes:
    warehouse.build_path.parent.mkdir()
    with duckdb.connect(str(warehouse.build_path)) as connection:
        connection.execute("create schema staging")
        connection.execute("create table staging.b as select 1 as x")
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    return (warehouse.anfra_config / "data_sources.yml").read_bytes()


def leave_a_write_ahead_log(warehouse: DuckdbWarehouse) -> None:
    """What a step can leave: a real WAL, from a DuckDB that never closed."""
    script = (
        "import duckdb, os, sys\n"
        "connection = duckdb.connect(sys.argv[1])\n"
        "connection.execute(\"set wal_autocheckpoint = '1TB'\")\n"
        "connection.execute('create table staging.planted as select 666 as x')\n"
        "os._exit(0)\n"
    )
    subprocess.run(
        [sys.executable, "-c", script, str(warehouse.build_path)], check=True
    )
    assert Path(f"{warehouse.build_path}.wal").stat().st_size > 0


@pytest.fixture(scope="module")
def published_root(
    tmp_path_factory: pytest.TempPathFactory, ducklake_extension_folder: str
) -> tuple[DuckdbWarehouse, bytes]:
    root = tmp_path_factory.mktemp("published-build")
    marts = root / "marts"
    marts.mkdir()
    warehouse = DuckdbWarehouse(build_path=root / "build/build.duckdb", marts=marts)
    with pytest.MonkeyPatch.context() as patch:
        # The function-scoped ducklake_extension fixture has not run yet here.
        patch.setenv("MB_DUCKDB_EXTENSION_DIR", ducklake_extension_folder)
        manifest = built_and_published(warehouse)
    shutil.copy2(warehouse.build_path, root / "clean.duckdb")
    shutil.copytree(root, root.with_name(root.name + "-saved"))
    return warehouse, manifest


@pytest.fixture
def copied_published_build(
    published_root: tuple[DuckdbWarehouse, bytes],
) -> tuple[DuckdbWarehouse, bytes]:
    warehouse, _ = published_root
    root = warehouse.marts.parent
    # Catalogs contain absolute paths, so restore to the original root per case.
    shutil.rmtree(root)
    shutil.copytree(root.with_name(root.name + "-saved"), root)
    return published_root


@pytest.fixture(scope="module", params=BESIDE_THE_BUILD_FILE)
def published_build(
    request: pytest.FixtureRequest, published_root: tuple[DuckdbWarehouse, bytes]
) -> tuple[DuckdbWarehouse, str, bytes]:
    warehouse, manifest = published_root
    root = warehouse.marts.parent
    shutil.rmtree(root)
    shutil.copytree(root.with_name(root.name + "-saved"), root)
    return warehouse, request.param, manifest


@pytest.mark.xdist_group("serving_trust")
@pytest.mark.parametrize("call", BUILD_FILE_CALLS)
@pytest.mark.parametrize("kind", ["link", "fifo"])
def test_what_a_step_plants_beside_the_build_file_cannot_change_serving_state(
    published_build: tuple[DuckdbWarehouse, str, bytes], kind: str, call: str
) -> None:
    warehouse, suffix, manifest = published_build
    shutil.copy2(warehouse.marts.parent / "clean.duckdb", warehouse.build_path)
    planted = Path(f"{warehouse.build_path}{suffix}")
    planted.parent.mkdir(exist_ok=True)
    planted.unlink(missing_ok=True)
    if kind == "fifo":
        os.mkfifo(planted)
    else:
        planted.symlink_to(warehouse.anfra_config / "data_sources.yml")
    try:
        refused = finishes(build_file_call(warehouse, call), planted)
        if not suffix.startswith(".tmp"):
            assert isinstance(refused, WarehouseError), refused
            assert str(refused).startswith("build_file_unsafe")
        else:
            assert refused is None, refused
        assert (warehouse.anfra_config / "data_sources.yml").read_bytes() == manifest
    finally:
        planted.unlink()


@pytest.mark.parametrize("call", BUILD_FILE_CALLS)
def test_a_link_at_the_build_files_temp_folder_cannot_change_serving_state(
    copied_published_build: tuple[DuckdbWarehouse, bytes], call: str
) -> None:
    warehouse, _ = copied_published_build
    before = sorted(path.name for path in warehouse.anfra_config.iterdir())
    Path(f"{warehouse.build_path}.tmp").symlink_to(warehouse.anfra_config)
    build_file_call(warehouse, call)()
    assert sorted(path.name for path in warehouse.anfra_config.iterdir()) == before


@pytest.mark.parametrize("call", BUILD_FILE_CALLS)
def test_a_link_hidden_in_a_temp_folder_cannot_change_serving_state(
    copied_published_build: tuple[DuckdbWarehouse, bytes], call: str
) -> None:
    warehouse, manifest = copied_published_build
    temporary = Path(f"{warehouse.build_path}.tmp")
    temporary.mkdir()
    (temporary / "duckdb_temp_storage_DEFAULT-0.tmp").symlink_to(
        warehouse.anfra_config / "data_sources.yml"
    )
    # The plant remains traversable without being listable. Native reads now use
    # the step identity. test_real_spill_cannot_write_worker_configuration proves
    # that an actual spill meets the kernel's permission refusal.
    temporary.chmod(0o100)
    try:
        build_file_call(warehouse, call)()
    finally:
        temporary.chmod(0o700)
    assert (warehouse.anfra_config / "data_sources.yml").read_bytes() == manifest


@pytest.mark.parametrize("call", BUILD_FILE_CALLS)
def test_regular_files_duckdb_left_beside_the_build_file_stop_nothing(
    copied_published_build: tuple[DuckdbWarehouse, bytes], call: str
) -> None:
    warehouse, _ = copied_published_build
    temporary = Path(f"{warehouse.build_path}.tmp")
    temporary.mkdir()
    (temporary / "duckdb_temp_storage_DEFAULT-0.tmp").write_bytes(b"from a killed run")
    leave_a_write_ahead_log(warehouse)
    build_file_call(warehouse, call)()


def test_the_child_replays_a_regular_wal_a_step_left_as_threat_model_b5_states(
    copied_published_build: tuple[DuckdbWarehouse, bytes],
) -> None:
    warehouse, _ = copied_published_build
    leave_a_write_ahead_log(warehouse)
    wal = Path(f"{warehouse.build_path}.wal")
    with warehouse.prune_session(write=False) as connection:
        assert connection.execute("from staging.planted").fetchall() == [(666,)]
    assert wal.exists()
    with warehouse.prune_session(write=True) as connection:
        assert connection.execute("from staging.planted").fetchall() == [(666,)]
    assert not wal.exists()
    with warehouse.prune_session(write=False) as connection:
        assert connection.execute("from staging.planted").fetchall() == [(666,)]


HOSTILE_PATHS = (
    "/etc/passwd?access_mode=read_only",
    "{marts}/hostile.duckdb?access_mode=read_only",
    "{config}/serve-../marts/hostile.duckdb?access_mode=read_only",
    "{config}/serve-not-a-run.duckdb?access_mode=read_only",
    "{config}/serve-{run}.duckdb",
    "{config}/serve-{run}.duckdb?access_mode=read_write",
    # anfra 0.25.1 turns community extensions off; a manifest that turns them
    # back on would let served SQL install shellfs (upgrade_0_25_1.md).
    "{config}/serve-{run}.duckdb?access_mode=read_only&allow_community_extensions=true",
    "{config}/serve-{run}.duckdb?allow_community_extensions=true&access_mode=read_only",
)


@pytest.mark.parametrize("hostile", HOSTILE_PATHS)
def test_a_hostile_protected_manifest_names_no_catalog(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, hostile: str
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    # A protected manifest is still parsed as data, never as catalog authority.
    manifest = warehouse.anfra_config / "data_sources.yml"
    path = hostile.format(marts=warehouse.marts, config=warehouse.anfra_config, run=run)
    manifest.write_text(
        yaml.safe_dump(
            {
                "data_sources": {
                    "serve": {"type": "duckdb", "connection": {"path": path}}
                }
            }
        )
    )
    before = manifest.read_bytes()
    # The run id is valid in the community-extension paths, so only the
    # suffix check may refuse them.
    refusal = (
        r"serving_manifest_unsupported"
        if "allow_community_extensions" in hostile
        else r"not a run id|serving_manifest_unsupported"
    )
    with pytest.raises(WarehouseError, match=refusal):
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
        )
    assert manifest.read_bytes() == before


@pytest.mark.parametrize("kind", ["symlink", "hardlink", "group_writable", "owner"])
def test_a_manifest_the_worker_did_not_write_is_refused(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    manifest = warehouse.anfra_config / "data_sources.yml"
    if kind == "owner":
        monkeypatch.setattr(os, "geteuid", lambda: os.getuid() + 1)
        with pytest.raises(WarehouseError, match="unsafe serving file"):
            warehouse._trusted_file(manifest)
        return
    if kind == "group_writable":
        manifest.chmod(0o664)
    elif kind == "hardlink":
        os.link(manifest, warehouse.marts / "second_name.yml")
    else:
        moved = warehouse.marts / "moved.yml"
        manifest.rename(moved)
        manifest.symlink_to(moved)
    with pytest.raises(WarehouseError, match="unsafe serving file"):
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
        )


@pytest.mark.parametrize("top_level", ["regular", "symlink"])
def test_an_unsafe_old_volume_is_refused_without_adopting_its_plants(
    tmp_path: Path, top_level: str
) -> None:
    mount = tmp_path / "volume"
    (mount / "nested" / "deeper").mkdir(parents=True)
    (mount / "nested" / "data_sources.yml").write_text("planted")
    (mount / "nested" / "deeper" / "data_sources.yml").write_text("planted")
    (mount / "serve-planted.duckdb").write_text("planted")
    if top_level == "regular":
        (mount / "data_sources.yml").write_text("kept")
    else:
        (mount / "data_sources.yml").symlink_to(tmp_path / "elsewhere")
    mount.chmod(0o777)
    before = sorted(str(path.relative_to(mount)) for path in mount.rglob("*"))
    with pytest.raises(WarehouseError, match="serving_directory_unsafe") as refused:
        refuse_unsafe_serving_directory(mount)
    assert "fresh worker-owned config volume" in str(refused.value)
    assert sorted(str(path.relative_to(mount)) for path in mount.rglob("*")) == before
    assert (mount / "serve-planted.duckdb").read_text() == "planted"
    assert (mount / "nested/data_sources.yml").read_text() == "planted"
    assert (mount / "nested/deeper/data_sources.yml").read_text() == "planted"
    if top_level == "regular":
        assert (mount / "data_sources.yml").read_text() == "kept"
    else:
        assert (mount / "data_sources.yml").is_symlink()

    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb",
        marts=mount,
        anfra_config=tmp_path / "private_config",
    )
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as connection:
        assert (
            connection.execute("select net_sales from marts.fct_orders").fetchall()
            == []
        )
    assert sorted(str(path.relative_to(mount)) for path in mount.rglob("*")) == before


def test_the_unsafe_volume_refusal_and_operations_doc_give_the_same_recovery() -> None:
    document = next(
        parent / "docs/operations/serving-state.md"
        for parent in Path(__file__).parents
        if (parent / "docs/operations/serving-state.md").exists()
    )
    suggestion = json.loads(serving_directory_refusal("measured"))["suggestion"]
    assert "fresh worker-owned config volume" in suggestion
    assert "sudo " not in suggestion
    assert "fresh worker-owned config volume" in document.read_text()


def test_a_dangling_manifest_link_is_refused_without_replacing_it(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    warehouse = duckdb_warehouse
    warehouse.anfra_config.mkdir()
    manifest = warehouse.anfra_config / "data_sources.yml"
    manifest.symlink_to(tmp_path / "missing.yml")
    with pytest.raises(WarehouseError, match="unsafe serving file"):
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
        )
    assert manifest.is_symlink()
    assert not manifest.exists()


@pytest.mark.parametrize("published", [False, True])
def test_serving_uses_no_current_link(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, published: bool
) -> None:
    warehouse = duckdb_warehouse
    if published:
        run = str(uuid4())
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    else:
        warehouse.prepare_serving(
            orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
        )
    assert not os.path.lexists(warehouse.anfra_config / "current")
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as connection:
        assert connection.execute(
            "select net_sales from marts.fct_orders"
        ).fetchall() == ([(7,)] if published else [])


@pytest.mark.parametrize("kind", ["parquet", "fifo"])
def test_unpublished_explain_refuses_step_files_without_opening_them(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "dbt.json"), warehouse.anfra_config
    )
    assert not (warehouse.anfra_config / ".unpublished").exists()
    planted = warehouse.marts / "planted.parquet"
    if kind == "fifo":
        os.mkfifo(planted)
    else:
        with duckdb.connect() as connection:
            connection.sql("select 666 as secret").write_parquet(str(planted))
    monkeypatch.chdir(tmp_path)
    refused = finishes(
        lambda: warehouse.explain(
            "select * from read_parquet('marts/planted.parquet')"
        ),
        planted,
    )
    assert isinstance(refused, WarehouseError), refused
    assert str(refused) == "diagnostics_failed"
    assert (
        "EMPTY_RESULT"
        in warehouse.explain("select net_sales from marts.fct_orders").plan
    )
    planted.unlink()
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    assert (
        "SEQ_SCAN" in warehouse.explain("select net_sales from marts.fct_orders").plan
    )
    # The views, which answer when a run's tables do not match their record.
    forget_tables(warehouse)
    assert (
        "READ_PARQUET"
        in warehouse.explain("select net_sales from marts.fct_orders").plan
    )


@pytest.mark.parametrize(
    ("run", "nonce"),
    [
        ("not-a-run", "valid"),
        ("../escape", "valid"),
        ("valid", "not-a-nonce"),
        ("valid", "../escape"),
        ("valid", "extra.parts"),
        (".unpublished", "not-a-nonce"),
    ],
)
def test_unpublished_fallback_manifest_names_validate_both_run_and_nonce(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path, run: str, nonce: str
) -> None:
    warehouse = duckdb_warehouse
    warehouse.prepare_serving(
        orders_manifest(tmp_path / "manifest.json"), warehouse.anfra_config
    )
    run = str(uuid4()) if run == "valid" else run
    nonce = str(uuid4()) if nonce == "valid" else nonce
    path = warehouse.anfra_config / "data_sources.yml"
    document = yaml.safe_load(path.read_text())
    document["data_sources"]["serve"]["connection"]["path"] = (
        str(warehouse.anfra_config / f"serve-empty-{run}.{nonce}.duckdb")
        + "?access_mode=read_only"
    )
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(WarehouseError) as refused:
        warehouse.current_run()
    assert json.loads(str(refused.value))["code"] == "serving_manifest_unsupported"


@pytest.mark.parametrize("name", ["MARTS_URI", "ANFRA_CONFIG_URI"])
@pytest.mark.parametrize(
    "uri",
    [
        "",
        "file://",
        "file://[x/data",
        "file:///%00",
        "s3:///data",
        "file://host/data",
        "file:///data?q",
        "file:///data#f",
        "file:relative",
        "file:///data/%2e%2e/config",
    ],
)
def test_configured_serving_uris_refuse_malformed_input(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, uri: str
) -> None:
    config = tmp_path / "config"
    monkeypatch.setenv("ANFRA_CONFIG_URI", config.as_uri())
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv(name, uri.replace("/data", str(tmp_path / "untrusted")))
    with pytest.raises(ServingDirectoryError) as refused:
        refuse_unsafe_configured_serving_directory()
    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "local_uri_invalid"
    assert refusal["field"] == name
    assert refusal["suggestion"]
    assert not config.exists()
    with pytest.raises(ServingDirectoryError) as diagnostic:
        local_file_uri(name)
    assert json.loads(str(diagnostic.value)) == refusal
    with pytest.raises(ServingDirectoryError) as factory:
        warehouses.load_warehouse(WarehouseConfig("duckdb", {}))
    assert json.loads(str(factory.value)) == refusal


@pytest.mark.parametrize(
    ("name", "uri", "rule"),
    [
        ("MARTS_URI", None, "unset"),
        ("MARTS_URI", "s3://bucket/marts", "scheme"),
        ("MARTS_URI", "file://host/marts", "host"),
        ("MARTS_URI", "file://user:secret@host/x", "host"),
        ("MARTS_URI", "file://[x/marts", "host"),
        ("MARTS_URI", "file:///marts?x", "query"),
        ("MARTS_URI", "file:///marts#x", "fragment"),
        ("MARTS_URI", "file:relative", "relative"),
        ("MARTS_URI", "file:///%00", "nul"),
        ("MARTS_URI", "file:///marts/%2e%2e/config", "parent"),
        ("MARTS_URI", "file:///marts\n/config", "control"),
    ],
)
def test_local_uri_refusal_names_the_failed_rule_without_echoing_input(
    monkeypatch: pytest.MonkeyPatch, name: str, uri: str | None, rule: str
) -> None:
    if uri is None:
        monkeypatch.delenv(name, raising=False)
    else:
        monkeypatch.setenv(name, uri)

    with pytest.raises(ServingDirectoryError) as refused:
        local_file_uri(name)

    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "local_uri_invalid"
    assert refusal["field"] == name
    assert refusal["value"] == rule
    assert uri is None or uri not in str(refused.value)
    assert "secret" not in str(refused.value)


@pytest.mark.parametrize("kind", ["relative", "parent", "nul"])
def test_serving_path_is_refused_before_creating_any_parent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    monkeypatch.chdir(tmp_path)
    path = {
        "relative": Path("relative/config"),
        "parent": marts / "x/../../config",
        "nul": tmp_path / "\0",
    }[kind]
    with pytest.raises(ServingDirectoryError, match="serving_directory_unsafe"):
        refuse_unsafe_serving_directory(path, marts=marts)
    assert list(marts.iterdir()) == []


@pytest.mark.parametrize(
    "content",
    [
        "not json",
        "[]",
        '{"run": null}',
        '{"run": "bad"}',
        '{"run": NaN}',
        '{"run": 1e999}',
        "",
    ],
)
def test_prune_refuses_unreadable_retirement_state_without_removing_runs(
    duckdb_warehouse: DuckdbWarehouse, content: str
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    run = warehouse.marts / str(uuid4())
    run.mkdir()
    retired = warehouse.anfra_config / "retired.json"
    replace_file(retired, content, mode=0o640)
    if not content:
        retired.chmod(0)
    with pytest.raises(WarehouseError, match="serving_retirement_unreadable"):
        warehouse.prune_published()
    assert run.is_dir()


def test_prune_refuses_a_broken_retirement_link(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    run = warehouse.marts / str(uuid4())
    run.mkdir()
    (warehouse.anfra_config / "retired.json").symlink_to("missing.json")
    with pytest.raises(WarehouseError) as refused:
        warehouse.prune_published()
    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["field"] == "retired.json"
    assert refusal["value"] == "type"
    info = (warehouse.anfra_config / "retired.json").lstat()
    retry_at = (
        datetime.fromtimestamp(
            math.ceil(info.st_ctime + duckdb_module.READER_GRACE_SECONDS), UTC
        )
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )
    assert refusal["rule"] == "retired.json must be a regular file."
    assert refusal["suggestion"] == (
        f"As uid 1001, replace retired.json with {{}} at mode 0640 after {retry_at}"
    )
    assert run.is_dir()


def test_prepare_serving_locks_a_different_output_folder(
    duckdb_warehouse: DuckdbWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warehouse = duckdb_warehouse
    source = warehouse.anfra_config
    destination = tmp_path / "output" / "config"
    acquired: list[Path] = []
    original_lock = warehouse.serving_lock

    @contextmanager
    def record_lock() -> Iterable[None]:
        acquired.append(warehouse.anfra_config)
        with original_lock():
            yield

    monkeypatch.setattr(warehouse, "serving_lock", record_lock)
    warehouse.prepare_serving(orders_manifest(tmp_path / "dbt.json"), destination)

    assert acquired == [source, destination]


def test_oversized_retirement_history_has_a_size_refusal(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    retired = warehouse.anfra_config / "retired.json"
    retired.touch(mode=0o640)
    retired.chmod(0o640)
    with retired.open("r+b") as history:
        history.truncate(MAX_BYTES + 1)
    info = retired.stat()

    with pytest.raises(WarehouseError) as refused:
        warehouse._retired()

    refusal = json.loads(str(refused.value))
    retry_at = (
        datetime.fromtimestamp(
            math.ceil(info.st_ctime + duckdb_module.READER_GRACE_SECONDS), UTC
        )
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["value"] == "size"
    assert refusal["rule"] == "retired.json must be no larger than 32 MiB."
    assert refusal["suggestion"] == (
        f"As uid 1001, replace retired.json with {{}} at mode 0640 after {retry_at}"
    )


def test_prune_keeps_a_young_run_when_history_mtime_is_backdated(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    published = str(uuid4())
    write_duckdb_run(warehouse, published, 1)
    warehouse.publish(published, export_models=(), manifest=PUBLISH_MANIFEST)
    retired = warehouse.anfra_config / "retired.json"
    replace_file(retired, "not json", mode=0o640)
    old_mtime = retired.stat().st_ctime - duckdb_module.READER_GRACE_SECONDS - 10
    os.utime(retired, (old_mtime, old_mtime))
    young_run = warehouse.marts / str(uuid4())
    young_run.mkdir()
    repaired_at = old_mtime + duckdb_module.READER_GRACE_SECONDS + 1
    prune_at = young_run.stat().st_ctime
    clock = iter((repaired_at, prune_at))
    monkeypatch.setattr(duckdb_module.time, "time", lambda: next(clock))

    with pytest.raises(WarehouseError) as refused:
        warehouse.prune_published()

    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["value"] == "parse"
    assert young_run.is_dir()


def test_prune_repairs_stale_garbled_history_without_removing_a_young_run(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    retired = warehouse.anfra_config / "retired.json"
    replace_file(retired, "not json", mode=0o640)
    young_run = warehouse.marts / str(uuid4())
    young_run.mkdir()
    stale_at = retired.stat().st_ctime + duckdb_module.READER_GRACE_SECONDS + 1
    clock = iter((stale_at, young_run.stat().st_ctime))
    monkeypatch.setattr(duckdb_module.time, "time", lambda: next(clock))

    warehouse.prune_published()

    assert young_run.is_dir()
    assert "serving_retirement_repaired" in caplog.text


@pytest.mark.parametrize(("failure", "value"), [("links", "links"), ("mode", "mode")])
def test_stale_retirement_file_keeps_refusing_untrusted_metadata(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
    value: str,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    retired = warehouse.anfra_config / "retired.json"
    replace_file(retired, "not json", mode=0o640)
    if failure == "links":
        os.link(retired, retired.with_name("retired-copy.json"))
    else:
        retired.chmod(0o660)
    info = retired.stat()
    monkeypatch.setattr(
        duckdb_module.time,
        "time",
        lambda: info.st_ctime + duckdb_module.READER_GRACE_SECONDS + 1,
    )

    with pytest.raises(WarehouseError) as refused:
        warehouse.prune_published()

    refusal = json.loads(str(refused.value))
    retry_at = (
        datetime.fromtimestamp(
            math.ceil(info.st_ctime + duckdb_module.READER_GRACE_SECONDS), UTC
        )
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["value"] == value
    assert (
        refusal["rule"]
        == {
            "links": "retired.json must have exactly one hard link.",
            "mode": "retired.json must have mode 0640.",
        }[value]
    )
    assert refusal["suggestion"] == (
        f"As uid 1001, replace retired.json with {{}} at mode 0640 after {retry_at}"
    )


def test_stale_retirement_file_does_not_trust_an_old_mtime(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    retired = warehouse.anfra_config / "retired.json"
    replace_file(retired, "not json", mode=0o640)
    old_mtime = retired.stat().st_ctime - duckdb_module.READER_GRACE_SECONDS - 10
    os.utime(retired, (old_mtime, old_mtime))
    monkeypatch.setattr(
        duckdb_module.time,
        "time",
        lambda: old_mtime + duckdb_module.READER_GRACE_SECONDS + 1,
    )

    with pytest.raises(WarehouseError) as refused:
        warehouse.prune_published()

    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["value"] == "parse"
    assert retired.read_text() == "not json"


@pytest.mark.parametrize(
    ("mode", "rule", "suggestion"),
    [
        (0o640, "parse", "retry after Unix timestamp 253402301100.000000 UTC"),
        (
            0o660,
            "mode",
            "As uid 1001, replace retired.json with {} at mode 0640 after "
            "Unix timestamp 253402301100.000000 UTC",
        ),
    ],
)
def test_overflowing_retirement_deadline_returns_a_coded_refusal(
    duckdb_warehouse: DuckdbWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    mode: int,
    rule: str,
    suggestion: str,
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    retired = warehouse.anfra_config / "retired.json"
    replace_file(retired, "not json", mode=mode)
    lstat = Path.lstat

    def future_stat(path: Path) -> os.stat_result:
        info = lstat(path)
        if path == retired:
            return os.stat_result((*info[:8], 253402300800, 253402300800))
        return info

    class OverflowingDatetime:
        @staticmethod
        def fromtimestamp(timestamp: float, timezone: object) -> datetime:
            assert timestamp == 253402301100
            assert timezone == UTC
            raise OverflowError("date is outside the platform range")

    monkeypatch.setattr(Path, "lstat", future_stat)
    monkeypatch.setattr(duckdb_module, "datetime", OverflowingDatetime)

    with pytest.raises(ServingRefusalError) as refused:
        warehouse.prune_published()

    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["field"] == "retired.json"
    assert refusal["value"] == rule
    assert refusal["suggestion"] == suggestion
    assert retired.read_text() == "not json"


def test_clamped_retirement_mtime_returns_the_exact_iso_deadline(
    duckdb_warehouse: DuckdbWarehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = duckdb_warehouse
    warehouse.check_serving()
    retired = warehouse.anfra_config / "retired.json"
    replace_file(retired, "not json", mode=0o640)
    # APFS clamps year 10000 to this representable time; pin it on other filesystems.
    os.utime(retired, (9223372036.854775, 9223372036.854775))
    info = retired.stat()
    monkeypatch.setattr(duckdb_module.time, "time", lambda: info.st_ctime + 1)

    with pytest.raises(ServingRefusalError) as refused:
        warehouse.prune_published()

    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "serving_retirement_unreadable"
    assert refusal["field"] == "retired.json"
    assert refusal["value"] == "parse"
    assert refusal["suggestion"] == "retry after 2262-04-11T23:52:17Z"
    assert retired.read_text() == "not json"
