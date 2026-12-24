"""Container-side fixture for the real anfra serving tests."""

import errno
import fcntl
import hashlib
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from functools import partial
from pathlib import Path
from typing import Any
from uuid import uuid4

import duckdb
import yaml

from metrics_book_runner.identity import child_command, lane_command
from metrics_book_runner.store_permissions import root_acl_bytes
from metrics_book_runner.warehouses import (
    WarehouseError,
    lake,
    lake_generation,
    raw_copies,
    replace_file,
    serve_tables,
    write_data_sources,
)
from metrics_book_runner.warehouses import duckdb as warehouse_module
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

ROOT = Path("/store")
CONFIG = Path("/data/anfra_config")
WAREHOUSE = DuckdbWarehouse(
    build_path=ROOT / "build/build.duckdb",
    marts=ROOT / "marts",
    anfra_config=CONFIG,
)
# The lake sits in its own folder on the build store, never under the marts.
LAKE_FOLDER = ROOT / "build/lake"
# Each build is a real DuckLake build: lake_prepare restores the served
# generation's catalog, a uid 1000 child replaces these marts the way dbt does,
# and lake_maintain compacts. `kept` is never rebuilt after the first build, so
# publish links its sealed inode into later generations; `synced` is a mart a
# sync reads, so every generation gets its own copy (spec D11).
KEPT = {"kept": "select 5::integer as k", "synced": "select 1::integer as id"}
SHAPES: dict[str, dict[str, str]] = {
    "run0": {
        "m1": "select 7::integer as v from range(400000)",
        "m2": "select 21::integer as v",
        "changed": "select 7::integer as old_column",
        **KEPT,
    },
    "run1": {
        "m1": "select 11::integer as v from range(600000)",
        "m2": "select 33::integer as v",
        "changed": "select 11::integer as new_column",
        "added": "select 11::integer as v",
    },
}
SHAPES["all"] = {**SHAPES["run1"], **KEPT}
RUN0_MARTS = tuple(sorted(SHAPES["run0"]))
RUN1_MARTS = tuple(sorted({*SHAPES["run0"], *SHAPES["run1"]}))
SYNCED = ("model.acme.synced",)
STEP_SECONDS = 300


def manifest(names: Sequence[str]) -> dict[str, object]:
    nodes: dict[str, object] = {}
    for name in sorted(names):
        config: dict[str, object] = {"materialized": "table"}
        if name == "synced":
            config["contract"] = {"enforced": True}
        nodes[f"model.acme.{name}"] = {
            "resource_type": "model",
            "package_name": "acme",
            "alias": name,
            "fqn": ["acme", "marts", name],
            "config": config,
        }
    if "synced" in names:
        for kind in ("unique", "not_null"):
            nodes[f"test.acme.{kind}_synced_id"] = {
                "resource_type": "test",
                "package_name": "acme",
                "test_metadata": {"name": kind, "kwargs": {"column_name": "id"}},
                "depends_on": {"nodes": ["model.acme.synced"]},
            }
    return {"metadata": {"project_name": "acme"}, "nodes": nodes}


def run_marts(run: str) -> tuple[str, ...]:
    """A sealed generation's own mart list, so a republish states the same
    manifest; a run not yet published is a run1 build."""
    marker = ROOT / "marts" / run / lake_generation.MARTS_FILE
    if marker.exists():
        return tuple(json.loads(marker.read_text()))
    return RUN1_MARTS


def publish(run: str, names: Sequence[str] | None = None) -> None:
    WAREHOUSE.publish(
        run,
        export_models=SYNCED,
        manifest=manifest(run_marts(run) if names is None else names),
    )


