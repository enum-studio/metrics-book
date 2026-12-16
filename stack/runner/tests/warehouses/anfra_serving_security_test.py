import json
import os
import selectors
import shutil
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import TextIO
from uuid import uuid4

import httpx
import pytest
import yaml
from runner_support import REPOSITORY
from test_rotation_support import full_test
from testkit.anfra import RUST_ENGINE
from testkit.postgres import TEST_WAIT_SECONDS, Database, container_name, docker

SHORT_GRACE_SECONDS = 5
FIFO_WAIT_SECONDS = 15
pytestmark = pytest.mark.xdist_group("anfra_serving")

SERVING_INPUTS = (
    "stack/runner/src/metrics_book_runner/serving.py",
    "stack/runner/src/metrics_book_runner/warehouses/duckdb.py",
    "stack/runner/src/metrics_book_runner/warehouses/__init__.py",
    "stack/runner/src/metrics_book_runner/warehouses/ddl.py",
    "stack/runner/src/metrics_book_runner/warehouses/lake.py",
    "stack/runner/src/metrics_book_runner/warehouses/lake_catalog.py",
    "stack/runner/src/metrics_book_runner/warehouses/lake_catalog_child.py",
    "stack/runner/src/metrics_book_runner/warehouses/lake_generation.py",
    "stack/runner/src/metrics_book_runner/warehouses/lake_step.py",
    "stack/runner/src/metrics_book_runner/warehouses/lake_steps.py",
    "stack/runner/src/metrics_book_runner/warehouses/publish_copy.py",
    "stack/runner/src/metrics_book_runner/warehouses/native.py",
    "stack/runner/src/metrics_book_runner/warehouses/native_child.py",
    "stack/runner/tests/warehouses/serving_probe.py",
    "stack/probe/project/**",
    "stack/runner/Dockerfile",
    "stack/compose.yml",
    "uv.lock",
    "stack/runner/tests/warehouses/anfra_serving_security_test.py",
)


def serving_mode(*, root: Path = REPOSITORY) -> tuple[int, int]:
    full = full_test(SERVING_INPUTS, root=root)
    print("Serving mode:", "full" if full else "reduced")
    return (16, 4) if full else (2, 3)


def read_phase(stream: TextIO, timeout: float) -> str:
    deadline = time.monotonic() + timeout
    line = b""
    with selectors.DefaultSelector() as ready:
        ready.register(stream, selectors.EVENT_READ)
        while b"\n" not in line:
            remaining = deadline - time.monotonic()
            assert remaining > 0, "manifest_interleaving_wait"
            assert ready.select(remaining), "manifest_interleaving_wait"
            data = os.read(stream.fileno(), 4096)
            assert data, "manifest_interleaving_eof"
            line += data
    return line.decode().strip()


def finish_writer(writer: subprocess.Popen[str], timeout: float) -> tuple[str, str]:
    failure = sys.exception()
    try:
        return writer.communicate("\n" * 4, timeout=timeout)
    except subprocess.TimeoutExpired as error:
        try:
            writer.kill()
            writer.wait(timeout=TEST_WAIT_SECONDS)
        finally:
            raise failure if failure is not None else error


@pytest.fixture(scope="session")
def serving_image(runner_image: str) -> str:
    return runner_image


