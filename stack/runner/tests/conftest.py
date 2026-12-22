import json
import os
import shutil
import subprocess
import sys
import sysconfig
import threading
import venv
import zlib
from collections.abc import Callable, Generator, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pluggy
import psutil
import psycopg
import pytest
import testkit
import yaml
from catalog.semantic_support import template_semantic_state
from jobs.jobs_support import Runs
from jobs.preview_support import (
    image_render_child,
    preview_server,
    preview_stack,
    trap,
)
from jobs.snapshot_support import (
    Snapshot,
    build_snapshot,
    copy_snapshot,
    use_cached_docs,
    use_parse_cache,
)
from mbr_session_support import clean_mbr_sessions
from psycopg.conninfo import make_conninfo
from runner_support import (
    GIT_SHA,
    SECRET_NAME,
    SECRET_VALUE,
    Receiver,
    StubWarehouse,
    clear_run_state,
    local_operator_endpoint,
    write_project,
)
from sync_adapter_test_support import write_adapter_registry
from testkit import runner
from testkit.postgres import (
    PASSWORDS,
    Database,
    container_name,
    docker,
)
from warehouses.warehouses_support import empty_warehouse, warehouse_url

from metrics_book.project import Project, load_project
from metrics_book_runner import cli, records
from metrics_book_runner.context import JobContext, secret_values
from metrics_book_runner.descendants import LANE_UIDS
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.protection import protect_process
from metrics_book_runner.warehouses import Warehouse, load_warehouse

__all__ = [
    "image_render_child",
    "preview_server",
    "preview_stack",
    "template_semantic_state",
    "trap",
]


@pytest.fixture(autouse=True)
def mbr_lanes(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[tuple[int, float]]]:
    sessions: list[tuple[int, float]] = []
    consoles: list[subprocess.Popen[Any]] = []
    original = subprocess.Popen

    class ConsoleProcess(original):
        def __init__(self, args: Any, *values: Any, **options: Any) -> None:
            console = False
            if isinstance(args, (list, tuple)) and args:
                first = Path(args[0]).name
                console = first == "mbr" or (
                    first.startswith("python")
                    and any(
                        str(value) == "metrics_book_runner.entry"
                        or Path(value).name == "mbr"
                        for value in args[1:4]
                    )
                )
            if console:
                options["start_new_session"] = True
            super().__init__(args, *values, **options)
            if console:
                sessions.append((self.pid, psutil.Process(self.pid).create_time()))
                consoles.append(self)

    monkeypatch.setattr(subprocess, "Popen", ConsoleProcess)
    try:
        yield sessions
    finally:
        # Session membership survives the console's death, unlike ancestry.
        clean_mbr_sessions(sessions)
        for console in consoles:
            console.wait(timeout=5)


@pytest.fixture
def registered_mbr(tmp_path: Path) -> Path:
    import metrics_book

    root = tmp_path / "runner_registry"
    venv.EnvBuilder(symlinks=True).create(root)
    packages = root / Path(sysconfig.get_path("purelib")).relative_to(sys.prefix)
    assert metrics_book.__file__ is not None
    shutil.copytree(Path(metrics_book.__file__).parent, packages / "metrics_book")
    # Lane children use -I, so the registry lives in their site-packages.
    (packages / "dependencies.pth").write_text(
        f"import site; site.addsitedir({sysconfig.get_path('purelib')!r})\n"
    )
    write_adapter_registry(packages / "metrics_book/project/sync_adapters.py")
    console = root / "bin/mbr"
    original = Path(sys.executable).with_name("mbr").read_text()
    console.write_text(f"#!{root / 'bin/python'}\n" + original.split("\n", 1)[1])
    console.chmod(0o755)
    return console


def pytest_configure(config: pytest.Config) -> None:
    # Emit the platform warning before any test captures command stderr.
    if sys.platform != "linux":
        protect_process()