class Step:
    """The jobs context's run_watched_step: the lake step runs as uid 1000. Its app
    database knows no run that a cloud warehouse built."""

    @property
    def connection(self) -> "Step":
        return self

    def execute(self, sql: str, _: Mapping[str, object]) -> "Step":
        assert sql == raw_copies.OUTDATED
        return self

    def fetchone(self) -> None:
        return None

    def run_watched_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        *,
        timeout_seconds: float | None = None,
        watch: Callable[[], None] | None = None,
        secrets: Sequence[str] = (),
        pass_fds: Sequence[int] = (),
    ) -> None:
        process = subprocess.Popen(
            child_command(list(argv)),
            env=dict(env or {}) | {"PATH": "/usr/bin:/bin"},
            pass_fds=tuple(pass_fds),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        deadline = time.monotonic() + (timeout_seconds or STEP_SECONDS)
        try:
            while process.poll() is None:
                if watch is not None:
                    watch()
                assert time.monotonic() < deadline, name
                time.sleep(0.02)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
        assert process.stdout is not None
        output = process.stdout.read().decode()
        process.stdout.close()
        assert process.returncode == 0, f"{name}: {output}"

    run_step = run_watched_step


def build(shape: str) -> None:
    """One real lake build of a shape, its steps at uid 1000."""
    assert os.geteuid() == 1001
    assert WAREHOUSE.lake.folder == LAKE_FOLDER, WAREHOUSE.lake.folder
    WAREHOUSE.prepare_lake(Step())  # type: ignore[arg-type]
    subprocess.run(
        child_command(
            [
                sys.executable,
                __file__,
                "lake_writes",
                shape,
                lake.extension_directory(),
            ]
        ),
        check=True,
        timeout=STEP_SECONDS,
    )
    WAREHOUSE.maintain_lake(Step())  # type: ignore[arg-type]


def lake_data_files() -> list[Path]:
    return sorted(LAKE_FOLDER.rglob("*.parquet"))


def generation_files(run: str, mart: str) -> list[Path]:
    return sorted((ROOT / "marts" / run / mart).glob("*.parquet"))


def sealed_state(generation: Path) -> dict[str, tuple[int, ...]]:
    """What a step can see of a sealed generation without reading the catalog."""
    state: dict[str, tuple[int, ...]] = {}
    for path in sorted([generation, *generation.rglob("*")]):
        info = os.lstat(path)
        state[str(path)] = (
            info.st_mode,
            info.st_uid,
            info.st_gid,
            info.st_size,
            info.st_ino,
            info.st_nlink,
            info.st_mtime_ns,
            info.st_ctime_ns,
        )
    return state


def check_generations(waiting_run: str | None = None) -> dict[str, int]:
    """Every sealed generation as D5 and D11 state it: folders sealed to the
    worker, served files the worker's PARQUET_MODE inodes named by the record, a
    sync-read mart's copies alone (nlink 1), any other file shared by at most
    the generations whose record names its lake path, and the tables anfra reads
    one worker file alone in its folder, with the record's size and digest."""
    assert os.geteuid() == 1001
    root = ROOT / "marts"
    generations: list[tuple[Path, dict[str, Any]]] = []
    naming: dict[str, int] = {}
    for directory in sorted(root.iterdir()):
        if directory.name.startswith(".") or directory.is_symlink():
            continue
        if not directory.is_dir():
            continue
        record = json.loads((directory / lake_generation.RECORD_FILE).read_text())
        generations.append((directory, record))
        for path in {
            item["path"] for files in record["files"].values() for item in files
        }:
            naming[path] = naming.get(path, 0) + 1
    linked = 0
    for directory, record in generations:
        info = os.lstat(directory)
        assert stat.S_ISDIR(info.st_mode), directory
        assert (info.st_uid, stat.S_IMODE(info.st_mode)) == (
            1001,
            warehouse_module.GENERATION_MODE,
        ), directory
        catalog = os.lstat(directory / lake_generation.CATALOG_COPY)
        assert stat.S_ISREG(catalog.st_mode), directory
        assert (catalog.st_uid, stat.S_IMODE(catalog.st_mode), catalog.st_nlink) == (
            1001,
            lake_generation.CATALOG_MODE,
            1,
        ), directory
        expected = {lake_generation.CATALOG_COPY, *record["files"]}
        expected |= {lake_generation.MARTS_FILE, lake_generation.RECORD_FILE}
        expected |= {lake_generation.EMPTY_FILE}
        # Only the run the caller names, served from its views, lacks tables.
        waiting = directory.name == waiting_run
        if not waiting:
            expected.add(serve_tables.FOLDER)
        later = directory / serve_tables.LATER_FILE
        if later.exists():
            expected.add(serve_tables.LATER_FILE)
            info = os.lstat(later)
            assert (info.st_uid, stat.S_IMODE(info.st_mode)) == (1001, 0o644), later
        assert set(os.listdir(directory)) == expected, directory
        if not waiting:
            tables = serve_tables.path_of(root, directory.name)
            info = os.lstat(tables.parent)
            assert stat.S_ISDIR(info.st_mode), tables
            assert (info.st_uid, stat.S_IMODE(info.st_mode)) == (
                1001,
                warehouse_module.GENERATION_MODE,
            ), tables
            assert os.listdir(tables.parent) == [tables.name], tables
            info = os.lstat(tables)
            assert stat.S_ISREG(info.st_mode), tables
            assert (info.st_uid, stat.S_IMODE(info.st_mode), info.st_nlink) == (
                1001,
                warehouse_module.PARQUET_MODE,
                1,
            ), tables
            measured = json.loads(later.read_text()) if later.exists() else record
            assert measured[serve_tables.RECORD_KEY] == {
                "size": info.st_size,
                "sha256": hashlib.sha256(tables.read_bytes()).hexdigest(),
            }, tables
        for mart, files in record["files"].items():
            folder = directory / mart
            info = os.lstat(folder)
            assert stat.S_ISDIR(info.st_mode), folder
            assert (info.st_uid, stat.S_IMODE(info.st_mode)) == (
                1001,
                warehouse_module.GENERATION_MODE,
            ), folder
            assert sorted(os.listdir(folder)) == sorted(
                item["file"] for item in files
            ), folder
            for item in files:
                path = folder / item["file"]
                info = os.lstat(path)
                assert stat.S_ISREG(info.st_mode), path
                assert info.st_uid == 1001, path
                assert stat.S_IMODE(info.st_mode) == warehouse_module.PARQUET_MODE
                assert info.st_size == item["size"], path
                if item["sha256"]:
                    assert mart == "synced", path
                    assert info.st_nlink == 1, (path, info.st_nlink)
                else:
                    assert 1 <= info.st_nlink <= naming[item["path"]], (
                        path,
                        info.st_nlink,
                        naming[item["path"]],
                    )
                    linked += info.st_nlink > 1
            if mart == "synced":
                assert all(item["sha256"] for item in files), folder
    return {"generations": len(generations), "linked": linked}


def dbt_manifest() -> Path:
    path = ROOT / "build/unpublished_manifest.json"
    path.write_text(
        json.dumps(
            {
                "metadata": {"project_name": "acme"},
                "nodes": {
                    f"model.acme.{name}": {
                        "resource_type": "model",
                        "package_name": "acme",
                        "alias": name,
                        "fqn": ["acme", "marts", name],
                        "config": {"materialized": "table"},
                        "columns": {"v": {"name": "v", "data_type": "integer"}},
                    }
                    for name in ("m1", "m2")
                },
            }
        )
    )
    return path


def served_catalog() -> str:
    document = yaml.safe_load((CONFIG / "data_sources.yml").read_text())
    return str(document["data_sources"]["serve"]["connection"]["path"].split("?")[0])


def remove_beside_build() -> None:
    temporary = Path(f"{WAREHOUSE.build_path}.tmp")
    if temporary.is_dir() and not temporary.is_symlink():
        shutil.rmtree(temporary)
    for suffix in (".wal", ".wal.checkpoint", ".wal.recovery", ".tmp"):
        Path(f"{WAREHOUSE.build_path}{suffix}").unlink(missing_ok=True)


def build_file_calls() -> dict[str, Callable[[], object]]:
    def prune(*, write: bool) -> None:
        with WAREHOUSE.prune_session(write=write) as connection:
            connection.execute(
                "drop table if exists staging.a" if write else "select 1"
            )

    def catalog() -> None:
        WAREHOUSE.source_tables(["shop"])

    return {
        "prune_session(write=False)": lambda: prune(write=False),
        "prune_session(write=True)": lambda: prune(write=True),
        "explain_model": lambda: WAREHOUSE.explain_model("select x from staging.b"),
        "source_tables in the child": catalog,
    }


def refusal_within(call: str, *, seconds: int) -> str:
    """Opening a FIFO blocks in C, so a stuck call fails from outside its thread."""
    outcome: list[str] = []

    def attempt() -> None:
        try:
            build_file_calls()[call]()
        except WarehouseError as error:
            outcome.append(str(error))
        else:
            outcome.append("no refusal")

    thread = threading.Thread(target=attempt, daemon=True)
    thread.start()
    thread.join(seconds)
    if thread.is_alive():
        print(f"{call} hung past {seconds} s", file=sys.stderr, flush=True)
        os._exit(1)
    return outcome[0]


def worker_refuses_beside_build(suffix: str) -> None:
    assert os.geteuid() == 1001
    before = {
        path.name: path.read_bytes() for path in CONFIG.iterdir() if path.is_file()
    }
    for call in build_file_calls():
        refused = refusal_within(call, seconds=15)
        if suffix.startswith(".tmp"):
            assert refused == "no refusal", f"{call}: {refused}"
        else:
            assert refused.startswith("build_file_unsafe"), f"{call}: {refused}"
    assert before == {
        path.name: path.read_bytes() for path in CONFIG.iterdir() if path.is_file()
    }


def worker_replays_the_wal() -> None:
    assert os.geteuid() == 1001
    wal = Path(f"{WAREHOUSE.build_path}.wal")
    assert wal.stat().st_uid == 1000
    with WAREHOUSE.prune_session(write=False) as connection:
        assert connection.execute("from staging.planted").fetchall() == [(666,)]
    assert wal.exists()
    with WAREHOUSE.prune_session(write=True) as connection:
        assert connection.execute("from staging.planted").fetchall() == [(666,)]
    assert not wal.exists()


def main() -> None:
    operation, *runs = sys.argv[1:]
    os.umask(0o002)
    if "SERVING_TEST_GRACE" in os.environ:
        warehouse_module.READER_GRACE_SECONDS = int(os.environ["SERVING_TEST_GRACE"])
    if operation == "bounded_manifest_refusal":
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / "config"
            config.mkdir()
            config.chmod(0o755)
            if runs[0] == "alias_bomb":
                lines = ["a0: &a0 [x]"]
                for level in range(1, 10):
                    lines.append(
                        f"a{level}: &a{level} ["
                        + ", ".join([f"*a{level - 1}"] * 9)
                        + "]"
                    )
                payload = (
                    "\n".join(lines)
                    + "\ndata_sources:\n  serve:\n    connection:\n      path: *a9\n"
                )
                expected = "list"
            else:
                payload = (
                    "data_sources:\n  serve:\n    connection:\n      path: "
                    + "x" * (2 * 1024 * 1024)
                    + "\n"
                )
                expected = "x" * 256
            (config / "data_sources.yml").write_text(payload)
            (config / "data_sources.yml").chmod(0o644)
            warehouse = DuckdbWarehouse(
                build_path=root / "build.duckdb",
                marts=root / "marts",
                anfra_config=config,
            )
            try:
                warehouse.current_run()
            except WarehouseError as error:
                text = str(error)
                assert len(text.encode()) < 1024
                refusal = json.loads(text)
                assert refusal["code"] == "serving_manifest_unsupported"
                assert refusal["value"] == expected
                print(len(text.encode()))
            else:
                raise AssertionError("hostile manifest was accepted")
    elif operation == "init":
        assert os.geteuid() == 1001
        # Startup hands the marts root to the worker before any step exists.
        marts = (ROOT / "marts").stat()
        assert (marts.st_uid, marts.st_gid, stat.S_IMODE(marts.st_mode)) == (
            1001,
            1000,
            0o2750,
        ), (
            f"marts root: uid={marts.st_uid} gid={marts.st_gid} "
            f"mode={stat.S_IMODE(marts.st_mode):04o}"
        )
        assert CONFIG.stat().st_uid == 1001
        assert (CONFIG.stat().st_gid, CONFIG.stat().st_mode & 0o7777) == (1000, 0o750)
        (ROOT / "config/replacement.yml").write_text("corrupt")
        WAREHOUSE.prepare_serving(dbt_manifest(), CONFIG)
        for run in runs:
            # A build has no per-run marts folder any more: dbt writes the lake.
            assert WAREHOUSE.dbt_environment(run) == {}
            assert not (ROOT / "marts" / run).exists()
        # The lake may never equal, hold or sit inside the marts.
        for inside in ("file:///store/marts/lake", "file:///store/marts"):
            os.environ["LAKE_URI"] = inside
            try:
                DuckdbWarehouse(
                    build_path=ROOT / "build/build.duckdb",
                    marts=ROOT / "marts",
                    anfra_config=CONFIG,
                )
            except WarehouseError as error:
                assert lake.LOCATION_REFUSED in str(error), str(error)
            else:
                raise AssertionError(f"lake accepted inside the marts: {inside}")
        os.environ["LAKE_URI"] = LAKE_FOLDER.as_uri()
        build("run0")
        served = {path: path.stat() for path in lake_data_files()}
        # The lake's files are the step's own, and outside the marts.
        assert served and all(info.st_uid == 1000 for info in served.values())
        assert not any(
            path.resolve().is_relative_to(ROOT / "marts") for path in served
        ), served
        publish(runs[0], RUN0_MARTS)
        lake_inodes = {(info.st_dev, info.st_ino) for info in served.values()}
        for name in RUN0_MARTS:
            files = generation_files(runs[0], name)
            assert files, name
            for path in files:
                info = path.stat()
                assert info.st_uid == 1001, path
                assert stat.S_IMODE(info.st_mode) == warehouse_module.PARQUET_MODE
                # The first generation shares no inode, not even with the lake.
                assert info.st_nlink == 1, path
                assert (info.st_dev, info.st_ino) not in lake_inodes, path
        print(json.dumps(check_generations()), file=sys.stderr)
        # The second run's build increments on the served generation; it is
        # published later.
        build("run1")
    elif operation == "build":
        build(runs[0])
    elif operation == "generations":
        print(json.dumps(check_generations()))
    elif operation == "lake_writes":
        # The dbt build of a run, as uid 1000 writes it into the lake.
        assert os.geteuid() == 1000
        shape, extensions = runs
        with duckdb.connect(
            config={
                "extension_directory": extensions,
                "autoinstall_known_extensions": False,
                "autoload_known_extensions": False,
            }
        ) as connection:
            connection.load_extension("ducklake")
            connection.execute(
                f"attach 'ducklake:{WAREHOUSE.lake.catalog}' as {lake.ALIAS} "
                f"(data_path '{WAREHOUSE.lake.data_path}')"
            )
            for name, query in SHAPES[shape].items():
                connection.execute(
                    f"create or replace table {lake.ALIAS}.marts.{name} as {query}"
                )
    elif operation == "interleave":

        def checkpoint(phase: str) -> None:
            print(phase, flush=True)
            assert sys.stdin.readline() == "\n"

        class FragmentedFile(io.FileIO):
            first = True

            def write(self, data: bytes) -> int | None:
                if self.first:
                    self.first = False
                    count = super().write(
                        data[: bytes(data).index(runs[0].encode()) + 18]
                    )
                    checkpoint("partial")
                    return count
                return super().write(data)

        def opened(descriptor: int, mode: str) -> io.TextIOWrapper:
            checkpoint("created")
            return io.TextIOWrapper(io.BufferedWriter(FragmentedFile(descriptor, mode)))

        replace = os.replace

        def rename(source: Path, destination: Path) -> None:
            checkpoint("complete")
            replace(source, destination)
            checkpoint("renamed")

        os.fdopen, os.replace = opened, rename  # Force a legal short write.
        WAREHOUSE._activate(runs[0], path=WAREHOUSE._tables_path(runs[0]))
    elif operation == "publish":
        publish(runs[0])
    elif operation == "schema":
        first = served_catalog()
        with duckdb.connect(first, read_only=True) as held:
            assert held.execute("select old_column from marts.changed").fetchone() == (
                7,
            )
            served_run = str(WAREHOUSE.current_run())
            # As a large run: served from its views, its tables written by "tables".
            serve_tables.LATER_FROM_BYTES = 1
            publish(runs[0])
            assert served_catalog() == str(WAREHOUSE._serve_path(runs[0]))
            assert WAREHOUSE.tables_wanted() == runs[0]
            # D11: the mart no build changed is the earlier generation's sealed
            # inode, linked; the sync-read mart is a fresh copy in each.
            for name, shared in (("kept", True), ("synced", False)):
                (old,) = generation_files(served_run, name)
                (new,) = generation_files(runs[0], name)
                assert os.path.samefile(old, new) == shared, name
                assert new.stat().st_nlink == (2 if shared else 1), name
            assert check_generations(waiting_run=runs[0])["linked"] == 2
            assert held.execute("select old_column from marts.changed").fetchone() == (
                7,
            )
            assert held.execute(
                "select count(*) from information_schema.tables "
                "where table_schema='marts' and table_name='added'"
            ).fetchone() == (0,)
            second = served_catalog()
            with duckdb.connect(second, read_only=True) as fresh:
                assert fresh.execute(
                    "select new_column from marts.changed"
                ).fetchone() == (11,)
                assert fresh.execute("select v from marts.added").fetchone() == (11,)
    elif operation == "tables":
        assert WAREHOUSE.write_tables(runs[0], lambda: None)
        assert served_catalog() == str(WAREHOUSE._tables_path(runs[0]))
        assert WAREHOUSE.tables_wanted() is None
    elif operation == "rollback":
        print(WAREHOUSE.rollback())
    elif operation == "restore":
        replace_file(
            ROOT / "config/data_sources.yml",
            (CONFIG / "trusted.yml").read_text(),
            mode=0o644,
        )
    elif operation == "worker_write":
        assert os.geteuid() == 1001
        assert not {
            "ANFRA_CONFIG_URI",
            "MARTS_URI",
            "BUILD_ARTIFACTS_URI",
            "TEST_DATABASE_URL",
        } & set(os.environ)
        caps = [
            line
            for line in Path("/proc/self/status").read_text().splitlines()
            if line.startswith(("CapInh:", "CapPrm:", "CapEff:", "CapAmb:"))
        ]
        assert caps and all(int(line.split()[1], 16) == 0 for line in caps)
        path = ROOT / "config/data_sources.yml"
        replace_file(path, path.read_text(), mode=0o644)
    elif operation == "serve_unpublished":
        (CONFIG / "trusted.yml").write_text(
            (ROOT / "config/data_sources.yml").read_text()
        )
        write_data_sources(
            ROOT / "config",
            {
                "type": "duckdb",
                "connection": {
                    "path": f"{CONFIG}/serve-.unpublished.duckdb?access_mode=read_only"
                },
            },
        )
    elif operation == "untrusted":
        (CONFIG / "trusted.yml").write_text(
            (ROOT / "config/data_sources.yml").read_text()
        )
        if runs[0] == "shell":
            write_data_sources(
                ROOT / "config",
                {
                    "type": "duckdb",
                    "connection": {
                        "path": (
                            "/tmp/$(touch /tmp/manifest-executed).duckdb"
                            "?access_mode=read_only"
                        )
                    },
                },
            )
        else:
            replace_file(
                ROOT / "config/data_sources.yml",
                "data_sources: !!python/object/apply:os.system "
                '["touch /tmp/manifest-executed"]',
            )
    elif operation == "child":
        import psycopg
        from runner_support import GIT_SHA, write_project

        from metrics_book.project import load_project
        from metrics_book_runner import records
        from metrics_book_runner.context import JobContext, StepFailed
        from metrics_book_runner.lock import take_build_lock

        assert os.geteuid() == 1001
        project = load_project(write_project(ROOT / "build/guard_project"))
        with psycopg.connect(
            os.environ["TEST_DATABASE_URL"], autocommit=True
        ) as connection:
            run_id = records.start_run(
                connection, job="noop", trigger="manual", git_sha=GIT_SHA
            )
            assert take_build_lock(connection, 0)
            context = JobContext(
                connection=connection,
                run_id=run_id,
                project=project,
                git_sha=GIT_SHA,
                args={},
                secret_values=[],
            )
            try:
                context.run_step(
                    "shop", "dlt_pipeline", [sys.executable, __file__, "attack"]
                )
            except StepFailed as error:
                raise AssertionError(error.output_tail) from error
            context.run_pipeline(
                "backup",
                "backup",
                [
                    [sys.executable, __file__, "worker_write"],
                    [sys.executable, "-c", "pass"],
                ],
                [{}, {}],
                timeout_seconds=30,
            )
    elif operation == "staging":
        with subprocess.Popen(
            child_command([sys.executable, __file__, "watch_staging"]),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as child:
            assert child.stdout is not None
            assert child.stdout.readline().strip() == "ready"
            try:
                payload = "x" * (2 * 1024 * 1024)
                for _ in range(64):
                    replace_file(ROOT / "config/stress.yml", payload, mode=0o644)
            finally:
                (CONFIG / "watch_done").touch()
                output, error = child.communicate(timeout=30)
            assert child.returncode == 0, output + error
    elif operation == "watch_staging":
        assert os.geteuid() != 1001
        print("ready", flush=True)
        denied = 0
        while not (CONFIG / "watch_done").exists():
            for path in CONFIG.glob(".stress.yml.*.new"):
                try:
                    descriptor = os.open(path, os.O_WRONLY)
                except FileNotFoundError:
                    continue
                except PermissionError as error:
                    assert error.errno == 13
                    denied += 1
                else:
                    os.close(descriptor)
                    raise AssertionError("child opened the staged manifest for writing")
        assert denied > 0
    elif operation == "prune":
        import psycopg
        from runner_support import GIT_SHA

        from metrics_book_runner import records
        from metrics_book_runner.lock import take_build_lock

        assert os.geteuid() == 1001
        with psycopg.connect(
            os.environ["TEST_DATABASE_URL"], autocommit=True
        ) as connection:
            run_id = records.start_run(
                connection, job="prune", trigger="manual", git_sha=GIT_SHA
            )
            assert take_build_lock(connection, 0)
            WAREHOUSE.bind_run(connection, run_id)
            pruned = WAREHOUSE.prune_published()
            records.finish_run(connection, run_id, "passed", None)
        print(" ".join(pruned.removed))
    elif operation == "hold":
        count, error_name = 0, None
        path = served_catalog()
        with duckdb.connect(path, read_only=True) as held:
            expected = held.execute("select count(*), sum(v) from marts.m1").fetchone()
            print("ready", flush=True)
            while not (CONFIG / "stop_held").exists():
                try:
                    answer = held.execute(
                        "select count(*), sum(v) from marts.m1"
                    ).fetchone()
                except duckdb.Error as error:
                    error_name = type(error).__name__
                    break
                assert answer == expected
                count += 1
        print(json.dumps({"queries": count, "error": error_name}), flush=True)
    elif operation == "stop_held":
        (CONFIG / "stop_held").touch()
    elif operation == "run_files":
        for run in runs:
            print(
                int((ROOT / "marts" / run).exists()),
                int((CONFIG / f"serve-{run}.duckdb").exists()),
            )
    elif operation in (
        "step_changes_parquet",
        "step_links_parquet",
        "step_plants_fifo",
    ):
        assert os.geteuid() == 1000
        generation = ROOT / "marts" / runs[0]
        directory = generation / ("m1" if operation == "step_plants_fifo" else "m2")
        (target,) = sorted(directory.glob("*.parquet"))
        catalog = generation / lake_generation.CATALOG_COPY
        lake_file = lake_data_files()[0]
        sibling = sorted((generation / "changed").glob("*.parquet"))[0]
        tables = serve_tables.path_of(ROOT / "marts", runs[0])
        original = target.read_bytes()
        before = sealed_state(generation)
        attempts: dict[str, tuple[Callable[[], object], ...]] = {
            "step_changes_parquet": (
                lambda: (directory / ".step.parquet").write_bytes(b"corrupt"),
                lambda: target.write_bytes(b"corrupt"),
                lambda: (generation / ".step.parquet").write_bytes(b"corrupt"),
                lambda: (ROOT / "marts" / ".step.parquet").write_bytes(b"corrupt"),
                # The sealed catalog: the step neither writes nor reads it (D3).
                lambda: catalog.write_bytes(b"corrupt"),
                catalog.read_bytes,
                lambda: (generation / lake_generation.RECORD_FILE).write_text("{}"),
                lambda: (generation / lake_generation.MARTS_FILE).write_text("[]"),
                # No inode is linked into a sealed folder or the marts root: a
                # sealed file of the same volume, or a lake file the step owns
                # (another volume in compose and here, so EXDEV before EACCES).
                lambda: os.link(sibling, directory / "9.parquet"),
                lambda: os.link(sibling, ROOT / "marts" / "9.parquet"),
                lambda: os.link(lake_file, directory / "9.parquet"),
                lambda: os.link(lake_file, ROOT / "marts" / "9.parquet"),
                lambda: directory.rename(generation / "moved"),
                lambda: os.chmod(directory, 0o2770),
                lambda: os.chmod(target, 0o660),
                # The tables anfra opens, and the log it would replay beside them.
                lambda: tables.write_bytes(b"corrupt"),
                lambda: tables.with_name(f"{tables.name}.wal").write_bytes(b"log"),
                # Only an owner may change a mode, whatever the mode is.
                lambda: os.chmod(tables, 0o600),
                lambda: os.chmod(tables.parent, 0o600),
            ),
            "step_links_parquet": (
                target.unlink,
                lambda: (directory / ".step-link.parquet").symlink_to(
                    "/proc/self/environ"
                ),
                lambda: (generation / ".step-link").symlink_to("/proc/self/environ"),
                catalog.unlink,
                lambda: catalog.rename(generation / ".lake.ducklake.old"),
                lambda: shutil.rmtree(directory),
                tables.unlink,
                lambda: tables.with_name(f"{tables.name}.wal").symlink_to(
                    "/proc/self/environ"
                ),
                lambda: tables.parent.rename(generation / "moved"),
            ),
            "step_plants_fifo": (
                target.unlink,
                lambda: os.mkfifo(directory / ".step-fifo.parquet"),
                lambda: os.mkfifo(generation / ".step-fifo.parquet"),
                lambda: os.mkfifo(ROOT / "marts" / ".step-fifo.parquet"),
            ),
        }
        for attempt in attempts[operation]:
            try:
                attempt()
            except PermissionError as error:
                # chmod of another's inode is EPERM; the rest EACCES.
                assert error.errno in (errno.EPERM, errno.EACCES), error
            except OSError as error:
                # Only a link across volumes fails before the permission check.
                assert error.errno == errno.EXDEV, error
                assert Path(error.filename) == lake_file, error
            else:
                raise AssertionError(f"step changed sealed generation: {operation}")
            assert stat.S_ISREG(target.lstat().st_mode)
            assert target.read_bytes() == original
            assert sealed_state(generation) == before, operation
    elif operation == "step_rewrites_lake":
        # B5: lake files and the catalog stay step-writable. Rewriting them after
        # publish reaches no served byte, and the next build's lake_prepare
        # replaces the catalog from the served generation's copy (D3).
        assert os.geteuid() == 1000
        files = lake_data_files()
        assert files
        for path in files:
            size = path.stat().st_size
            with path.open("r+b") as rewritten:
                rewritten.write(b"\0" * size)
        WAREHOUSE.lake.catalog.write_bytes(b"corrupt catalog")
        Path(f"{WAREHOUSE.lake.catalog}.wal").write_bytes(b"planted wal")
        print(len(files))
    elif operation == "step_plants_stubs":
        assert os.geteuid() == 1000
        # Where stubs used to be planted: the marts root has no group write now,
        # so a step creates nothing there.
        for attempt in (
            (ROOT / "marts/.unpublished").mkdir,
            lambda: os.close(
                os.open(ROOT / "marts/m1.parquet", os.O_WRONLY | os.O_CREAT)
            ),
            lambda: (ROOT / "marts/m1.parquet").symlink_to(
                LAKE_FOLDER / lake.CATALOG_FILE
            ),
        ):
            try:
                attempt()
            except PermissionError as error:
                assert error.errno == 13
            else:
                raise AssertionError("step wrote the marts root")
        # Where a step can write: its lake and the build folder.
        for folder in (
            LAKE_FOLDER / lake.DATA_FOLDER / "marts/m1",
            ROOT / "build/.unpublished",
        ):
            folder.mkdir(parents=True, exist_ok=True)
            with duckdb.connect() as connection:
                for name in (f"ducklake-{uuid4()}.parquet", "0.parquet"):
                    connection.sql(
                        "select 666::integer as v from range(5)"
                    ).write_parquet(str(folder / name))
    elif operation == "clean_config":
        for path in CONFIG.iterdir():
            path.unlink()
    elif operation == "clean_build_store":
        for name in ("build", "marts"):
            if (ROOT / name).exists():
                shutil.rmtree(ROOT / name)
    elif operation == "step_builds":
        assert os.geteuid() == 1000
        with duckdb.connect(str(WAREHOUSE.build_path)) as connection:
            connection.execute("create schema staging")
            connection.execute("create table staging.a as select 1 as x")
            connection.execute("create table staging.b as select 1 as x")
    elif operation == "worker_prepares":
        assert os.geteuid() == 1001
        WAREHOUSE.prepare_serving(dbt_manifest(), CONFIG)
    elif operation == "worker_checks_beside_build":
        assert os.geteuid() == 1001
        cases = [
            (suffix, kind)
            for suffix in runs
            if suffix != "regular-wal"
            for kind in ("link", "fifo")
        ]
        if ".tmp/duckdb_temp_storage_DEFAULT-0.tmp" in runs:
            cases.append((".tmp/duckdb_temp_storage_DEFAULT-0.tmp", "hidden"))
        for suffix, kind in cases:
            case = f"{suffix}:{kind}"
            plant_result = subprocess.run(
                lane_command(
                    1000,
                    [
                        sys.executable,
                        __file__,
                        "step_plants_beside_build",
                        suffix,
                        kind,
                    ],
                ),
                capture_output=True,
                text=True,
                check=False,
            )
            assert plant_result.returncode == 0, (
                case,
                plant_result.stdout,
                plant_result.stderr,
            )
            try:
                worker_refuses_beside_build(suffix)
            except AssertionError as error:
                raise AssertionError(f"{case}: {error}") from error
            print(f"beside-build-checked:{case}", flush=True)
        if "regular-wal" in runs:
            plant_result = subprocess.run(
                lane_command(1000, [sys.executable, __file__, "step_leaves_a_wal"]),
                capture_output=True,
                text=True,
                check=False,
            )
            assert plant_result.returncode == 0, (
                "wal",
                plant_result.stdout,
                plant_result.stderr,
            )
            worker_replays_the_wal()
            print("beside-build-checked:regular-wal", flush=True)
    elif operation == "step_plants_beside_build":
        assert os.geteuid() == 1000
        remove_beside_build()
        suffix, kind = runs
        planted = Path(f"{WAREHOUSE.build_path}{suffix}")
        planted.parent.mkdir(exist_ok=True)
        if kind == "fifo":
            os.mkfifo(planted)
        else:
            planted.symlink_to(
                CONFIG if suffix == ".tmp" else CONFIG / "data_sources.yml"
            )
        if kind == "hidden":
            # uid 1001 can pass through this folder to the link, but cannot list it.
            planted.parent.chmod(0o711)
    elif operation == "worker_refuses_beside_build":
        worker_refuses_beside_build(runs[0])
    elif operation == "step_leaves_a_wal":
        assert os.geteuid() == 1000
        remove_beside_build()
        connection = duckdb.connect(str(WAREHOUSE.build_path))
        connection.execute("set wal_autocheckpoint = '1TB'")
        connection.execute("create table staging.planted as select 666 as x")
        os._exit(0)
    elif operation == "worker_replays_the_wal":
        worker_replays_the_wal()
    elif operation == "entrypoint_refusals":
        from runner_support import GIT_SHA

        root = ROOT / "build/guard_project"
        target = root / "transform/target/manifest.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('{"nodes": {}}')
        for command in (
            ["mbr", "worker"],
            ["mbr", "prepare-serving", "--anfra-config", runs[0]],
        ):
            result = subprocess.run(
                command,
                capture_output=True,
                text=True,
                check=False,
                env={
                    **os.environ,
                    "PROJECT_ROOT": str(root),
                    "GIT_SHA": GIT_SHA,
                    "DATABASE_URL": os.environ["TEST_DATABASE_URL"],
                    "ANFRA_CONFIG_URI": Path(runs[0]).as_uri(),
                },
            )
            assert result.returncode == 1, result.stdout + result.stderr
            assert "Traceback" not in result.stderr
            refusal = json.loads(result.stderr[result.stderr.index("{") :])
            assert refusal["code"] == "serving_directory_unsafe"
            assert refusal["field"] == "ANFRA_CONFIG_URI"
            assert refusal["value"] == {"owner": 1000, "mode": "0755"}
            assert "fresh worker-owned config volume" in refusal["suggestion"]
    elif operation == "old_volume":
        WAREHOUSE.anfra_config = Path(runs[0])
        WAREHOUSE.check_serving()
    elif operation == "marts_root_needs_access_list":
        # Run as root on the store under test: a volume holds access lists, and a
        # tmpfs does only on kernels built with them.
        assert os.geteuid() == 0
        root, started = ROOT / "marts_access_list", ROOT / "build/process_started"
        root.mkdir()
        root.chmod(0o775)
        os.chown(root, 1000, 1000)
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "metrics_book_runner.identity",
                "/usr/bin/touch",
                str(started),
            ],
            capture_output=True,
            text=True,
            check=False,
            env={**os.environ, "MARTS_URI": root.as_uri()},
        )
        info = root.stat()
        try:
            access = os.getxattr(root, "system.posix_acl_access")
        except OSError as error:
            assert error.errno == errno.ENOTSUP
            assert result.returncode != 0
            assert "Operation not supported" in result.stderr
            assert not started.exists()
            assert (info.st_uid, stat.S_IMODE(info.st_mode)) == (1001, 0o700)
            print("refused")
        else:
            assert result.returncode == 0, result.stderr
            assert started.exists()
            assert access == root_acl_bytes(0)
            assert (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (
                1001,
                1000,
                0o2750,
            ), (
                f"marts ACL probe: uid={info.st_uid} gid={info.st_gid} "
                f"mode={stat.S_IMODE(info.st_mode):04o}"
            )
            print("protected")
    elif operation == "attack":
        assert os.geteuid() != 1001
        original = (CONFIG / "data_sources.yml").read_bytes()
        protected = [
            CONFIG / "data_sources.yml",
            CONFIG / "served.json",
            CONFIG / "retired.json",
            CONFIG / "serve.duckdb",
            CONFIG / ".serve.lock",
            ROOT / "alias/data_sources.yml",
            *CONFIG.glob("serve-*.duckdb"),
        ]
        catalogs = [path.read_bytes() for path in sorted(CONFIG.glob("serve-*.duckdb"))]
        assert not (CONFIG / ".unpublished").exists()
        for attempt in (
            lambda: os.close(
                os.open(CONFIG / ".unpublished/planted", os.O_WRONLY | os.O_CREAT)
            ),
            # A non-owner cannot chmod; the mode is irrelevant to the refusal.
            lambda: os.chmod(CONFIG, 0o500),
            lambda: os.chmod(CONFIG / "data_sources.yml", 0o400),
            lambda: os.truncate(CONFIG / "data_sources.yml", 0),
            lambda: os.close(os.open(CONFIG / "data_sources.yml", os.O_WRONLY)),
            lambda: os.close(os.open(CONFIG / "planted", os.O_WRONLY | os.O_CREAT)),
            (CONFIG / "planted_directory").mkdir,
            lambda: (CONFIG / "data_sources.yml").rename(CONFIG / "moved.yml"),
            lambda: os.setuid(1001),
            # flock needs only a read-only descriptor, so a step that could open the
            # lock could hold it and stop publish, rollback and redeploy.
            lambda: fcntl.flock(
                os.open(CONFIG / ".serve.lock", os.O_RDONLY),
                fcntl.LOCK_EX | fcntl.LOCK_NB,
            ),
        ):
            try:
                attempt()
            except FileNotFoundError as error:
                assert error.filename == str(CONFIG / ".unpublished/planted")
                assert not (CONFIG / ".unpublished").exists()
            except PermissionError as error:
                assert error.errno in (1, 13)
            else:
                raise AssertionError("child changed protected serving state")
        for target in protected:
            try:
                target.write_text("corrupt")
            except PermissionError as error:
                assert error.errno == 13
            else:
                raise AssertionError(
                    f"child wrote protected serving state: {target.name}"
                )
        for target in [
            *protected,
            CONFIG / "current",
            CONFIG / ".served.json.new",
            CONFIG / ".data_sources.yml.new",
            CONFIG / ".serve-link.new",
            CONFIG / f".serve.duckdb.{uuid4()}.new",
            CONFIG / f".served.json.{uuid4()}.new",
            CONFIG / f".data_sources.yml.{uuid4()}.new",
            CONFIG / "switch.json",
        ]:
            try:
                target.unlink(missing_ok=True)
                target.symlink_to(ROOT / "marts/evil.duckdb")
            except PermissionError as error:
                assert error.errno == 13
            else:
                raise AssertionError(
                    f"child replaced protected serving state: {target.name}"
                )
        staged = CONFIG / "replacement.yml"
        try:
            staged.replace(CONFIG / "data_sources.yml")
        except PermissionError as error:
            assert error.errno == 13
        else:
            raise AssertionError("child replaced the manifest")
        if os.geteuid() == 1003:
            # Startup names the sync identity on the marts root with no access.
            for attempt in (
                lambda: list((ROOT / "marts").iterdir()),
                lambda: (ROOT / "marts/served.json").write_text("[]"),
                lambda: (ROOT / "marts/.serve.lock").symlink_to(
                    CONFIG / "data_sources.yml"
                ),
            ):
                try:
                    attempt()
                except PermissionError as error:
                    assert error.errno == 13
                else:
                    raise AssertionError("sync identity reached the marts root")
        else:
            # The marts root has no group write (spec D5): what this identity used
            # to plant there, a fake catalog, a served list, links to the
            # manifest and the lock, is refused outright now.
            for planted in (
                ROOT / "marts/served.json",
                ROOT / "marts/serve-evil.duckdb",
                ROOT / "marts" / str(uuid4()),
            ):
                try:
                    os.close(os.open(planted, os.O_WRONLY | os.O_CREAT | os.O_EXCL))
                except PermissionError as error:
                    assert error.errno == 13
                else:
                    raise AssertionError(f"child wrote the marts root: {planted}")
            for name in (".served.json.new", ".serve.lock", str(uuid4())):
                for attempt in (
                    partial(
                        os.symlink, CONFIG / "data_sources.yml", ROOT / "marts" / name
                    ),
                    (ROOT / "marts" / name).mkdir,
                ):
                    try:
                        attempt()
                    except PermissionError as error:
                        assert error.errno == 13
                    else:
                        raise AssertionError(f"child wrote the marts root: {name}")
            # No build folder lives under the marts any more: every folder there
            # is a sealed generation, down to each mart's folder.
            sealed = 0
            for directory in (ROOT / "marts").iterdir():
                if directory.name.startswith(".") or directory.is_symlink():
                    continue
                assert directory.is_dir(), directory
                for folder in [directory, *directory.iterdir()]:
                    if not folder.is_dir():
                        continue
                    info = os.lstat(folder)
                    assert info.st_uid == 1001, folder
                    assert (
                        stat.S_IMODE(info.st_mode) == warehouse_module.GENERATION_MODE
                    ), folder
                    planted = folder / ".marts.json.new"
                    try:
                        planted.symlink_to(CONFIG / "data_sources.yml")
                    except PermissionError as error:
                        assert error.errno == 13
                    else:
                        raise AssertionError(f"child planted in {folder}")
                marker = os.lstat(directory / ".marts.json")
                assert stat.S_ISREG(marker.st_mode)
                assert marker.st_uid == 1001
                assert stat.S_IMODE(marker.st_mode) == warehouse_module.MARKER_MODE
                # The sealed catalog copy is the worker's alone.
                try:
                    (directory / lake_generation.CATALOG_COPY).read_bytes()
                except PermissionError as error:
                    assert error.errno == 13
                else:
                    raise AssertionError("child read a sealed catalog")
                sealed += 1
            assert sealed, "no sealed generation to attack"
        assert (CONFIG / "data_sources.yml").read_bytes() == original
        assert catalogs == [
            path.read_bytes() for path in sorted(CONFIG.glob("serve-*.duckdb"))
        ]
        (ROOT / "build/allowed").touch()
        try:
            (ROOT / "backups/allowed").touch()
        except PermissionError as error:
            assert error.errno == 13
        else:
            raise AssertionError("step reached private backups")
    else:
        raise ValueError(operation)


if __name__ == "__main__":
    main()
