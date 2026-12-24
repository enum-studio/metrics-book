import json
import os
import time
from collections.abc import Iterator, Mapping
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from google.api_core.client_options import ClientOptions
from google.auth.credentials import AnonymousCredentials
from google.cloud.bigquery import (
    Client,
    SchemaField,
    Table,
)
from requests import PreparedRequest, Response
from requests.adapters import HTTPAdapter
from testkit.dbt import run_dbt
from testkit.postgres import container_name, docker

from metrics_book.project import WarehouseConfig
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses.bigquery import (
    BigQueryDriver,
    BigQueryWarehouse,
    GoogleBigQueryDriver,
)

IMAGE = (
    "ghcr.io/goccy/bigquery-emulator:0.8.1@sha256:"
    "f4e428d265a93dc5ce36c294e1c584c7c9b384117d47ab8ddbb63d8d50b7f393"
)
OWNER_EMAIL = "owner@test.iam.gserviceaccount.com"


def throwaway_service_account() -> dict[str, str]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return {
        "type": "service_account",
        "project_id": "test",
        "private_key_id": "throwaway",
        "private_key": key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode(),
        "client_email": OWNER_EMAIL,
        "token_uri": "https://oauth2.googleapis.com/token",
    }


def parse_profile(
    root: Path, environment: Mapping[str, str], *, sql: str = "select 1 as number"
) -> int:
    (root / "dbt_project.yml").write_text(
        "name: profile_test\nversion: '1.0'\nprofile: metrics_book\n"
    )
    (root / "models").mkdir()
    (root / "models/one.sql").write_text(sql)
    return run_dbt(
        "parse",
        "--no-partial-parse",
        "--project-dir",
        str(root),
        "--profiles-dir",
        str(root),
        environment={**os.environ, **environment},
        check=False,
        timeout=60,
    ).returncode


class BoundedEmulatorClient(Client):
    context: JobContext
    container: str

    def _call_api(self, retry: Any, **kwargs: Any) -> Any:
        kwargs["timeout"] = 10
        return super()._call_api(None, **kwargs)


class EmulatorDriver(GoogleBigQueryDriver):
    def list_routines(self, dataset: str) -> tuple[str, ...]:
        from metrics_book_runner.warehouses.cloud_sql import refuse_name

        # v0.8.1 cannot create or list routines or models. These fixtures contain
        # tables and views only. Foreign routine/model detection needs the
        # real-account run.
        refuse_name(dataset)
        return ()

    def list_models(self, dataset: str) -> tuple[str, ...]:
        from metrics_book_runner.warehouses.cloud_sql import refuse_name

        refuse_name(dataset)
        return ()


class EmulatedWarehouse(BigQueryWarehouse):
    def __init__(self, config: WarehouseConfig, client: Client) -> None:
        super().__init__(config)
        assert isinstance(client, BoundedEmulatorClient)
        self.bind_run(client.context.connection, client.context.run_id)
        self.client = client

    def _driver(self) -> BigQueryDriver:
        return EmulatorDriver(
            self.client,
            maximum_bytes_billed=self.maximum_bytes_billed,
            owner_email=OWNER_EMAIL,
            job_timeout_seconds=self.job_timeout_seconds,
        )


@contextmanager
def start_emulator() -> Iterator[BoundedEmulatorClient]:
    name = container_name() + "_bigquery_" + uuid4().hex[:8]
    docker(
        "run",
        "--detach",
        "--pids-limit",
        "512",
        "--init",
        "--name",
        name,
        "--memory",
        "1g",
        "--cpus",
        "1",
        # Collect before Docker kills the emulator at its memory cap.
        "--env",
        "GOMEMLIMIT=768MiB",
        "--env",
        "GOGC=50",
        "--publish",
        "127.0.0.1::9050",
        IMAGE,
        "--project=test",
    )
    try:
        port = docker("port", name, "9050/tcp").rsplit(":", 1)[1]
        with BoundedEmulatorClient(
            project="test",
            credentials=AnonymousCredentials(),
            client_options=ClientOptions(api_endpoint=f"http://127.0.0.1:{port}"),
        ) as client:
            client.container = name
            deadline = time.monotonic() + 45
            while True:
                try:
                    list(client.list_datasets(retry=None, timeout=1))
                    break
                except Exception:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.2)
            yield client
    finally:
        docker("rm", "--force", "--volumes", name)


