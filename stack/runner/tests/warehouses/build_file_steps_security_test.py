"""What a step leaves at the build file stops the next step before it opens it.

serving_trust_security_test.py covers the worker's own opens. The next load, dbt
build or dbt docs step opens the same files in a child, and a FIFO blocks that open
in C where no deadline reaches it, with the build lock held. So the worker checks
before it starts each of those steps (docs/security/threat_model.md, B5).
"""

import errno
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import duckdb
import psycopg
import pytest
import yaml
from jobs.jobs_support import FIXTURE, Runs, set_net_sales
from runner_support import GIT_SHA, SECRET_NAME, SECRET_VALUE
from saved_rows import SavedRows, table_digests
from testkit.postgres import Database, container_name, docker
from testkit.runner import PYTHON, Console, Runner, runner

from metrics_book.project import Project
from metrics_book_runner.cli import execute
from metrics_book_runner.warehouses import Warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

PIPELINE = Path(__file__).parents[1] / "jobs/fixtures/pipelines/fixture_orders"
# Probe FIFO opens directly while retaining the existing job deadline.
DEADLINE = 90
# What each run of the served project builds, oldest first.
NET_SALES = ("0", "1", "2")
PUBLISH_FIXTURE = """\
from metrics_book_runner.jobs import publish, transform

def run(context):
    transform.run(context)
    publish.run(context)
"""
READ_CURRENT = """\
import json
import sys
from pathlib import Path

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

build, config = map(Path, sys.argv[1:])
warehouse = DuckdbWarehouse(build_path=build, marts=Path('/data/marts'),
                            anfra_config=config)
print(json.dumps(warehouse.current_run()))
"""

# One worker makes the served project once, for every test that takes a copy of it.
pytestmark = pytest.mark.xdist_group("build_file_steps")


def test_fifo_reader_probe_reports_reader_and_closes_writer(tmp_path: Path) -> None:
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    assert not fifo_has_reader(fifo)
    reader = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
    try:
        assert fifo_has_reader(fifo)
        assert os.read(reader, 1) == b""
    finally:
        os.close(reader)
    assert not fifo_has_reader(fifo)


def test_fifo_reader_probe_unblocks_waiting_reader(tmp_path: Path) -> None:
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    with subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import os, sys; "
            "os.close(os.open(sys.argv[1], os.O_RDONLY)); print('opened')",
            str(fifo),
        ],
        stdout=subprocess.PIPE,
        text=True,
    ) as reader:
        try:
            deadline = time.monotonic() + 10
            while not fifo_has_reader(fifo):
                assert reader.poll() is None, "reader exited before opening the FIFO"
                assert time.monotonic() < deadline, "reader did not open the FIFO"
                time.sleep(0.01)
            output, _ = reader.communicate(timeout=10)
            assert (reader.returncode, output) == (0, "opened\n")
        finally:
            if reader.poll() is None:
                reader.kill()
                reader.communicate()


def test_fifo_writer_probe_sees_a_writer_blocked_in_open(tmp_path: Path) -> None:
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    assert not fifo_has_writer(fifo)
    # The probe itself releases the write-open. Keep the writer visible
    # until the probe reads from the FIFO.
    writer = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import os, sys; "
            "descriptor = os.open(sys.argv[1], os.O_WRONLY); "
            "sys.stdin.buffer.read(1); os.close(descriptor)",
            str(fifo),
        ],
        stdin=subprocess.PIPE,
    )
    try:
        deadline = time.monotonic() + 10
        while not fifo_has_writer(fifo):
            assert writer.poll() is None, "writer exited before opening the FIFO"
            assert time.monotonic() < deadline, "writer did not open the FIFO"
            time.sleep(0.01)
        writer.communicate(timeout=10)
        assert writer.returncode == 0
    finally:
        if writer.poll() is None:
            writer.kill()
        writer.communicate(timeout=10)