def snapshot_group(item: pytest.Item) -> str:
    """The xdist group of the snapshot job_project builds for item."""
    callspec = getattr(item, "callspec", None)
    warehouse = callspec.params.get("job_project") if callspec else None
    if warehouse is None:
        return "runner_snapshots"
    names = set(getattr(item, "fixturenames", ()))
    state = "rollback" if "rollback_runs" in names else "snapshot"
    if item.path.name == "schema_drop_security_test.py":
        state = "proven"
    if "removed_project" in names:
        state = "removed"
    if item.path.name == "policy_tag_lineage_security_test.py":
        # Fifteen cases of about four minutes each, one after another on one
        # worker, ran past the hour a release shard has. Each part builds the
        # snapshot once on a worker of its own. crc32, not hash(): every
        # xdist process must put a case in the same part.
        state += f"_lineage{zlib.crc32(item.name.encode()) % LINEAGE_PARTS}"
    return f"runner_snapshots_{warehouse}_{state}"


LINEAGE_PARTS = 3


# The slowest restore cases, split so each sandbox worker stays near 200 s.
RESTORE_SANDBOX_GROUPS = {
    "test_hostile_restore_ends_and_next_honest_run_passes": "restore_sandbox_hostile",
    "test_worker_restart_ends_a_running_archive_behind_a_moved_role_boundary": (
        "restore_sandbox_hostile"
    ),
    "test_normal_restore_fits_the_capped_sandbox": "restore_sandbox_hostile",
    "test_real_restore_checks_sentinels_then_cleans_sandbox": (
        "restore_sandbox_hostile"
    ),
    "test_restore_refuses_unsafe_work": "restore_sandbox_unsafe",
    "test_forged_bodies_cannot_survive_into_the_next_restore": (
        "restore_sandbox_unsafe"
    ),
    "test_shared_worker_refuses_case_residue": "restore_sandbox_unsafe",
    "test_restore_access_predicates_match_migrated_functions": (
        "restore_sandbox_unsafe"
    ),
    "test_unsafe_worker_waits_unhealthy_without_taking_a_request": (
        "restore_sandbox_unsafe"
    ),
    "test_documented_reset_recovers_a_refused_sandbox_for_an_honest_restore": (
        "restore_sandbox_unsafe"
    ),
    "test_schedule_selects_latest_complete_backup": "restore_sandbox_unsafe",
}


def restore_sandbox_group(item: pytest.Item) -> str:
    name = item.originalname if isinstance(item, pytest.Function) else item.name
    return RESTORE_SANDBOX_GROUPS.get(name, "restore_sandbox")