class ModuleEmulator:
    def __init__(self) -> None:
        self.stack = ExitStack()
        self.client: BoundedEmulatorClient | None = None
        self.tests = 0

    def reset(self, context: JobContext) -> BoundedEmulatorClient:
        if self.tests % 20 == 0:
            self.stack.close()
            self.client = self.stack.enter_context(start_emulator())
        assert self.client is not None
        self.tests += 1
        self.client._http.hooks["response"].clear()
        # Each test starts with a fresh catalog, including query-job datasets.
        for dataset in self.client.list_datasets(include_all=True, timeout=10):
            self.client.delete_dataset(dataset, delete_contents=True, timeout=10)
        assert list(self.client.list_datasets(include_all=True, timeout=10)) == []
        self.client.context = context
        return self.client


MODULE_EMULATOR = pytest.StashKey[ModuleEmulator]()


@pytest.fixture
def emulator(context: JobContext, request: pytest.FixtureRequest) -> Client:
    # Own the container at module scope without requiring each importing test
    # module (including security tests and jobs) to register another fixture.
    module = request.node.getparent(pytest.Module)
    assert module is not None
    resource: ModuleEmulator
    if MODULE_EMULATOR not in module.stash:
        resource = ModuleEmulator()
        module.stash[MODULE_EMULATOR] = resource

        def close() -> None:
            try:
                resource.stack.close()
            finally:
                del module.stash[MODULE_EMULATOR]

        module.addfinalizer(close)
    resource = module.stash[MODULE_EMULATOR]
    return resource.reset(context)


CONFIG = WarehouseConfig(
    "bigquery",
    {
        "project": "test",
        "location": "EU",
        "max_bytes_billed_per_query": 123456,
        "max_chain_runs_per_day": 3,
        "job_timeout_seconds": 10,
    },
)


def build(warehouse: EmulatedWarehouse, run_id: str, value: int, *names: str) -> None:
    from metrics_book_runner.warehouses.run_schemas import run_schema

    schema = run_schema(run_id)
    warehouse.prepare_datasets(run_id, (), ())
    for name in names:
        table = Table(f"test.{schema}.{name}", schema=[SchemaField("value", "INT64")])
        warehouse.client.delete_table(table, not_found_ok=True, timeout=10)
        warehouse.client.create_table(table, timeout=10)
        assert warehouse.client.insert_rows_json(table, [{"value": value}]) == []


class FailingDriver:
    def __init__(
        self,
        driver: BigQueryDriver,
        method: str,
        count: int,
        prefix: str = "",
        failure: Exception | None = None,
    ) -> None:
        from threading import Lock

        self.driver, self.method, self.count, self.prefix = (
            driver,
            method,
            count,
            prefix,
        )
        self.lock = Lock()
        self.failure = RuntimeError("injected crash") if failure is None else failure

    def __getattr__(self, name: str) -> Any:
        def call(*args: Any, **kwargs: Any) -> Any:
            with self.lock:
                if name == self.method and (
                    not self.prefix or args[0].startswith(self.prefix)
                ):
                    self.count -= 1
                    if self.count == 0:
                        raise self.failure
            return getattr(self.driver, name)(*args, **kwargs)

        return call


class EffectDriver:
    def __init__(
        self,
        driver: BigQueryDriver,
        prefix: str,
        effect: Any,
        *,
        method: str = "query",
        count: int = 1,
    ) -> None:
        self.driver, self.prefix, self.effect = driver, prefix, effect
        self.method, self.count = method, count
        self.applied = False
        self.writes_after_effect: list[str] = []

    def __getattr__(self, name: str) -> Any:
        def call(*args: Any, **kwargs: Any) -> Any:
            if self.applied and (
                name
                in {
                    "create_dataset",
                    "delete_dataset",
                }
                or (name == "query" and not args[0].startswith("select "))
            ):
                self.writes_after_effect.append(f"{name}: {args[0]}")
            result = getattr(self.driver, name)(*args, **kwargs)
            if (
                name == self.method
                and not self.applied
                and args[0].startswith(self.prefix)
            ):
                self.count -= 1
                if self.count == 0:
                    self.applied = True
                    self.effect()
            return result

        return call


