"""Helpers the runner tests share. Fixtures stay in conftest.py; helpers live
here, since `conftest` is not a unique module name once two test folders have
one."""

from __future__ import annotations

import os
import selectors
import socket
import subprocess
import sys
import textwrap
import time
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import BaseRequestHandler, ThreadingTCPServer
from threading import Condition, Thread
from typing import TYPE_CHECKING, Any

import dlt
import psycopg
import yaml
from dlt.common.destination import Destination, TLoaderFileFormat

from metrics_book.project import FORMAT
from metrics_book_runner.context import JobContext
from metrics_book_runner.records import Connection

if TYPE_CHECKING:
    import testkit.postgres as postgres

    from metrics_book.project.syncs import SyncDefinition

REPOSITORY = Path(__file__).resolve().parents[3]
SECRET_NAME = "SOURCES__TEST__TOKEN"
SECRET_VALUE = "test_value_not_a_real_secret_4b9e2d"
GIT_SHA = "0123456789abcdef0123456789abcdef01234567"
MBR = Path(sys.executable).with_name("mbr")


def sync_definition_document(definition: SyncDefinition) -> dict[str, Any]:
    document = asdict(definition)
    if definition.purpose is None:
        document.pop("purpose")
    return document


def create_network(name: str, *, internal: bool = False) -> str:
    # serving_probe imports this inside the jobs image, where testkit is absent.
    from testkit.postgres import create_private_network

    return create_private_network(name, internal=internal)


def clear_run_state(database: postgres.Database) -> None:
    # The migrator owns the tables; jobs_rw may not truncate them.
    with psycopg.connect(database.url("migrator")) as connection:
        # jwks too: an API started later parses every key at boot, and the
        # backup scenarios seed a placeholder key that is not JSON.
        connection.execute(
            "truncate action_send_grant, action_send_result, action_send_row, "
            "action_send_wait, "
            "assistant_request, action_send, action_total, paused, "
            "sync_verification, "
            "audit_event, sync_authorization_request, "
            "sync_caller, sync_grant, sync_quota, alert_check, run, run_step, "
            "policy_tag_lineage, policy_tag_lineage_flag, "
            "policy_tag_lineage_column, publish_intent, "
            "dbt_test_result, catalog_dbt_test, catalog_dbt_test_sql, "
            "catalog_model_test_scope, "
            "job_request, "
            "report_preview, page_preview, page_export, map_tile, map_tile_set, "
            "query_result, query_result_row, "
            "query_result_link, catalog_model_preview, catalog_demo_profile_binding, "
            "catalog_sync, "
            "warehouse_resource_pipeline_receipt, warehouse_resource_pipeline, "
            "warehouse_resource_reservation, warehouse_resource_usage, "
            "warehouse_resource_policy, embedding_usage, jwks, "
            "quality_score, quality_score_day, quality_project_day"
        )
        # A policy tag left here makes the next test's project declare one, and
        # its syncs are then refused for want of a lineage record.
        connection.execute("delete from catalog_node where kind = 'policy_tag'")


# Privileged test setup must enter the container's socket, never open TCP postgres.
SOCKET_RELAY = r"""
use IO::Socket::UNIX;
use IO::Select;
my $socket = IO::Socket::UNIX->new(Peer => '/var/run/postgresql/.s.PGSQL.5432')
    or die $!;
my $ready = IO::Select->new(\*STDIN, $socket);
while (my @inputs = $ready->can_read) {
    for my $input (@inputs) {
        my $count = sysread($input, my $buffer, 65536);
        die $! unless defined $count;
        exit 0 unless $count;
        my $output = fileno($input) == fileno(STDIN) ? $socket : \*STDOUT;
        while (length $buffer) {
            my $written = syswrite($output, $buffer);
            die $! unless $written;
            substr($buffer, 0, $written, '');
        }
    }
}
"""