def test_probes_refuse_a_link_put_in_place_of_the_fifo(tmp_path: Path) -> None:
    target = tmp_path / "target"
    os.mkfifo(target)
    link = tmp_path / "link"
    link.symlink_to(target)
    with pytest.raises(OSError):
        fifo_has_writer(link)


@dataclass(frozen=True)
class ChainedProject:
    project: Project
    warehouse: DuckdbWarehouse
    shared: Path
    worker: Runner | None = None

    def console(self, *arguments: str) -> Console | subprocess.Popen[str]:
        if self.worker is not None:
            return self.worker.console(
                "run",
                *arguments,
                environment={
                    "ANFRA_CONFIG_URI": self.warehouse.anfra_config.as_uri(),
                    # A test does not depend on how full the machine is.
                    "BUILD_DISK_FLOOR_BYTES": "0",
                },
            )
        mbr = Path(sys.executable).with_name("mbr")
        return subprocess.Popen(
            [str(mbr), "run", *arguments],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )

    def current_run(self) -> str | None:
        if self.worker is None:
            return self.warehouse.current_run()
        result = self.worker.identity(
            "--unprivileged",
            PYTHON,
            "-I",
            "-c",
            READ_CURRENT,
            str(self.warehouse.build_path),
            str(self.warehouse.anfra_config),
            input="",
            timeout=15,
        )
        assert result.returncode == 0, result.stderr
        current: object = json.loads(result.stdout)
        assert current is None or isinstance(current, str)
        return current

    def rollback(self, expected_run: str) -> tuple[str, str | None]:
        arguments = {"expected_run_id": expected_run}
        if self.worker is None:
            outcome = execute(
                self.project,
                "rollback",
                trigger="manual",
                arguments=arguments,
                max_wait_seconds=5,
            )
            return outcome.status, outcome.error
        code, output = run_job(
            self, "rollback", "--max-wait-seconds", "5", "--args", json.dumps(arguments)
        )
        assert code == 0, output
        return latest_run("rollback")