INSTALLATION = "11111111-1111-4111-8111-111111111111"


class AppDatabase:
    """The app database's answers to a warehouse that needs no container: the
    installation's id, the publishes and whether the run holds its locks."""

    def __init__(self) -> None:
        self.installation: str | None = INSTALLATION
        self.locked = True
        self.published: list[str] = []
        self.forgotten: set[str] = set()

    def execute(self, statement: str, parameters: Any = None) -> "AppDatabase":
        if "public.installation" in statement:
            self.rows = [(self.installation,)] if self.installation else []
        elif "from run_step" in statement:
            self.rows = [
                (number, "publish", {"run_id": run_id})
                for number, run_id in enumerate(self.published)
            ]
        elif "pg_locks" in statement:
            self.rows = [(self.locked,)]
        elif statement == "select 1 from run where id = %s":
            self.rows = [] if parameters[0] in self.forgotten else [(1,)]
        else:
            raise AssertionError(f"unexpected statement: {statement}")
        return self

    def fetchone(self) -> Any:
        return self.rows[0] if self.rows else None

    def __iter__(self) -> Iterator[Any]:
        return iter(self.rows)


class RecordedBigQuery(HTTPAdapter):
    """The dataset, table and copy job part of BigQuery's REST API, in memory, so
    the production driver runs against exact requests without the emulator."""

    ROOT = "/bigquery/v2/projects/test"

    def __init__(self) -> None:
        super().__init__()
        self.datasets: dict[str, dict[str, Any]] = {}
        self.tables: dict[tuple[str, str], dict[str, Any]] = {}
        self.jobs: dict[str, dict[str, Any]] = {}
        self.requests: list[tuple[str, str, Any]] = []
        self.timeouts: list[object] = []
        # Statuses to answer the next job submissions with after taking the job.
        self.lost_answers: list[int] = []
        self.polls_until_done = 0
        self.job_error: dict[str, str] | None = None
        # The answer to a query: its columns' names and types, and its rows as text.
        self.columns: list[tuple[str, str]] = []
        self.rows: list[tuple[str | None, ...]] = []
        # What a dry run says a query reads, and from which tables.
        self.reads: tuple[int, tuple[str, ...]] = (0, ())

    def add_dataset(
        self, name: str, labels: Mapping[str, str], access: list[dict[str, Any]]
    ) -> None:
        self.datasets[name] = {
            "datasetReference": {"projectId": "test", "datasetId": name},
            "labels": dict(labels),
            "access": access,
        }

    def add_table(self, dataset: str, name: str, **metadata: Any) -> None:
        self.tables[dataset, name] = {
            "tableReference": {
                "projectId": "test",
                "datasetId": dataset,
                "tableId": name,
            },
            "type": "TABLE",
            "numRows": "3",
            "numBytes": "24",
            "schema": {"fields": [{"name": "value", "type": "INTEGER"}]},
            **metadata,
        }

    def sent(self, method: str, suffix: str = "") -> list[Any]:
        return [
            body
            for verb, path, body in self.requests
            if verb == method and path.endswith(suffix)
        ]

    def writes(self) -> list[tuple[str, str]]:
        return [(verb, path) for verb, path, _ in self.requests if verb != "GET"]

    def send(self, request: PreparedRequest, *args: Any, **kwargs: Any) -> Response:
        target = urlsplit(str(request.url))
        path = target.path.removeprefix(self.ROOT)
        body = json.loads(request.body) if request.body else None
        method = str(request.method)
        self.requests.append((method, path, body))
        self.timeouts.append(kwargs.get("timeout"))
        status, answer = self.answer(method, path, body, parse_qs(target.query))
        response = Response()
        response.status_code, response.request = status, request
        response.url = str(request.url)
        response.headers["Content-Type"] = "application/json"
        response._content = json.dumps(answer).encode()
        return response

    def answer(
        self, method: str, path: str, body: Any, query: Mapping[str, list[str]]
    ) -> tuple[int, Any]:
        missing = 404, {"error": {"code": 404, "message": f"Not found: {path}"}}
        match method, path.strip("/").split("/"):
            case "GET", ["datasets"]:
                return 200, {"datasets": list(self.datasets.values())}
            case "POST", ["datasets"]:
                name = body["datasetReference"]["datasetId"]
                self.datasets[name] = body
                return 200, body
            case "GET", ["datasets", name]:
                found = self.datasets.get(name)
                return missing if found is None else (200, found)
            case "DELETE", ["datasets", name]:
                assert query["deleteContents"] == ["true"]
                return (200, {}) if self.datasets.pop(name, None) else missing
            case "GET", ["datasets", name, "tables"]:
                return 200, {
                    "tables": [
                        table
                        for (dataset, _), table in self.tables.items()
                        if dataset == name
                    ]
                }
            case "GET", ["datasets", name, "tables", table]:
                held = self.tables.get((name, table))
                return missing if held is None else (200, held)
            case "POST", ["queries"]:
                return 200, {
                    "jobComplete": True,
                    "jobReference": {"projectId": "test", "jobId": body["requestId"]},
                    "schema": {
                        "fields": [
                            {"name": column, "type": kind}
                            for column, kind in self.columns
                        ]
                    },
                    "totalRows": str(len(self.rows)),
                    "rows": [{"f": [{"v": each} for each in row]} for row in self.rows],
                }
            case "POST", ["jobs"] if body["configuration"].get("dryRun"):
                read, names = self.reads
                tables = [
                    dict(
                        zip(
                            ("projectId", "datasetId", "tableId"),
                            name.split("."),
                            strict=True,
                        )
                    )
                    for name in names
                ]
                sizes = {"totalBytesProcessed": str(read), "referencedTables": tables}
                status = {"state": "DONE"}
                return 200, {**body, "status": status, "statistics": {"query": sizes}}
            case "POST", ["jobs"]:
                return self.submit(body)
            case "GET", ["jobs", key]:
                return 200, self.poll(key)
            case "POST", ["jobs", key, "cancel"]:
                return 200, {"job": self.jobs[key]}
        raise AssertionError(f"unexpected request: {method} {path}")

    def submit(self, body: Any) -> tuple[int, Any]:
        key = body["jobReference"]["jobId"]
        if key in self.jobs:
            return 409, {"error": {"code": 409, "message": "Already Exists: Job"}}
        self.jobs[key] = {**body, "status": {"state": "RUNNING"}}
        if self.lost_answers:
            status = self.lost_answers.pop()
            error = {"reason": "backendError", "message": "lost"}
            return status, {
                "error": {"code": status, "message": "lost", "errors": [error]}
            }
        return 200, self.jobs[key]

    def poll(self, key: str) -> Any:
        job = self.jobs[key]
        if self.polls_until_done:
            self.polls_until_done -= 1
            return job
        job["status"] = {"state": "DONE"}
        copied = job["configuration"]["copy"]
        if self.job_error:
            job["status"]["errorResult"] = self.job_error
        else:
            source, target = copied["sourceTables"][0], copied["destinationTable"]
            held = self.tables[source["datasetId"], source["tableId"]]
            self.tables[target["datasetId"], target["tableId"]] = {
                **held,
                "tableReference": target,
            }
        return job


class RecordedWarehouse(BigQueryWarehouse):
    """The production warehouse and driver on RecordedBigQuery and AppDatabase."""

    def __init__(self, run_id: str) -> None:
        super().__init__(CONFIG)
        self.app: Any = AppDatabase()
        self.bind_run(self.app, run_id)
        self.cloud = RecordedBigQuery()
        client = Client(
            project="test",
            credentials=AnonymousCredentials(),
            client_options=ClientOptions(api_endpoint="http://127.0.0.1:1"),
        )
        client._http.mount("http://", self.cloud)
        self.driver = GoogleBigQueryDriver(
            client,
            maximum_bytes_billed=self.maximum_bytes_billed,
            owner_email=OWNER_EMAIL,
            job_timeout_seconds=self.job_timeout_seconds,
        )

    def _driver(self) -> BigQueryDriver:
        return self.driver
