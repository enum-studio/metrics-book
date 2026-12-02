import json
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

import pytest
from bigquery_support import OWNER_EMAIL
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client
from requests import PreparedRequest, Response
from requests.adapters import HTTPAdapter

from metrics_book_runner.warehouses import cloud_sql
from metrics_book_runner.warehouses.bigquery import GoogleBigQueryDriver


def test_production_driver_sends_a_server_query_deadline(emulator: Client) -> None:
    jobs = []

    def record(response: Response, **kwargs: object) -> None:
        if response.request.method == "POST" and urlsplit(
            response.request.url
        ).path.endswith("/queries"):
            jobs.append(json.loads(response.request.body))

    emulator._http.hooks["response"].append(record)
    try:
        driver = GoogleBigQueryDriver(
            emulator,
            maximum_bytes_billed=123456,
            owner_email=OWNER_EMAIL,
            job_timeout_seconds=37,
        )
        assert driver.query("select 1") == [(1,)]
        assert jobs[0]["jobTimeoutMs"] == "37000"
    finally:
        emulator._http.hooks["response"].remove(record)


def test_production_timeouts_reach_metadata_updates_and_table_reads(
    emulator: Client,
) -> None:
    from google.api_core.client_options import ClientOptions
    from google.auth.credentials import AnonymousCredentials
    from google.cloud.bigquery import SchemaField, Table

    timeouts: list[object] = []

    class RecordingAdapter(HTTPAdapter):
        def send(self, request: PreparedRequest, **kwargs: Any) -> Response:
            timeouts.append(kwargs.get("timeout"))
            return super().send(request, **kwargs)

    with Client(
        project="test",
        credentials=AnonymousCredentials(),
        client_options=ClientOptions(api_endpoint=emulator._connection.API_BASE_URL),
    ) as client:
        client._http.mount("http://", RecordingAdapter())
        driver = GoogleBigQueryDriver(
            client,
            maximum_bytes_billed=123456,
            owner_email=OWNER_EMAIL,
            job_timeout_seconds=2,
        )
        driver.create_dataset("marts", "EU", {})
        driver.create_dataset("source", "EU", {})
        emulator.create_table(
            Table("test.source.fct", schema=[SchemaField("value", "INT64")])
        )
        driver.label_dataset("source", {"mb_run": "true"})
        driver.dataset_labels("source")
        driver.authorize_dataset("source", "marts")
        driver.grant_reader("marts", "reader@test")
        assert driver.dataset_exists("source")
        assert driver.list_datasets()
        assert driver.list_tables("source")
        driver.query(cloud_sql.bigquery_view("source", "fct", "marts"))
        assert driver.dataset_owned("marts")
        driver.delete_dataset("marts")
        driver.delete_dataset("source")
    assert len(timeouts) >= 17
    assert all(timeout == 2 for timeout in timeouts), timeouts


@pytest.fixture(scope="module")
def silent_endpoint() -> Iterator[str]:
    finished = threading.Event()

    class SilentHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            finished.wait(10)

        def do_POST(self) -> None:
            if self.path.startswith("/conflict/"):
                payload = b'{"error":{"code":409,"message":"duplicate job"}}'
                self.send_response(409)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            else:
                self.do_GET()

        def do_PATCH(self) -> None:
            self.do_GET()

        def do_DELETE(self) -> None:
            self.do_GET()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), SilentHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        finished.set()
        server.shutdown()
        server.server_close()
        thread.join(2)


CALLS = [
    "dataset_exists('marts')",
    "create_dataset('marts', 'EU', {})",
    "dataset_labels('marts')",
    "label_dataset('marts', {})",
    "delete_dataset('marts')",
    "list_datasets()",
    "list_tables('marts')",
    "dataset_owned('marts')",
    "dry_run('select 1')",
    "authorize_dataset('marts', 'serving')",
    "grant_reader('marts', 'r@test')",
    "list_routines('marts')",
    "list_models('marts')",
    "query('select 1')",
    "conflict:dry_run('select 1')",
]


@pytest.fixture(scope="module")
def deadline_results(silent_endpoint: str) -> dict[str, str | None]:
    # Observe the real HTTP adapter so cold imports and host load cannot change
    # the proof of the production client's request and retry budgets.
    script = f"""
import json
import traceback
from concurrent.futures import ThreadPoolExecutor
from google.api_core.client_options import ClientOptions
from google.api_core.exceptions import GoogleAPICallError, RetryError
from google.auth.credentials import AnonymousCredentials
from google.cloud.bigquery import Client
from requests.adapters import HTTPAdapter
from requests.exceptions import Timeout
from metrics_book_runner.warehouses import WarehouseRefusal
from metrics_book_runner.warehouses.bigquery import GoogleBigQueryDriver
def check(call):
    endpoint = {silent_endpoint!r}
    if call.startswith('conflict:'):
        endpoint += '/conflict'
        call = call.removeprefix('conflict:')
    with Client(project='test', credentials=AnonymousCredentials(),
        client_options=ClientOptions(api_endpoint=endpoint)) as client:
        timeouts = []
        class RecordingAdapter(HTTPAdapter):
            def send(self, request, **kwargs):
                timeouts.append(kwargs.get('timeout'))
                return super().send(request, **kwargs)
        client._http.mount('http://', RecordingAdapter())
        driver = GoogleBigQueryDriver(client, maximum_bytes_billed=123456,
            owner_email='owner@test', job_timeout_seconds=2)
        try:
            eval('driver.' + call)
        except (GoogleAPICallError, RetryError, Timeout, WarehouseRefusal):
            assert timeouts, 'the production client never reached its HTTP transport'
        else:
            raise AssertionError('silent endpoint unexpectedly returned')
        assert timeouts and all(
            value == driver.job_timeout_seconds for value in timeouts
        ), timeouts
        assert driver.retry.deadline == driver.job_timeout_seconds

def observe(call):
    try:
        check(call)
    except Exception:
        return call, traceback.format_exc()
    return call, None

with ThreadPoolExecutor(max_workers={len(CALLS)}) as executor:
    print(json.dumps(dict(executor.map(observe, {CALLS!r}))))
"""
    result = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    if result.returncode != 0:
        return {call: result.stderr for call in CALLS}
    results: dict[str, str | None] = json.loads(result.stdout)
    return results


@pytest.mark.parametrize("call", CALLS)
def test_production_client_deadline_bounds_silent_sockets(
    deadline_results: dict[str, str | None], call: str
) -> None:
    assert deadline_results[call] is None, f"{call}: {deadline_results[call]}"