@contextmanager
def local_operator_endpoint(
    database: postgres.Database, address: str = "127.0.0.1"
) -> Iterator[int]:
    """A relay to the server's operator socket on address, which is
    testkit_host_address when a container is the client."""
    active: dict[subprocess.Popen[bytes], socket.socket] = {}
    errors: list[BaseException] = []
    lock = Condition()

    class Forward(BaseRequestHandler):
        def handle(self) -> None:
            client = self.request
            assert isinstance(client, socket.socket)
            client.settimeout(10)
            with (
                subprocess.Popen(
                    [
                        "docker",
                        "exec",
                        "-i",
                        database.container,
                        "perl",
                        "-e",
                        SOCKET_RELAY,
                    ],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                ) as process,
                selectors.DefaultSelector() as ready,
            ):
                assert process.stdin is not None and process.stdout is not None
                with lock:
                    active[process] = client
                try:
                    ready.register(client, selectors.EVENT_READ)
                    ready.register(process.stdout, selectors.EVENT_READ)
                    while True:
                        for key, _ in ready.select():
                            if key.fileobj is client:
                                block = client.recv(65536)
                                if not block:
                                    process.stdin.close()
                                    assert process.wait(timeout=10) == 0
                                    return
                                process.stdin.write(block)
                                process.stdin.flush()
                            else:
                                block = os.read(process.stdout.fileno(), 65536)
                                if not block:
                                    process.stdin.close()
                                    assert process.wait(timeout=10) == 0
                                    return
                                client.sendall(block)
                finally:
                    with lock:
                        del active[process]
                        lock.notify_all()
                    if process.poll() is None:
                        process.kill()
                        process.wait(timeout=5)

    class Server(ThreadingTCPServer):
        def handle_error(
            self,
            request: socket.socket | tuple[bytes, socket.socket],
            client_address: tuple[str, int],
        ) -> None:
            error = sys.exception()
            assert error is not None
            errors.append(error)

    with Server((address, 0), Forward) as server:
        serving = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1})
        serving.start()
        try:
            yield server.server_address[1]
        finally:
            server.shutdown()
            # Closed clients must drain before teardown kills stalled relays.
            # Otherwise a normal Docker exec exit races its zero-status assertion.
            with lock:
                if not lock.wait_for(lambda: not active, timeout=10):
                    for process in active:
                        process.kill()
            server.server_close()
            serving.join(timeout=10)
            assert not serving.is_alive()
            if errors:
                raise BaseExceptionGroup("Local PostgreSQL relay failed", errors)


def write_project(
    root: Path, *, schedules: Sequence[Mapping[str, object]] | None = None
) -> Path:
    """A project with one secret named in secrets.yml and the given schedules."""
    root.mkdir(parents=True, exist_ok=True)
    stack = {
        "format": FORMAT,
        "name": "runner_test",
        "core": "0.1.0",
        "warehouse": {"type": "duckdb", "settings": {}},
        "secrets": {"provider": "env"},
        "schedules": schedules or [],
        "search": {"provider": "openai", "model": "text-embedding-3-large"},
        "checks": {"off": []},
    }
    (root / "stack.yml").write_text(yaml.safe_dump(stack, sort_keys=False))
    secrets = [
        {
            "name": SECRET_NAME,
            "used_by": ["jobs"],
            "description": "A source token the tests' child processes print",
            "required": True,
            "rotate_days": 90,
        }
    ]
    (root / "secrets.yml").write_text(yaml.safe_dump(secrets, sort_keys=False))
    return root