@pytest.hookimpl(tryfirst=True)
def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    expensive = []
    remaining = []
    for item in items:
        if (
            "built_runs" in item.fixturenames
            or "rollback_runs" in item.fixturenames
            or item.path.name
            in {
                "test_catalog_job.py",
                "catalog_sources_security_test.py",
                "test_sources.py",
                "test_ops_artifacts.py",
            }
        ):
            # Consumers of one snapshot share one worker's private warehouse
            # template, built once there; each snapshot gets its own worker.
            item.add_marker(pytest.mark.xdist_group(snapshot_group(item)))
        if item.path.name == "restore_test_security_test.py":
            # Cases share their module's sandbox and recovery servers: one worker
            # per server family, so each server starts once.
            # The sandbox family took 494 s on one worker, over the 275 s a group
            # may take (test-architecture D1), so three workers each start one.
            if "sandbox_server" in item.fixturenames:
                item.add_marker(pytest.mark.xdist_group(restore_sandbox_group(item)))
            elif "schema_recovery" in item.fixturenames or (
                "isolated_restore_server" in item.fixturenames
            ):
                item.add_marker(pytest.mark.xdist_group("restore_recovery"))
        if isinstance(item, pytest.Function) and "project_images" in item.fixturenames:
            # Each worker builds the sync project's images once (about 40 s), so
            # their consumers share two workers: startup cases and the rest.
            item.add_marker(
                pytest.mark.xdist_group(
                    "sync_images_startup"
                    if item.path.name == "sync_startup_security_test.py"
                    else "sync_images"
                )
            )
        if isinstance(item, pytest.Function) and "preview_stack" in item.fixturenames:
            # One worker owns the shared API, anfra and preview project.
            item.add_marker(pytest.mark.xdist_group("preview_helpers"))
        if isinstance(item, pytest.Function) and item.originalname == (
            "test_real_template_removal_matches_manifest_and_drops_only_listed_objects"
        ):
            item.add_marker(pytest.mark.xdist_group("removal_duckdb"))
            parameters = item.callspec.params
            group = (
                f"removal_{parameters['job_project']}_{parameters['sample_end_date']}"
            )
            item.add_marker(pytest.mark.xdist_group(group))
            expensive.append(item)
        else:
            if item.path.name == "prune_security_test.py" and isinstance(
                item, pytest.Function
            ):
                kind = item.callspec.params["job_project"]
                item.add_marker(pytest.mark.xdist_group("prune_" + kind))
            remaining.append(item)
    items[:] = expensive + remaining


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(
    call: pytest.CallInfo[None],
    item: pytest.Item,
) -> Generator[None, pluggy.Result[pytest.TestReport]]:
    """A failure keeps its servers' logs: teardown removes the containers."""
    outcome = yield
    report = outcome.get_result()
    if (
        not report.failed
        or call.when == "teardown"
        or item.get_closest_marker("docker") is None
    ):
        return
    names = docker(
        "ps", "--all", "--filter", f"name=^{container_name()}", "--format", "{{.Names}}"
    ).split()
    for name in names:
        logs = subprocess.run(
            ["docker", "logs", "--tail=200", name],
            capture_output=True,
            text=True,
            errors="replace",
            check=False,
        )
        report.sections.append((f"docker logs {name}", logs.stdout + logs.stderr))


@pytest.fixture(scope="session")
def ducklake_extension_folder() -> str:
    """The pinned DuckLake extension, fetched once per machine and checked against
    the digest the jobs image pins (stack/testkit/src/testkit/ducklake.py)."""
    from testkit import ducklake

    return str(ducklake.extension_directory())


