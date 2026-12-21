"""Worker-local Postgres with the stack's initializer and API migrations."""

import hashlib
import os
import secrets
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass

import psycopg
import yaml

from metrics_book.dev.test_resources import owned_arguments
from testkit.cache import CHECKOUT
from testkit.names import checkout_id, label
from testkit.planted import planted

DRIZZLE = CHECKOUT / "apps" / "api" / "drizzle"
INIT_SCRIPTS = CHECKOUT / "stack" / "postgres" / "init"
# Throwaway credentials for these local test servers, never user credentials.
PASSWORDS = {
    "postgres": "postgres_test",
    "migrator": "migrator_test",
    "api_rw": "api_rw_test",
    "audit_writer": "audit_writer_test",
    "jobs_rw": "jobs_rw_test",
    "warehouse": "warehouse_test",
    "warehouse_reader": "warehouse_reader_test",
}
TEST_WAIT_SECONDS = 300


def postgres_image() -> str:
    """The image stack/compose.yml pins, so tests run the server production runs."""
    compose = yaml.safe_load((CHECKOUT / "stack" / "compose.yml").read_text())
    image: str = compose["services"]["postgres"]["image"]
    return image


def container_name() -> str:
    """One namespace per checkout, test run and pytest worker."""
    run = os.environ.get("MB_TEST_DOCKER_RUN_ID") or os.environ.get(
        "PYTEST_XDIST_TESTRUNUID", str(os.getpid())
    )
    run_id = hashlib.sha256(run.encode()).hexdigest()[:6]
    worker = os.environ.get("PYTEST_XDIST_WORKER", "main")
    return label("mb_runner_test", checkout_id(CHECKOUT), run_id, worker)


DOCKER_TIMEOUT_SECONDS = 60.0
DOCKER_BUILD_TIMEOUT_SECONDS = 600.0


def _run_name(arguments: tuple[str, ...]) -> str | None:
    for index, argument in enumerate(arguments):
        if argument == "--name":
            return arguments[index + 1]
        if argument.startswith("--name="):
            return argument.removeprefix("--name=")
    return None


def _remove_late_run(
    client: subprocess.Popen[str], name: str, failure: Exception
) -> None:
    """Remove a timed-out run's container, which holds the volumes it mounts.

    Killing the client is not enough: the daemon finishes the requests already
    sent, so the container can appear, or start, after the kill, and --rm never
    removes one that did not start. A client still waiting means a request may
    still be open, so remove by name until it exits."""
    remove = ("rm", "--force", "--volumes", name)
    deadline = time.monotonic() + DOCKER_TIMEOUT_SECONDS
    while client.poll() is None and time.monotonic() < deadline:
        # Not there yet, or --rm is already removing it: try again.
        with suppress(RuntimeError):
            docker(*remove)
        with suppress(subprocess.TimeoutExpired):
            client.communicate(timeout=1)
    if client.poll() is None:
        client.kill()
        client.wait()
        failure.add_note(f"the daemon never answered, so {name} may still appear")
    # A detached run's client exits and leaves its container.
    try:
        docker(*remove)
    except RuntimeError as error:
        failure.add_note(f"removing {name} also failed: {error}")


def _run_client(
    arguments: tuple[str, ...], argv: list[str], timeout: float
) -> subprocess.CompletedProcess[str]:
    """subprocess.run for `docker run`, which removes the container on timeout."""
    with subprocess.Popen(
        argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    ) as client:
        try:
            stdout, stderr = client.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            failure = RuntimeError(f"docker run timed out after {timeout}s")
            if name := _run_name(arguments):
                _remove_late_run(client, name, failure)
            raise failure from None
        finally:
            if client.poll() is None:
                client.kill()
    return subprocess.CompletedProcess(argv, client.returncode, stdout, stderr)


def docker(*arguments: str, timeout: float | None = None) -> str:
    """Runs one docker command. `timeout` is for a `docker run` whose container
    does a test's whole workload, which the CLI deadline does not cover."""
    from docker_test_support import record_resource

    record_resource("namespace", container_name().rsplit("_", 1)[0])
    if timeout is None:
        timeout = (
            DOCKER_BUILD_TIMEOUT_SECONDS
            if arguments[0] == "build"
            else DOCKER_TIMEOUT_SECONDS
        )
    argv = ["docker", *owned_arguments(arguments)]
    try:
        if arguments[0] == "run":
            completed = _run_client(arguments, argv, timeout)
        else:
            completed = subprocess.run(
                argv, capture_output=True, text=True, check=False, timeout=timeout
            )
    except subprocess.TimeoutExpired:
        raise RuntimeError(
            f"docker {arguments[0]} timed out after {timeout}s"
        ) from None
    if completed.returncode != 0:
        raise RuntimeError(
            f"docker {arguments[0]} exited with {completed.returncode}: "
            f"{completed.stderr.strip()}"
        )
    return completed.stdout.strip()