class StubWarehouse:
    """The Warehouse protocol for tests of the runner core, which build nothing."""

    type = "stub"
    sql_dialect = "duckdb"
    dlt_loader_file_format: TLoaderFileFormat = "jsonl"

    def __init__(self) -> None:
        self.published: list[str] = []

    def monitor_child(self, kind: str) -> None:
        return None

    def engine_limit_mib(self, kind: str) -> None:
        return None

    def bind_run(self, connection: Connection, run_id: str) -> None:
        self.connection, self.run_id = connection, run_id

    def dlt_destination(self, held_bytes: int = 0) -> Destination[Any, Any]:
        return dlt.destinations.duckdb(":memory:")

    def dlt_lake_destination(self, held_bytes: int = 0) -> Destination[Any, Any]:
        return self.dlt_destination(held_bytes)

    def refuse_moved_raw(self, schema: str, *, in_lake: bool) -> None:
        pass

    def refuse_unreadable_served_generation(self, context: object) -> None:
        pass

    def prepare_load(self, schemas: Collection[str]) -> None:
        pass

    def clear_stale_build(self) -> None:
        pass

    def refuse_unsafe_build_file(self) -> None:
        # This warehouse builds in memory, so no project file can replace it.
        pass

    def dbt_target(self) -> dict[str, object]:
        return {"type": "duckdb", "path": ":memory:"}

    def dbt_catalog_target(self, scratch: Path) -> dict[str, object]:
        return self.dbt_target()

    def dlt_read_destination(self) -> Destination[Any, Any] | None:
        return self.dlt_destination()

    def source_tables(self, packages: list[str]) -> object:
        from metrics_book_runner.catalog.sources import destination_tables

        return destination_tables(self.dlt_read_destination(), packages)

    def dbt_environment(self, run_id: str) -> dict[str, str]:
        return {"MB_STUB_RUN_ID": run_id}

    def dbt_catalog_environment(self, run_id: str | None = None) -> dict[str, str]:
        return {"MB_STUB_RUN_ID": run_id or "catalog"}

    def remove_stale_staging(self) -> int:
        return 0

    def prepare_serving(self, manifest_path: Path, out_dir: Path) -> None:
        out_dir.mkdir(parents=True, exist_ok=True)

    def publish(
        self,
        run_id: str,
        *,
        empty: bool = False,
        manifest: Mapping[str, object] | None = None,
        export_models: Collection[str],
    ) -> None:
        self.published.append(run_id)

    def current_run(self) -> str:
        return self.published[-1]

    def rollback_target(self) -> tuple[str, str]:
        return self.published[-1], self.published[-2]

    def rollback(self, *, expected: tuple[str, str] | None = None) -> str:
        self.published.pop()
        return self.published[-1]


def steps(context: JobContext) -> list[dict[str, object]]:
    """The run's recorded steps, oldest first."""
    with context.connection.cursor(row_factory=psycopg.rows.dict_row) as cursor:
        cursor.execute(
            "select * from run_step where run_id = %s order by id", (context.run_id,)
        )
        return cursor.fetchall()


def write_job(project_root: Path, name: str, body: str) -> None:
    """A project job, jobs/<name>.py, whose run(context) is body."""
    jobs = project_root / "jobs"
    jobs.mkdir(exist_ok=True)
    source = "import os\n\n\ndef run(context):\n" + textwrap.indent(body, "    ")
    (jobs / f"{name}.py").write_text(source + "\n")


def mbr(*arguments: str) -> subprocess.Popen[str]:
    return subprocess.Popen(
        [str(MBR), *arguments],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


def wait_until(condition: Callable[[], bool], timeout_seconds: float = 20) -> None:
    deadline = time.monotonic() + timeout_seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.05)


class Receiver(ThreadingHTTPServer):
    """A local HTTP server that keeps what it is sent and answers `status`."""

    def __init__(self, address: str = "127.0.0.1") -> None:
        super().__init__((address, 0), ReceiverHandler)
        self.received: list[tuple[str, dict[str, str], str]] = []
        self.status = 204

    @property
    def url(self) -> str:
        host, port = self.server_address[:2]
        return f"http://{host!s}:{port}"


class ReceiverHandler(BaseHTTPRequestHandler):
    server: Receiver

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length).decode()
        self.server.received.append((self.path, dict(self.headers), body))
        self.send_response(self.server.status)
        self.end_headers()

    def log_message(self, format: str, *args: object) -> None:
        return


def quoted_scope(size: int) -> tuple[str, ...]:
    """Datasets Postgres quotes and escapes, in `size` bytes of text form."""
    from metrics_book_runner.catalog.model_authority import scope_text_bytes

    names = ['a"b\\c d' + "x" * 100 for _ in range(60)] + ["{}", "", "null", "é y"]
    names[0] += "x" * (size - scope_text_bytes(tuple(names)))
    return tuple(names)