@pytest.fixture(autouse=True)
def ducklake_extension(
    ducklake_extension_folder: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Points the runner at it, as the jobs image does with its baked folder."""
    monkeypatch.setenv("MB_DUCKDB_EXTENSION_DIR", ducklake_extension_folder)


@pytest.fixture(autouse=True)
def build_artifacts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "BUILD_ARTIFACTS_URI", (tmp_path.resolve() / "artifacts").as_uri()
    )


def build_lane_quiet_on_a_test_host(*, wait: float = 0) -> bool:
    """Tests that run jobs in the pytest process run on the test host, not in
    the runner's container. On a Linux host the person running the tests is
    often uid 1000, the build lane's uid, so the pytest worker itself reads as
    a busy build lane and every in-process run fails build_lane_not_quiescent;
    macOS skips the check. In-process tests therefore prove nothing about lane
    quiescence on any host. The container tests prove it
    (sync_lane_isolation_security_test.py, uid_boundary_security_test.py)."""
    return True


@pytest.fixture(autouse=True)
def in_process_build_lane(monkeypatch: pytest.MonkeyPatch) -> None:
    if sys.platform == "linux" and os.geteuid() in LANE_UIDS["build"]:
        monkeypatch.setattr(cli, "build_lane_quiet", build_lane_quiet_on_a_test_host)


@pytest.fixture
def runner_scanner_home(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.semgrep_rules import PIN

    original_home = Path.home()
    home = tmp_path_factory.getbasetemp() / (container_name() + "_scanner_home")
    home.mkdir(mode=0o700, exist_ok=True)
    pin = json.loads(PIN.read_text())
    archive = (
        Path(".cache/metrics-book/semgrep-rules") / pin["commit"] / "source.tar.gz"
    )
    if (original_home / archive).is_file() and not (home / archive).exists():
        (home / archive).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(original_home / archive, home / archive)
    # Semgrep atomically replaces its rendered rules; each worker owns its inode.
    monkeypatch.setenv(
        "DOCKER_CONFIG", os.environ.get("DOCKER_CONFIG", str(original_home / ".docker"))
    )
    monkeypatch.setenv("HOME", str(home))


@pytest.fixture(scope="session")
def runner_image_cache(docker_engine: None) -> str:
    return testkit.core_image("jobs")


@pytest.fixture(scope="session")
def runner_image(runner_image_cache: str) -> str:
    return runner_image_cache


@pytest.fixture(scope="session")
def server(testkit_postgres: Database) -> Iterator[Database]:
    """This worker's Postgres, with the stack's roles and the api's migrations."""
    database = testkit_postgres
    # The worker's own login, as the jobs container holds it; no step receives it.
    # Undone at the end, so nothing after this server inherits the password.
    publisher = pytest.MonkeyPatch()
    publisher.setenv(
        "WAREHOUSE_PUBLISHER_DATABASE_URL",
        f"postgresql://warehouse_publisher:{PASSWORDS['warehouse_publisher']}"
        f"@127.0.0.1:{database.port}/warehouse",
    )
    yield database
    publisher.undo()


@pytest.fixture(scope="module")
def jobs_runner(
    runner_image: str,
    server: Database,
    testkit_postgres_network: str,
    tmp_path_factory: pytest.TempPathFactory,
) -> Iterator[runner.Runner]:
    """One jobs container per module whose consoles take production's identity
    path, with the environment the project fixture gives a host console."""
    with runner.runner(
        runner_image,
        tmp_path_factory.mktemp("console"),
        name=f"{container_name()}_console",
        network=testkit_postgres_network,
        environment={
            "DATABASE_URL": server.container_url("jobs_rw"),
            "GIT_SHA": GIT_SHA,
            "MB_SECRETS_PROVIDER": "env",
            "PROJECT_ROOT": "/project",
            "MARTS_URI": "file:///data/marts",
            "BUILD_ARTIFACTS_URI": "file:///data/build/artifacts",
            SECRET_NAME: SECRET_VALUE,
        },
        host_names=("victoriametrics",),
    ) as value:
        yield value


@pytest.fixture
def database(server: Database, monkeypatch: pytest.MonkeyPatch) -> Database:
    """The server with empty run tables, and DATABASE_URL set to jobs_rw's."""
    clear_run_state(server)
    monkeypatch.setenv("DATABASE_URL", server.url("jobs_rw"))
    return server


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Project:
    """A project whose secrets.yml names one secret, set in the environment."""
    root = write_project(tmp_path / "project")
    monkeypatch.setenv("PROJECT_ROOT", str(root))
    monkeypatch.setenv(SECRET_NAME, SECRET_VALUE)
    monkeypatch.setenv("GIT_SHA", GIT_SHA)
    return load_project(root)


@pytest.fixture
def context(database: Database, project: Project) -> Iterator[JobContext]:
    """A context for a manual run of noop, as the runner builds one."""
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        run_id = records.start_run(
            connection, job="noop", trigger="manual", git_sha=GIT_SHA
        )
        assert take_build_lock(connection, 0)
        yield JobContext(
            connection=connection,
            run_id=run_id,
            project=project,
            warehouse=StubWarehouse(),
            git_sha=GIT_SHA,
            args={},
            secret_values=secret_values(project, os.environ),
        )


@contextmanager
def serving(server: Receiver) -> Iterator[Receiver]:
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def receiver() -> Iterator[Receiver]:
    with serving(Receiver()) as server:
        yield server


@pytest.fixture
def container_receiver(testkit_host_address: str) -> Iterator[Receiver]:
    """A receiver a jobs_runner console reaches as victoriametrics."""
    with serving(Receiver(testkit_host_address)) as server:
        yield server


@pytest.fixture(scope="session")
def snapshot_operator(server: Database) -> Iterator[psycopg.Connection]:
    # Clones share one worker-local operator session, never a new relay per test.
    with (
        local_operator_endpoint(server) as port,
        psycopg.connect(
            make_conninfo(server.url("postgres"), port=port), autocommit=True
        ) as connection,
    ):
        yield connection


@pytest.fixture(scope="session")
def project_snapshots() -> dict[str, Snapshot]:
    return {}


@pytest.fixture(params=["duckdb", "postgres"])
def job_project(
    request: pytest.FixtureRequest,
    database: Database,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    project_snapshots: dict[str, Snapshot],
    snapshot_operator: psycopg.Connection,
    tmp_path_factory: pytest.TempPathFactory,
) -> Project:
    """A project holding the fixture dbt project, on each warehouse in turn,
    with the environment the jobs container gives it."""
    state = "rollback" if "rollback_runs" in request.fixturenames else "snapshot"
    if request.path.name == "schema_drop_security_test.py":
        state = "proven"
    if "removed_project" in request.fixturenames:
        state = "removed"
    snapshot_key = request.param + "-" + state
    if snapshot_key not in project_snapshots:
        project_snapshots[snapshot_key] = build_snapshot(
            tmp_path_factory.mktemp("snapshot-" + request.param),
            request.param,
            database,
            state,
            snapshot_operator,
        )
    snapshot = project_snapshots[snapshot_key]
    root = write_project(tmp_path / "project")
    shutil.copytree(snapshot.root / "project", root, dirs_exist_ok=True)
    settings: dict[str, object] = {}
    if request.param == "duckdb":
        (tmp_path / "build").mkdir()
        (tmp_path / "marts").mkdir()
        settings["path"] = str(tmp_path / "build" / "build.duckdb")
        monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    else:
        url = warehouse_url(database)
        empty_warehouse(url)
        monkeypatch.setenv("WAREHOUSE_DATABASE_URL", url)
    stack = yaml.safe_load((root / "stack.yml").read_text())
    stack["warehouse"] = {"type": request.param, "settings": settings}
    (root / "stack.yml").write_text(yaml.safe_dump(stack, sort_keys=False))
    monkeypatch.setenv("PROJECT_ROOT", str(root))
    monkeypatch.setenv("GIT_SHA", GIT_SHA)
    monkeypatch.setenv(SECRET_NAME, SECRET_VALUE)
    project = load_project(root)
    if not request.path.name.endswith("_security_test.py"):
        use_parse_cache(monkeypatch)
    if "built_runs" in request.fixturenames or state == "removed":
        copy_snapshot(snapshot, project, tmp_path, database, snapshot_operator)
    return project


@pytest.fixture
def warehouse(job_project: Project) -> Warehouse:
    return load_warehouse(job_project.stack.warehouse)


@pytest.fixture
def runs(
    job_project: Project, warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
) -> Iterator[Runs]:
    """Runs of the project, recorded as the runner records them, on one
    session that holds the build lock."""
    # A run's tests do not depend on how full the machine is. A test of the floor
    # itself sets its own, or fakes the free bytes.
    monkeypatch.setenv("BUILD_DISK_FLOOR_BYTES", "0")
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        assert take_build_lock(connection, 0)
        yield Runs(connection, job_project, warehouse)


@pytest.fixture
def built_runs(runs: Runs) -> Runs:
    """A private copy of the worker's built and published project and evidence."""
    return runs


@pytest.fixture
def rollback_runs(built_runs: Runs) -> Runs:
    return built_runs


@pytest.fixture
def cached_docs(
    built_runs: Runs,
    project_snapshots: dict[str, Snapshot],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    snapshot = project_snapshots[built_runs.warehouse.type + "-snapshot"]
    use_cached_docs(snapshot, monkeypatch)


@pytest.fixture
def published_context(built_runs: Runs) -> JobContext:
    run_id = built_runs.warehouse.current_run()
    assert run_id is not None
    return JobContext(
        connection=built_runs.connection,
        run_id=run_id,
        project=built_runs.project,
        warehouse=built_runs.warehouse,
        git_sha=GIT_SHA,
        args={},
        secret_values=(),
    )


@pytest.fixture(name="docker")
def docker_command(docker_engine: None) -> Callable[..., str]:
    return docker