def host_chained(
    job_project: Project,
    rollback_runs: Runs,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> ChainedProject:
    rollback_runs.connection.execute("select pg_advisory_unlock_all()")
    shutil.copytree(PIPELINE, job_project.root / "pipelines" / "fixture_orders")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    warehouse = rollback_runs.warehouse
    assert isinstance(warehouse, DuckdbWarehouse)
    return ChainedProject(job_project, warehouse, tmp_path)


SERVING = "/tmp/build-file-serving"


def as_host_root(worker: Runner, *argv: str) -> None:
    """argv in the worker's container with every capability: the fixture's own copies
    keep each file's owner and mode. No console starts this way."""
    docker("exec", "--privileged", "--user=0:0", worker.container, *argv)


@dataclass(frozen=True)
class ServedBuilds:
    """What three real runs of transform and publish left: the volumes of their
    container, the build file's folder and their rows in Postgres."""

    share: Path
    shared: Path
    rows: SavedRows
    image: str

    @property
    def saved(self) -> Path:
        return self.share / "saved"

    @property
    def folders(self) -> dict[str, str]:
        """Each folder of the container, by the name of its saved copy."""
        return {
            "marts": "/data/marts",
            "build": "/data/build",
            "serving": SERVING,
            "shared": str(self.shared),
        }

    def save(self, worker: Runner) -> None:
        self.saved.mkdir()
        for name, folder in self.folders.items():
            as_host_root(worker, "cp", "-a", f"{folder}/.", str(self.saved / name))
        # Every later container has it mounted: no lane may enter it.
        as_host_root(worker, "chown", "0:0", str(self.saved))
        as_host_root(worker, "chmod", "0700", str(self.saved))

    def restore(self, worker: Runner, database: Database) -> None:
        """Gives a new container its own copy. An earlier test could write in the
        build file's folder, so it is removed first. The folder above the saved copy
        is a lane's, which could put another in its place, but none that is root's."""
        info = self.saved.lstat()
        assert (info.st_uid, stat.S_IMODE(info.st_mode)) == (0, 0o700)
        assert stat.S_ISDIR(info.st_mode)
        as_host_root(worker, "rm", "-rf", str(self.shared))
        for name, folder in self.folders.items():
            as_host_root(worker, "cp", "-a", f"{self.saved / name}/.", folder)
        self.rows.restore(database)

    def remove(self) -> None:
        """Removes the saved copy, which is root's and pytest cannot."""
        docker(
            "run",
            "--rm",
            "--network=none",
            "--user=0:0",
            f"--volume={self.share}:{self.share}",
            "--entrypoint=rm",
            self.image,
            "-rf",
            str(self.saved),
        )


@contextmanager
def build_file_worker(
    share: Path, database: Database, image: str, network: str
) -> Iterator[Runner]:
    with runner(
        image,
        share,
        name=f"{container_name()}_build_file",
        network=network,
        environment={
            "DATABASE_URL": database.container_url("jobs_rw"),
            "GIT_SHA": GIT_SHA,
            "MB_SECRETS_PROVIDER": "env",
            "PROJECT_ROOT": "/project",
            "MARTS_URI": "file:///data/marts",
            "BUILD_ARTIFACTS_URI": "file:///data/build/artifacts",
            SECRET_NAME: SECRET_VALUE,
        },
    ) as worker:
        yield worker


def isolated_project(project: Project, worker: Runner, shared: Path) -> ChainedProject:
    build_file = shared / "build/build.duckdb"
    stack_file = project.root / "stack.yml"
    stack = yaml.safe_load(stack_file.read_text())
    stack["warehouse"]["settings"]["path"] = str(build_file)
    stack_file.write_text(yaml.safe_dump(stack, sort_keys=False))
    transform = project.root / "transform"
    shutil.copytree(FIXTURE, transform)
    (transform / "dbt_packages").mkdir()
    warehouse = DuckdbWarehouse(
        build_path=build_file, marts=Path("/data/marts"), anfra_config=Path(SERVING)
    )
    return ChainedProject(project, warehouse, shared, worker)


def build_served(
    share: Path, project: Project, database: Database, image: str, network: str
) -> ServedBuilds:
    before = table_digests(database)
    with build_file_worker(share, database, image, network) as worker:
        # Linux's supported test image runs pytest as the build uid. This
        # shared path lets pytest observe the worker's files on the same kernel.
        shared = worker.folder()
        shared.chmod(0o2770)
        build = shared / "build"
        build.mkdir()
        build.chmod(0o2770)
        info = shared.stat()
        assert (info.st_uid, info.st_gid) == (1000, 1000)
        fixture = isolated_project(project, worker, shared)
        jobs = project.root / "jobs"
        jobs.mkdir()
        publish_fixture = jobs / "build_file_fixture_publish.py"
        publish_fixture.write_text(PUBLISH_FIXTURE)
        for value in NET_SALES:
            set_net_sales(project, value)
            worker.load(project.root)
            code, output = run_job(fixture, publish_fixture.stem)
            assert code == 0, output
        served = ServedBuilds(share, shared, SavedRows.since(database, before), image)
        served.save(worker)
    shutil.rmtree(jobs)
    shutil.rmtree(project.root / "transform")
    return served


@pytest.fixture(scope="session")
def served_builds() -> Iterator[list[ServedBuilds]]:
    builds: list[ServedBuilds] = []
    yield builds
    for served in builds:
        served.remove()


def isolated_chained(
    request: pytest.FixtureRequest,
    project: Project,
    database: Database,
    runner_image: str,
    testkit_postgres_network: str,
    served_builds: list[ServedBuilds],
    tmp_path_factory: pytest.TempPathFactory,
) -> Iterator[ChainedProject]:
    """A project that three real runs have served, in a container of the test's own.
    The runs are made once for each worker; every test gets a copy of what they left."""
    assert request.param == "duckdb"
    engine = (database, runner_image, testkit_postgres_network)
    if not served_builds:
        share = tmp_path_factory.mktemp("build_file")
        served_builds.append(build_served(share, project, *engine))
    (served,) = served_builds
    with build_file_worker(served.share, *engine) as worker:
        served.restore(worker, database)
        fixture = isolated_project(project, worker, served.shared)
        set_net_sales(project, NET_SALES[-1])
        shutil.copytree(PIPELINE, project.root / "pipelines" / "fixture_orders")
        worker.load(project.root)
        yield fixture


# Docker Desktop has a different kernel from pytest. Keep its probes on the
# host, and use a private worker PID namespace where Linux enforces lane checks.
chained = pytest.fixture(isolated_chained if sys.platform == "linux" else host_chained)
WAREHOUSE_FIXTURE = "chained" if sys.platform == "linux" else "job_project"


def open_planted(fifo: Path, flags: int) -> int:
    """Open the planted FIFO itself, never a link or a file put in its place."""
    descriptor = os.open(fifo, flags | os.O_NONBLOCK | os.O_NOFOLLOW)
    if not stat.S_ISFIFO(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        pytest.fail(f"{fifo} is no longer the planted FIFO")
    return descriptor


def fifo_has_reader(fifo: Path) -> bool:
    """A nonblocking write open succeeds only while a reader holds the FIFO."""
    try:
        writer = open_planted(fifo, os.O_WRONLY)
    except OSError as error:
        if error.errno == errno.ENXIO:
            return False
        raise
    os.close(writer)
    return True


def fifo_has_writer(fifo: Path) -> bool:
    """A writer, even one blocked in open, makes a nonblocking read wait, not end."""
    reader = open_planted(fifo, os.O_RDONLY)
    try:
        return os.read(reader, 1) != b""
    except BlockingIOError:
        return True
    finally:
        os.close(reader)


def run_job(
    fixture: ChainedProject,
    job: str,
    *arguments: str,
    fifo: Path | None = None,
    protected: Path | None = None,
) -> tuple[int, str]:
    process = fixture.console(job, *arguments)
    deadline = time.monotonic() + DEADLINE
    try:
        while True:
            if fifo is not None:
                for mode, opened in (
                    ("reading", fifo_has_reader),
                    ("writing", fifo_has_writer),
                ):
                    if opened(fifo):
                        step = {
                            "chain": "fixture_orders",
                            "load": "fixture_orders",
                            "transform": "dbt build",
                            "catalog": "dbt docs generate",
                        }[job]
                        pytest.fail(
                            f"mbr run {job}: step {step} opened FIFO {fifo} for {mode}"
                        )
            if protected is not None and protected.exists():
                pytest.fail(f"mbr run {job} followed the planted link to {protected}")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                pytest.fail(f"mbr run {job} was still running after {DEADLINE} s")
            try:
                output, _ = process.communicate(timeout=min(0.1, remaining))
            except subprocess.TimeoutExpired:
                continue
            code = process.returncode
            assert code is not None
            return code, output
    finally:
        if isinstance(process, Console):
            process.stop(timeout=60)
        elif process.poll() is None:
            # SIGTERM lets the worker end its blocked step; SIGKILL only if it cannot.
            process.terminate()
            try:
                process.communicate(timeout=60)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                try:
                    process.wait(timeout=5)
                finally:
                    if process.stdout is not None:
                        process.stdout.close()


def latest_run(job: str) -> tuple[str, str | None]:
    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        row = connection.execute(
            "select status, error from run where job = %s "
            "order by started_at desc limit 1",
            (job,),
        ).fetchone()
    assert row is not None
    return row


def plant(warehouse: Warehouse, suffix: str, kind: str, protected: Path) -> Path:
    assert isinstance(warehouse, DuckdbWarehouse)
    planted = Path(f"{warehouse.build_path}{suffix}")
    planted.unlink(missing_ok=True)
    if kind == "fifo":
        os.mkfifo(planted)
    else:
        planted.symlink_to(protected)
    return planted


@pytest.mark.parametrize(
    ("suffix", "kind"), [(".wal", "fifo"), ("", "fifo"), (".wal", "link")]
)
# Only DuckDB opens a file the build volume holds; Postgres refuses nothing.
@pytest.mark.parametrize(WAREHOUSE_FIXTURE, ["duckdb"], indirect=True)
def test_a_plant_at_the_build_file_fails_the_next_chain_at_once_and_rollback_still_runs(
    chained: ChainedProject,
    suffix: str,
    kind: str,
) -> None:
    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        first, second = connection.execute(
            "select id::text from run order by started_at desc limit 2"
        ).fetchall()[::-1]
    assert chained.current_run() == second[0]
    protected = chained.shared / "protected"
    planted = plant(chained.warehouse, suffix, kind, protected)

    code, output = run_job(
        chained,
        "chain",
        fifo=planted if kind == "fifo" else None,
        protected=protected,
    )

    status, error = latest_run("chain")
    assert (code, status) == (1, "failed"), output
    assert error is not None and error.startswith(
        "WarehouseError: build_file_unsafe"
    ), error
    assert not protected.exists()
    rollback_status, rollback_error = chained.rollback(second[0])
    assert rollback_status == "passed", rollback_error
    assert chained.current_run() == first[0]


@pytest.mark.parametrize("job", ["load", "transform", "catalog"])
@pytest.mark.parametrize(WAREHOUSE_FIXTURE, ["duckdb"], indirect=True)
def test_each_job_that_starts_a_step_on_the_build_file_refuses_a_fifo_first(
    chained: ChainedProject, job: str
) -> None:
    built = chained.current_run()
    assert built is not None
    planted = plant(chained.warehouse, ".wal", "fifo", chained.shared / "protected")

    code, output = run_job(chained, job, fifo=planted)

    status, error = latest_run(job)
    assert (code, status) == (1, "failed"), output
    assert error is not None and error.startswith(
        "WarehouseError: build_file_unsafe"
    ), error
    assert chained.current_run() == built


@pytest.mark.parametrize(WAREHOUSE_FIXTURE, ["duckdb"], indirect=True)
def test_a_load_opens_no_other_file_for_what_dbt_leaves(
    chained: ChainedProject,
) -> None:
    """The real lane: dbt builds, then a pipeline loads. The file stands in for what
    only the load may read."""
    root = chained.project.root
    shutil.copytree(PIPELINE, root / "pipelines" / "test")
    held = chained.shared / "held.txt"
    held.write_text(SECRET_VALUE)
    project_file = root / "transform" / "dbt_project.yml"
    settings = yaml.safe_load(project_file.read_text())
    settings["on-run-start"] = [
        "create or replace macro main.read_json(path) as table "
        "select content as order_id, 'l' as _dlt_load_id, 'i' as _dlt_id "
        f"from read_text('{held}')"
    ]
    project_file.write_text(yaml.safe_dump(settings, sort_keys=False))
    if chained.worker is not None:
        chained.worker.load(root)
    for job in ("load", "transform"):
        code, output = run_job(chained, job)
        assert code == 0, output
    with duckdb.connect(str(chained.warehouse.build_path), read_only=True) as build:
        stored = build.execute(
            "select function_name from duckdb_functions() "
            "where database_name = current_database() and function_name = 'read_json'"
        )
        assert stored.fetchall() == [("read_json",)]

    code, output = run_job(chained, "load")

    assert SECRET_VALUE not in output
    with duckdb.connect(str(chained.warehouse.build_path), read_only=True) as build:
        rows = build.execute("select order_id from raw_test.orders").fetchall()
    assert SECRET_VALUE not in str(rows)
    assert code == 1, output
    assert "disabled by configuration" in output, output