def published_port(
    container: str, port: str = "5432/tcp", timeout: float = TEST_WAIT_SECONDS
) -> int:
    deadline = time.monotonic() + timeout
    while True:
        running, exit_code, oom = docker(
            "inspect",
            "--format",
            "{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}",
            container,
        ).split()
        if running != "true":
            logs = subprocess.run(
                ["docker", "logs", "--tail=200", container],
                capture_output=True,
                text=True,
                errors="replace",
                check=False,
            )
            raise RuntimeError(
                f"{container} stopped: exit_code={exit_code} oom_killed={oom} "
                f"logs: {logs.stdout}{logs.stderr}"
            )
        try:
            return int(docker("port", container, port).rsplit(":", 1)[1])
        except RuntimeError:
            if time.monotonic() >= deadline:
                raise
        time.sleep(0.2)


@dataclass(frozen=True)
class Database:
    container: str
    port: int
    # HBA leaves operator access socket-only; recovery tests supply this relay.
    operator_port: int | None = None
    dbname: str = "metrics_book"

    def url(self, role: str) -> str:
        port = (
            self.operator_port
            if role == "postgres" and self.operator_port
            else self.port
        )
        return f"postgresql://{role}:{PASSWORDS[role]}@127.0.0.1:{port}/{self.dbname}"

    @property
    def network_alias(self) -> str:
        """The server's name on a network from joined(). Container names
        exceed DNS's 63-character label limit, so the alias is a short digest."""
        return "pg-" + hashlib.sha256(self.container.encode()).hexdigest()[:12]

    def container_url(self, role: str, dbname: str | None = None) -> str:
        """The URL a container reaches this server at once both are on a
        network from joined(). A Linux engine cannot route a container to a
        port published on the host's 127.0.0.1, which is all url() names.
        dbname picks another database on the server, such as warehouse."""
        return (
            f"postgresql://{role}:{PASSWORDS[role]}@{self.network_alias}:5432/"
            f"{dbname or self.dbname}"
        )

    def in_container(self, url: str) -> str:
        """url, a URL of this server's published port with any role and
        database, rewritten to the address container_url() uses."""
        published = f"@127.0.0.1:{self.port}/"
        if published not in url:
            raise ValueError("not a URL of this server's published port")
        return url.replace(published, f"@{self.network_alias}:5432/")


@contextmanager
def joined(network: str, *databases: Database) -> Iterator[None]:
    """Connects each server to an existing network until the block ends.

    Every server is disconnected however the block ends. When the block
    raised, its exception carries any disconnect failure as a note; otherwise
    the first disconnect failure is raised."""
    connected: list[Database] = []

    def disconnect() -> list[RuntimeError]:
        failures = []
        for database in connected:
            try:
                docker("network", "disconnect", "--force", network, database.container)
            except RuntimeError as error:
                failures.append(error)
        return failures

    try:
        for database in databases:
            docker(
                "network",
                "connect",
                f"--alias={database.network_alias}",
                network,
                database.container,
            )
            connected.append(database)
        yield
    except BaseException as error:
        for failure in disconnect():
            error.add_note(f"network disconnect also failed: {failure}")
        raise
    failures = disconnect()
    if failures:
        raise failures[0]


PRIVATE_NETWORK_ATTEMPTS = 8
PRIVATE_NETWORK_OVERLAP = "pool overlaps with other one on this address space"


def private_network_subnet(name: str, attempt: int) -> str:
    """Return a private /28 subnet candidate for a disposable test network."""
    seed = name if attempt == 0 else f"{name}/{attempt}"
    first, second, block = hashlib.sha256(seed.encode()).digest()[:3]
    return f"10.{first}.{second}.{block // 16 * 16}/28"


def create_private_network(name: str, *, internal: bool = False) -> str:
    """Atomically reserve a small private subnet and return its Docker network ID."""
    attempt = 0
    while True:
        subnet = private_network_subnet(name, attempt)
        try:
            return docker(
                "network",
                "create",
                f"--subnet={subnet}",
                *(["--internal"] if internal else []),
                name,
            )
        except RuntimeError as error:
            attempt += 1
            if (
                attempt >= PRIVATE_NETWORK_ATTEMPTS
                or PRIVATE_NETWORK_OVERLAP not in str(error).lower()
            ):
                raise


