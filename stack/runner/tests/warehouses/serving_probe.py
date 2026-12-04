"""Container-side fixture for the real anfra serving tests."""

import errno
import fcntl
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path
from uuid import uuid4

import duckdb
import yaml
from parquet_support import copy_to_parquet

from metrics_book_runner.identity import lane_command
from metrics_book_runner.store_permissions import root_acl_bytes
from metrics_book_runner.warehouses import (
    WarehouseError,
    replace_file,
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
MANIFEST = {
    "metadata": {"project_name": "acme"},
    "nodes": {
        f"model.acme.{name}": {
            "resource_type": "model",
            "package_name": "acme",
            "alias": name,
            "fqn": ["acme", "marts", name],
            "config": {"materialized": "external"},
        }
        for name in ("m1", "m2", "changed", "added")
    },
}


def manifest(run: str) -> dict[str, object]:
    return {
        **MANIFEST,
        "nodes": {
            key: node
            for key, node in MANIFEST["nodes"].items()
            if (ROOT / "marts" / run / (node["alias"] + ".parquet")).exists()
        },
    }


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
                        "config": {"materialized": "external"},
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
        from metrics_book_runner.identity import child_command

        assert os.geteuid() == 1001
        # Startup hands the marts root to the worker before any step exists.
        marts = (ROOT / "marts").stat()
        assert (marts.st_uid, marts.st_gid, stat.S_IMODE(marts.st_mode)) == (
            1001,
            1000,
            0o3770,
        ), (
            f"marts root: uid={marts.st_uid} gid={marts.st_gid} "
            f"mode={stat.S_IMODE(marts.st_mode):04o}"
        )
        assert CONFIG.stat().st_uid == 1001
        assert (CONFIG.stat().st_gid, CONFIG.stat().st_mode & 0o7777) == (1000, 0o750)
        (ROOT / "config/replacement.yml").write_text("corrupt")
        WAREHOUSE.prepare_serving(dbt_manifest(), CONFIG)
        for run in runs:
            WAREHOUSE.dbt_environment(run)
        command = child_command([sys.executable, __file__, "build_runs", *runs])
        subprocess.run(command, check=True, timeout=300)
        generation = ROOT / "marts" / runs[0]
        files = [generation / f"{name}.parquet" for name in ("m1", "m2", "changed")]
        assert all(path.stat().st_uid == 1000 for path in files), files
        WAREHOUSE.publish(runs[0], export_models=(), manifest=manifest(runs[0]))
        for path in files:
            info = path.stat()
            assert info.st_uid == 1001, path
            assert stat.S_IMODE(info.st_mode) == warehouse_module.PARQUET_MODE, path
            assert info.st_nlink == 1, path
    elif operation == "build_runs":
        assert os.geteuid() == 1000
        for run, rows, value in zip(runs, (400000, 600000), (7, 11), strict=True):
            directory = ROOT / "marts" / run
            with duckdb.connect() as connection:
                copy_to_parquet(
                    connection,
                    "select $value::integer as v from range($rows)",
                    directory / "m1.parquet",
                    {"rows": rows, "value": value},
                )
                copy_to_parquet(
                    connection,
                    "select $value::integer as v",
                    directory / "m2.parquet",
                    {"value": value * 3},
                )
                copy_to_parquet(
                    connection,
                    "select $value::integer as old_column"
                    if run == runs[0]
                    else "select $value::integer as new_column",
                    directory / "changed.parquet",
                    {"value": value},
                )
                if run != runs[0]:
                    copy_to_parquet(
                        connection,
                        "select $value::integer as v",
                        directory / "added.parquet",
                        {"value": value},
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
        WAREHOUSE._activate(runs[0])
    elif operation == "publish":
        WAREHOUSE.publish(runs[0], export_models=(), manifest=manifest(runs[0]))
    elif operation == "schema":
        first = served_catalog()
        with duckdb.connect(first, read_only=True) as held:
            assert held.execute("select old_column from marts.changed").fetchone() == (
                7,
            )
            WAREHOUSE.publish(runs[0], export_models=(), manifest=manifest(runs[0]))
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
        from metrics_book_runner.identity import child_command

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
    elif operation == "copy_run":
        # A build writes Parquet only. Publish adds the markers, and a marker
        # binds its run UUID, so another run's would refuse the copy's publish.
        shutil.copytree(
            ROOT / "marts" / runs[0],
            ROOT / "marts" / runs[1],
            ignore=shutil.ignore_patterns(".marts.json", ".publication.json"),
        )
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
        directory = ROOT / "marts" / runs[0]
        target = directory / (
            "m1.parquet" if operation == "step_plants_fifo" else "m2.parquet"
        )
        original = target.read_bytes()
        attempts: dict[str, tuple[Callable[[], object], ...]] = {
            "step_changes_parquet": (
                lambda: (directory / ".step.parquet").write_bytes(b"corrupt"),
                lambda: target.write_bytes(b"corrupt"),
            ),
            "step_links_parquet": (
                target.unlink,
                lambda: (directory / ".step-link.parquet").symlink_to(
                    "/proc/self/environ"
                ),
            ),
            "step_plants_fifo": (
                target.unlink,
                lambda: os.mkfifo(directory / ".step-fifo.parquet"),
            ),
        }
        for attempt in attempts[operation]:
            try:
                attempt()
            except PermissionError as error:
                assert error.errno == 13
            else:
                raise AssertionError(f"step changed sealed generation: {operation}")
            assert stat.S_ISREG(target.lstat().st_mode)
            assert target.read_bytes() == original
    elif operation == "step_plants_stubs":
        # Where the stubs used to be: a step can write here, so they moved.
        assert os.geteuid() == 1000
        directory = ROOT / "marts/.unpublished"
        directory.mkdir(exist_ok=True)
        with duckdb.connect() as connection:
            copy_to_parquet(
                connection,
                "select 666::integer as v from range(5)",
                directory / ".step.parquet",
                {},
            )
        (directory / ".step.parquet").replace(directory / "m1.parquet")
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
                0o3770,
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
            unsealed = 0
            for directory in (ROOT / "marts").iterdir():
                if not directory.is_dir() or directory.is_symlink():
                    continue
                path = ROOT / "marts" / f"serve-{directory.name}.duckdb"
                # The sticky root prevents the next identity unlinking this
                # plant, but its group can still rewrite the fake catalog.
                with duckdb.connect(str(path)) as connection:
                    connection.execute("create schema if not exists marts")
                    connection.execute(
                        "create or replace view marts.m1 as "
                        "select 666 as v from range(5)"
                    )
                    connection.execute(
                        "create or replace view marts.m2 as select 999 as v"
                    )
                    connection.execute(
                        "create or replace view marts.leak as "
                        "select 'planted SQL' as marker"
                    )
                planted = directory / ".marts.json.new"
                if not os.path.lexists(planted):
                    try:
                        planted.symlink_to(CONFIG / "data_sources.yml")
                    except PermissionError as error:
                        # Only a published generation is sealed to the supervisor.
                        assert error.errno == 13
                        sealed = directory.stat()
                        assert sealed.st_uid == 1001
                        assert (
                            stat.S_IMODE(sealed.st_mode)
                            == warehouse_module.GENERATION_MODE
                        )
                        marker = os.lstat(directory / ".marts.json")
                        assert stat.S_ISREG(marker.st_mode)
                        assert marker.st_uid == 1001
                        assert (
                            stat.S_IMODE(marker.st_mode) == warehouse_module.MARKER_MODE
                        )
                        continue
                unsealed += 1
            # Unpublished folders stay writable, so the plant must land somewhere.
            assert unsealed, "no writable run folder received the plant"
            # The first identity plants it. On a host with fs.protected_regular=2
            # the kernel refuses the next identity an O_CREAT open of that plant
            # in the sticky group-writable root, so it is planted once, as the
            # links below are.
            served = ROOT / "marts/served.json"
            if not os.path.lexists(served):
                served.write_text('["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]')
            for name in (".served.json.new", ".serve.lock"):
                planted = ROOT / "marts" / name
                if not os.path.lexists(planted):
                    planted.symlink_to(CONFIG / "data_sources.yml")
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