@pytest.mark.parametrize("payload", ["alias_bomb", "long_string"])
def test_manifest_refusal_is_bounded_under_a_memory_limit(
    serving_image: str, payload: str
) -> None:
    name = container_name() + "_manifest_" + payload
    source = REPOSITORY / "stack/runner/src/metrics_book_runner"
    try:
        result = subprocess.run(
            [
                "docker",
                "run",
                "--name",
                name,
                "--memory",
                "256m",
                "--cpus",
                "1",
                "--read-only",
                "--user",
                "1001:1000",
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges:true",
                "--tmpfs",
                "/tmp:size=32m,uid=1001,gid=1000,mode=0700",
                "--volume",
                f"{source}:/override/metrics_book_runner:ro",
                "--env",
                "PYTHONPATH=/override",
                "--volume",
                f"{Path(__file__).parents[1]}:/test/stack/runner/tests:ro",
                "--entrypoint",
                "/app/.venv/bin/python",
                serving_image,
                "/test/stack/runner/tests/warehouses/serving_probe.py",
                "bounded_manifest_refusal",
                payload,
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        assert result.returncode == 0, result.stderr
        assert int(result.stdout.strip()) < 1024
    finally:
        subprocess.run(
            ["docker", "rm", "--force", name], capture_output=True, check=False
        )


def start_store(
    serving_image: str,
    store: str,
    storage: str,
    *,
    marts_volume: bool = False,
    network: str | None = None,
) -> None:
    mounts = []
    for path, size in (("/store", "256m"), ("/data/anfra_config", "16m")):
        if storage == "volume":
            mounts.extend(("--volume", path))
        else:
            options = f"volume-opt=o=size={size}"
            if path == "/data/anfra_config":
                options = f'"{options},uid=1001,gid=1000,mode=0750"'
            mounts.extend(
                (
                    "--mount",
                    f"type=volume,dst={path},volume-driver=local,"
                    f"volume-opt=type=tmpfs,volume-opt=device=tmpfs,{options}",
                )
            )
    if marts_volume:
        # Marts has its own volume, as in compose: startup puts an access list on
        # its root, and not every kernel's tmpfs can hold one.
        mounts.extend(("--volume", "/store/marts"))
    docker(
        "run",
        "--detach",
        "--name",
        store,
        "--user",
        "0:0",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "SETUID",
        "--cap-add",
        "SETGID",
        "--cap-add",
        "KILL",
        "--cap-add",
        "SETPCAP",
        "--cap-add",
        "CHOWN",
        "--security-opt",
        "no-new-privileges:true",
        *([f"--network={network}"] if network else []),
        *mounts,
        "--volume",
        f"{Path(__file__).parents[1]}:/test/stack/runner/tests:ro",
        "--env",
        "PYTHONPATH=/test/stack/runner/tests",
        "--entrypoint",
        "sleep",
        serving_image,
        "infinity",
    )


@pytest.fixture(scope="module")
def serving_store(serving_image: str) -> Iterator[str]:
    store = f"{container_name()}_beside_build"
    start_store(serving_image, store, "volume")
    try:
        yield store
    finally:
        subprocess.run(
            ["docker", "rm", "--force", "--volumes", store],
            capture_output=True,
            check=False,
        )


def test_what_a_step_plants_beside_the_build_file_cannot_change_serving_state(
    serving_store: str,
) -> None:
    store = serving_store
    probe = "/test/stack/runner/tests/warehouses/serving_probe.py"

    def step(*arguments: str) -> str:
        return docker(
            "exec",
            "--user",
            "1000:1000",
            store,
            "/app/.venv/bin/python",
            probe,
            *arguments,
        )

    def worker(*arguments: str) -> str:
        return docker(
            "exec",
            store,
            "python",
            "-I",
            "-m",
            "metrics_book_runner.identity",
            "/app/.venv/bin/python",
            probe,
            *arguments,
        )

    try:
        docker("exec", store, "chmod", "0777", "/store")
        docker(
            "exec",
            "--user",
            "1000:1000",
            store,
            "mkdir",
            "/store/marts",
            "/store/build",
        )
        docker(
            "exec",
            "--user",
            "1000:1000",
            store,
            "chmod",
            "2775",
            "/store/marts",
            "/store/build",
        )
        docker("exec", store, "chmod", "0755", "/store")
        step("step_builds")
        worker("worker_prepares")
        for suffixes in (
            (".wal", ".wal.checkpoint"),
            (".wal.recovery", ".tmp"),
            (".tmp/duckdb_temp_storage_DEFAULT-0.tmp",),
        ):
            checked = worker("worker_checks_beside_build", *suffixes)
            for suffix in suffixes:
                for kind in ("link", "fifo"):
                    case = f"{suffix}:{kind}"
                    assert f"beside-build-checked:{case}" in checked, case
        case = ".tmp/duckdb_temp_storage_DEFAULT-0.tmp:hidden"
        assert f"beside-build-checked:{case}" in checked, case
        # The stated limit: a regular WAL is DuckDB's own format, and the worker
        # replays it into the file a step could write anyway.
        checked = worker("worker_checks_beside_build", "regular-wal")
        assert "beside-build-checked:regular-wal" in checked, "regular-wal"
    finally:
        for arguments in (
            (
                store,
                "python",
                "-I",
                "-m",
                "metrics_book_runner.identity",
                "/app/.venv/bin/python",
                probe,
                "clean_config",
            ),
            (store, "chmod", "0777", "/store"),
            (
                "--user",
                "1000:1000",
                store,
                "/app/.venv/bin/python",
                probe,
                "clean_build_store",
            ),
            (store, "chmod", "0755", "/store"),
        ):
            result = subprocess.run(
                ["docker", "exec", *arguments],
                capture_output=True,
                text=True,
                check=False,
            )
            if result.returncode:
                print("Serving cleanup failed:", result.stderr, file=sys.stderr)


# The volume case runs on its own worker: the whole file on one worker took 446 s,
# over the 275 s a group may take (test-architecture D1).
@pytest.mark.parametrize(
    "storage",
    [pytest.param("volume", marks=pytest.mark.xdist_group("volume")), "tmpfs"],
)
def test_real_anfra_publish_and_rollback_without_mixed_or_failed_answers(
    serving_image: str,
    tmp_path: Path,
    storage: str,
    database: Database,
    testkit_postgres_network: str,
) -> None:
    name = f"{container_name()}_serving_{storage}"
    store = name + "_store"
    anfra = name + "_anfra"
    project = tmp_path / "project"
    shutil.copytree(REPOSITORY / "stack/probe/project", project)
    config = project / ".anfra"
    config.mkdir(exist_ok=True)
    (config / "data_sources.yml").unlink(missing_ok=True)
    (config / "data_sources.yml").symlink_to("/store/config/data_sources.yml")
    image = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())[
        "x-base-images"
    ]["anfra"]
    runs = [str(uuid4()), str(uuid4())]
    flips, retention_rounds = serving_mode()

    def operation(*arguments: str, grace: int | None = None) -> str:
        return docker(
            "exec",
            *(["--env", f"SERVING_TEST_GRACE={grace}"] if grace else []),
            "--env",
            f"TEST_DATABASE_URL={database_url}",
            "--env",
            "ANFRA_CONFIG_URI=file:///store/config",
            "--env",
            "BUILD_ARTIFACTS_URI=file:///store/build/artifacts",
            "--env",
            "MARTS_URI=file:///store/marts",
            # The lake in its own folder on the build store, as compose has it.
            "--env",
            "LAKE_URI=file:///store/build/lake",
            # The test stores are small; the floor stays on, below them.
            "--env",
            "BUILD_DISK_FLOOR_BYTES=1048576",
            store,
            "python",
            "-I",
            "-m",
            "metrics_book_runner.identity",
            "/app/.venv/bin/python",
            "/test/stack/runner/tests/warehouses/serving_probe.py",
            *arguments,
        )

    database_url = database.container_url("jobs_rw")
    start_store(
        serving_image,
        store,
        storage,
        marts_volume=True,
        network=testkit_postgres_network,
    )
    try:
        docker("exec", store, "chmod", "0777", "/store")
        docker("exec", store, "chown", "1000:1000", "/store/marts")
        docker(
            "exec",
            "--user",
            "1000:1000",
            store,
            "mkdir",
            "/store/build",
            "/store/old_config",
        )
        docker(
            "exec",
            "--user",
            "1000:1000",
            store,
            "chmod",
            "2775",
            "/store/marts",
            "/store/build",
        )
        docker("exec", "--user", "1001:1000", store, "mkdir", "/store/backups")
        docker("exec", "--user", "1001:1000", store, "chmod", "0700", "/store/backups")
        docker("exec", store, "chmod", "0755", "/store")
        # The legacy config being tested is owned by UID 1000 with mode 0755.
        docker(
            "exec", "--user", "1000:1000", store, "chmod", "=0755", "/store/old_config"
        )
        outcome = docker(
            "exec",
            store,
            "/app/.venv/bin/python",
            "/test/stack/runner/tests/warehouses/serving_probe.py",
            "marts_root_needs_access_list",
        )
        if storage == "volume":
            assert outcome == "protected"
        else:
            assert outcome in ("protected", "refused")
        with pytest.raises(
            RuntimeError, match='"code": "serving_directory_unsafe"'
        ) as refused:
            operation("old_volume", "/store/old_config")
        assert '"owner": 1000' in str(refused.value)
        assert '"mode": "0755"' in str(refused.value)
        assert "fresh worker-owned config volume" in str(refused.value)
        docker("exec", store, "ln", "-s", "/data/anfra_config", "/store/config")
        filesystem = docker(
            "exec", store, "stat", "-f", "-c", "%T", "/data/anfra_config"
        )
        assert (filesystem == "tmpfs") == (storage == "tmpfs")
        operation("init", *runs)
        docker("exec", store, "mkdir", "-p", "/store/project", "/store/build")
        docker("cp", str(project) + "/.", store + ":/store/project")
        docker("exec", store, "ln", "-s", "/store/config", "/store/alias")
        operation("child")
        operation("entrypoint_refusals", "/store/old_config")
        operation("staging")
        for uid in (1000, 1002, 1003):
            docker(
                "exec",
                "--user",
                f"{uid}:1000",
                store,
                "python",
                "/test/stack/runner/tests/warehouses/serving_probe.py",
                "attack",
            )
        docker(
            "run",
            "--detach",
            "--name",
            anfra,
            "--read-only",
            "--user",
            "1000:1000",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--memory",
            "2g",
            "--cpus",
            "2",
            "--tmpfs",
            "/tmp:size=64m",
            "--tmpfs",
            "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec",
            *RUST_ENGINE,
            "--env",
            "ANFRA_NODE_ENV_TMPDIR=/home/anfra/.anfra",
            "--publish",
            "127.0.0.1::7878",
            "--volumes-from",
            f"{store}:ro",
            "--workdir",
            "/store/project",
            image,
            "serve",
            "--no-apps",
            "--no-mcp",
            "--addr",
            "0.0.0.0:7878",
        )
        base = "http://" + docker("port", anfra, "7878/tcp").split()[0]

        def query(client: httpx.Client) -> tuple[int, ...]:
            response = client.post(
                base + "/api/core.query",
                json={
                    "lang": "sql",
                    "data_source": "serve",
                    "query": (
                        "select count(*) as c, sum(v) as s, "
                        "(select sum(v) from marts.m2) as t from marts.m1"
                    ),
                },
            )
            response.raise_for_status()
            return tuple(
                int(value) for value in response.json()["result"]["records"][0]
            )

        with httpx.Client(timeout=30) as client:
            deadline = time.monotonic() + 60
            while True:
                try:
                    assert query(client) == (400000, 2800000, 21)
                    break
                except httpx.HTTPError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.2)
            # Empty views read no files before a first publish, so a step's
            # plants under marts change none of their answers.
            docker(
                "exec",
                "--user",
                "1000:1000",
                store,
                "/app/.venv/bin/python",
                "/test/stack/runner/tests/warehouses/serving_probe.py",
                "step_plants_stubs",
            )
            operation("serve_unpublished")
            unpublished = client.post(
                base + "/api/core.query",
                json={
                    "lang": "sql",
                    "data_source": "serve",
                    "query": "select count(*) from marts.m1",
                },
            )
            unpublished.raise_for_status()
            assert unpublished.json()["result"]["records"] == [["0"]]
            operation("restore")
            assert query(client) == (400000, 2800000, 21)
            operation("child")
            assert query(client) == (400000, 2800000, 21)
            for uid in (1000, 1002, 1003):
                docker(
                    "exec",
                    "--user",
                    f"{uid}:1000",
                    store,
                    "python",
                    "/test/stack/runner/tests/warehouses/serving_probe.py",
                    "attack",
                )
                assert query(client) == (400000, 2800000, 21)
            refused_view = client.post(
                base + "/api/core.query",
                json={
                    "lang": "sql",
                    "data_source": "serve",
                    "query": "select marker from marts.leak",
                },
            )
            assert refused_view.status_code != 200
            operation("schema", runs[1])

            def new_shape(reader: httpx.Client) -> object:
                schema = reader.post(
                    base + "/api/core.query",
                    json={
                        "lang": "sql",
                        "data_source": "serve",
                        "query": (
                            "select new_column, v from marts.changed "
                            "cross join marts.added"
                        ),
                    },
                )
                schema.raise_for_status()
                return schema.json()["result"]["records"]

            assert new_shape(client) == [["11", "11"]]
            # The worker gives the served run its tables while anfra answers from the
            # run's views: every answer is the same, and none fails.
            written, seen = threading.Event(), []

            def ask() -> None:
                with httpx.Client(timeout=30) as reader:
                    while not written.is_set():
                        seen.append(new_shape(reader))

            with ThreadPoolExecutor(2) as askers:
                asking = [askers.submit(ask) for _ in range(2)]
                try:
                    operation("tables", runs[1])
                finally:
                    written.set()
                for asker in asking:
                    asker.result()
            assert seen and all(answer == [["11", "11"]] for answer in seen)
            assert new_shape(client) == [["11", "11"]]
            assert query(client) == (600000, 6600000, 33)
            sealed = json.loads(operation("generations"))
            assert sealed == {"generations": 2, "linked": 2}, sealed
            assert operation("rollback") == runs[0]

            def manifest_interleaving() -> None:
                command = ["docker", "exec", "-i", "--user", "1001:1000", store]
                command += [
                    "/app/.venv/bin/python",
                    "/test/stack/runner/tests/warehouses/serving_probe.py",
                    "interleave",
                    runs[1],
                ]
                writer = subprocess.Popen(
                    command,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                assert writer.stdout is not None and writer.stdin is not None
                try:
                    for phase in ("created", "partial", "complete", "renamed"):
                        assert read_phase(writer.stdout, TEST_WAIT_SECONDS) == phase
                        try:
                            actual = query(client)
                        except httpx.HTTPError:
                            actual = None
                        expected = (400000, 2800000, 21)
                        if phase == "renamed":
                            expected = (600000, 6600000, 33)
                        assert actual == expected, (
                            f"manifest_interleaving_complete_answer: {phase}: {actual}"
                        )
                        writer.stdin.write("\n")
                        writer.stdin.flush()
                finally:
                    output, error = finish_writer(writer, TEST_WAIT_SECONDS)
                assert writer.returncode == 0, output + error
                operation("restore")

            manifest_interleaving()
            answers: list[tuple[int, ...]] = []
            failures: list[str] = []
            stop = threading.Event()

            immediate: list[tuple[tuple[int, ...], tuple[int, ...]]] = []

            def sample(
                reader: httpx.Client, expected: tuple[int, ...] | None = None
            ) -> None:
                try:
                    actual = query(reader)
                except Exception as error:
                    failures.append(str(error))
                else:
                    if expected is None:
                        answers.append(actual)
                    else:
                        immediate.append((actual, expected))

            def read() -> None:
                with httpx.Client(timeout=30) as reader:
                    while not stop.is_set():
                        sample(reader)

            readers = [threading.Thread(target=read) for _ in range(2)]
            for reader in readers:
                reader.start()
            try:
                for _ in range(flips // 2):
                    operation("publish", runs[1])
                    sample(client, (600000, 6600000, 33))
                    assert operation("rollback") == runs[0]
                    sample(client, (400000, 2800000, 21))
                assert not failures, failures[:10]
                assert all(actual == expected for actual, expected in immediate), (
                    immediate
                )
                # Every generation so far, sealed and linked as D5 and D11 state.
                operation("generations")
                retention: dict[str, object] = {}
                # Retention, the grace period and the held reader run the same code
                # on either store. The tmpfs case keeps the access-list and
                # filesystem checks above.
                if storage == "volume":
                    fresh_runs = [str(uuid4()) for _ in range(4 + retention_rounds)]
                    operation("build", "run1")
                    operation("publish", fresh_runs[0])
                    held = subprocess.Popen(
                        [
                            "docker",
                            "exec",
                            store,
                            "python",
                            "-I",
                            "-m",
                            "metrics_book_runner.identity",
                            "/app/.venv/bin/python",
                            "/test/stack/runner/tests/warehouses/serving_probe.py",
                            "hold",
                        ],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                    assert held.stdout is not None
                    assert held.stdout.readline().strip() == "ready"
                    try:
                        assert operation("rollback") == runs[0]
                        # Inside the real grace period, runs that fall out of the kept
                        # three stay on disk, so the held reader goes on answering.
                        for fresh in fresh_runs[1:4]:
                            operation("build", "run1")
                            operation("publish", fresh)
                            sample(client, (600000, 6600000, 33))
                            assert operation("rollback") == runs[0]
                            sample(client, (400000, 2800000, 21))
                        # Run folders go only in prune, which waits out the same grace.
                        assert fresh_runs[0] not in operation("prune").split()
                        assert held.poll() is None
                        assert operation("run_files", fresh_runs[0]) == "1 1"
                        # With a short grace period retention really removes files
                        # while the readers go on polling.
                        for fresh in fresh_runs[4:]:
                            operation("build", "run1")
                            operation("publish", fresh, grace=SHORT_GRACE_SECONDS)
                            operation("prune", grace=SHORT_GRACE_SECONDS)
                            sample(client, (600000, 6600000, 33))
                            assert (
                                operation("rollback", grace=SHORT_GRACE_SECONDS)
                                == runs[0]
                            )
                            operation("prune", grace=SHORT_GRACE_SECONDS)
                            sample(client, (400000, 2800000, 21))
                            # Retention must let the real reader grace interval expire.
                            time.sleep(SHORT_GRACE_SECONDS)
                        operation("publish", fresh_runs[-1], grace=SHORT_GRACE_SECONDS)
                        operation("prune", grace=SHORT_GRACE_SECONDS)
                        sample(client, (600000, 6600000, 33))
                        assert (
                            operation("rollback", grace=SHORT_GRACE_SECONDS) == runs[0]
                        )
                        operation("prune", grace=SHORT_GRACE_SECONDS)
                        sample(client, (400000, 2800000, 21))
                        # Pruning unlinks a folder: a linked inode a kept
                        # generation still names stays, within the link rule.
                        operation("generations")
                    finally:
                        operation("stop_held")
                        held_output, held_error = held.communicate(timeout=30)
                    assert held.returncode == 0, held_output + held_error
                    measured = json.loads(held_output.splitlines()[-1])
                    # The stated limit: past the grace period a held reader keeps its
                    # own run's numbers, since it holds the one file they are in, and
                    # never gets a number from another run (hold checks each answer).
                    assert measured["queries"] > 0
                    assert measured["error"] is None
                    removed = operation("run_files", *fresh_runs[:-1]).splitlines()
                    assert removed == ["0 0"] * len(fresh_runs[:-1])
                    assert operation("run_files", runs[0]) == "1 1"
                    retention = {
                        "held_schema_checks": 1,
                        "fresh_schema_checks": 2,
                        "retention_flips": 2 * (len(fresh_runs) + 1),
                        "retention_rounds": retention_rounds,
                        "runs_removed_under_readers": len(removed),
                        "held_reader_queries": measured["queries"],
                        "held_reader_after_removal": measured["error"],
                    }
            finally:
                stop.set()
                for reader in readers:
                    reader.join()
            assert not failures, failures[:10]
            assert set(answers) == {(400000, 2800000, 21), (600000, 6600000, 33)}
            assert all(actual == expected for actual, expected in immediate), immediate
            print(
                json.dumps(
                    {
                        "storage": storage,
                        "flips": flips,
                        "manifest_filesystem": filesystem,
                        "queries": len(answers),
                        "failures": len(failures),
                        "mixed_answers": sum(
                            answer not in {(400000, 2800000, 21), (600000, 6600000, 33)}
                            for answer in answers
                        ),
                        **retention,
                    }
                )
            )
            for payload in ("shell", "yaml_tag"):
                operation("untrusted", payload)
                refused = client.post(
                    base + "/api/core.query",
                    json={
                        "lang": "sql",
                        "data_source": "serve",
                        "query": "select 1",
                    },
                )
                assert refused.status_code != 200
                operation("restore")
                marker = client.post(
                    base + "/api/core.query",
                    json={
                        "lang": "sql",
                        "data_source": "serve",
                        "query": "select count(*) from glob('/tmp/manifest-executed')",
                    },
                )
                marker.raise_for_status()
                assert marker.json()["result"]["records"] == [["0"]]
            step = ("--user", "1000:1000")
            docker(
                "exec",
                *step,
                store,
                "/app/.venv/bin/python",
                "/test/stack/runner/tests/warehouses/serving_probe.py",
                "step_changes_parquet",
                runs[0],
            )
            assert query(client) == (400000, 2800000, 21)
            docker(
                "exec",
                *step,
                store,
                "/app/.venv/bin/python",
                "/test/stack/runner/tests/warehouses/serving_probe.py",
                "step_links_parquet",
                runs[0],
            )
            linked = client.post(
                base + "/api/core.query",
                json={
                    "lang": "sql",
                    "data_source": "serve",
                    "query": "select * from marts.m2",
                },
            )
            linked.raise_for_status()
            assert linked.json()["result"]["records"] == [["21"]]
            # Also guard response metadata against environment disclosure.
            assert "PATH=" not in linked.text
            assert query(client) == (400000, 2800000, 21)
            docker(
                "exec",
                *step,
                store,
                "/app/.venv/bin/python",
                "/test/stack/runner/tests/warehouses/serving_probe.py",
                "step_plants_fifo",
                runs[0],
            )
            fifo = client.post(
                base + "/api/core.query",
                json={
                    "lang": "sql",
                    "data_source": "serve",
                    "query": "select sum(v) from marts.m1",
                },
                timeout=FIFO_WAIT_SECONDS,
            )
            fifo.raise_for_status()
            assert fifo.json()["result"]["records"] == [["2800000"]]
            assert query(client) == (400000, 2800000, 21)
            # B5: a step rewrites every lake file in place and corrupts the
            # catalog after publish. No served byte changes, and the next build
            # starts from the served generation's catalog copy (D3).
            rewritten = docker(
                "exec",
                *step,
                store,
                "/app/.venv/bin/python",
                "/test/stack/runner/tests/warehouses/serving_probe.py",
                "step_rewrites_lake",
            )
            assert int(rewritten) > 0
            assert query(client) == (400000, 2800000, 21)
            recovered = str(uuid4())
            operation("build", "all")
            operation("publish", recovered)
            assert query(client) == (600000, 6600000, 33)
            operation("generations")
    finally:
        state = subprocess.run(
            [
                "docker",
                "inspect",
                "--format",
                "oom={{.State.OOMKilled}} exit={{.State.ExitCode}} "
                "status={{.State.Status}}",
                anfra,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if state.returncode == 0:
            print("anfra state:", state.stdout.strip())
        for container in (anfra, store):
            subprocess.run(
                ["docker", "rm", "--force", "--volumes", container],
                capture_output=True,
                check=False,
            )