@contextmanager
def container_network(database: Database) -> Iterator[str]:
    """A new network with the server on it, removed when the block ends."""
    # Not "_net": the restore harness names its internal sandbox network so.
    network = f"{database.container}_pgnet_{secrets.token_hex(4)}"
    network_id = create_private_network(network)
    try:
        with joined(network_id, database):
            yield network
    finally:
        docker("network", "rm", network_id)


# Maintenance roles use throwaway test credentials shared by the worker fixture.
MAINTENANCE_ROLES = (
    "warehouse_diagnostics",
    "benchmark_owner",
    "restore_owner",
    "backup_reader",
    "postgres_exporter",
    "warehouse_publisher",
)


def start_database(
    *,
    name: str | None = None,
    pids_limit: int | None = None,
    init: bool = False,
    memory: str | None = None,
    settings: tuple[str, ...] = (),
    migrated: bool = True,
) -> Database:
    """migrated=False leaves the migrations to the api's own migration step.
    settings are server settings, such as "max_wal_size=64MB"."""
    name = name or container_name()
    if docker("ps", "--all", "--quiet", "--filter", f"name=^{name}$"):
        docker("rm", "--force", "--volumes", name)
    passwords = {role: secrets.token_hex(24) for role in MAINTENANCE_ROLES} | PASSWORDS
    environment = [
        f"--env={role.upper()}_PASSWORD={password}"
        for role, password in passwords.items()
    ]
    try:
        docker(
            "run",
            "--detach",
            *([f"--pids-limit={pids_limit}"] if pids_limit is not None else []),
            *(["--init"] if init else []),
            *([f"--memory={memory}"] if memory is not None else []),
            f"--name={name}",
            "--publish=127.0.0.1::5432",
            *environment,
            f"--volume={INIT_SCRIPTS}:/docker-entrypoint-initdb.d:ro",
            # In memory, so every session starts from the init scripts.
            "--tmpfs=/var/lib/postgresql",
            postgres_image(),
            *(part for setting in settings for part in ("-c", setting)),
        )
        port = published_port(name)
        database = Database(name, port)
        wait_for(database)
        if migrated:
            migrate(database)
        return database
    except BaseException:
        docker("rm", "--force", "--volumes", name)
        raise


@contextmanager
def planted_database(name: str, *, migrated: bool = True) -> Iterator[Database]:
    """A server of its own whose every login's password is planted(role), so a test
    can look for each wherever it must not appear. No other server's URL is right
    while it runs."""
    original = PASSWORDS.copy()
    PASSWORDS.update({role: planted(role) for role in (*PASSWORDS, *MAINTENANCE_ROLES)})
    try:
        database = start_database(name=name, migrated=migrated)
        try:
            yield database
        finally:
            docker("rm", "--force", "--volumes", database.container)
    finally:
        PASSWORDS.clear()
        PASSWORDS.update(original)


def wait_for(database: Database, timeout_seconds: float = 60) -> None:
    # Over TCP, which the image opens only after the init scripts have run.
    deadline = time.monotonic() + timeout_seconds
    while True:
        ready = subprocess.run(
            ["docker", "exec", database.container, "pg_isready", "--host=127.0.0.1"],
            capture_output=True,
            check=False,
        )
        if ready.returncode == 0:
            return
        if time.monotonic() > deadline:
            raise RuntimeError(f"{database.container} not ready in {timeout_seconds}s")
        time.sleep(0.5)


def every_row(database: Database) -> str:
    """Every row of every table of the app database, audit_event's too, as text."""
    return docker(
        "exec",
        database.container,
        "pg_dump",
        "--username=postgres",
        "--data-only",
        database.dbname,
    )


def logs(container: str) -> str:
    """Everything the container has printed, on either stream."""
    return subprocess.run(
        ["docker", "logs", container],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        check=True,
    ).stdout


def migrate(database: Database) -> None:
    """Applies the api's migrations in order, as the migrator, like the api does."""
    with psycopg.connect(database.url("migrator")) as connection:
        for path in sorted(DRIZZLE.glob("*.sql")):
            for statement in path.read_text().split("--> statement-breakpoint"):
                if statement.strip():
                    connection.execute(statement.encode())
