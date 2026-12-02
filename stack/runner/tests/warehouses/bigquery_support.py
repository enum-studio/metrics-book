import os
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
import sqlglot
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from google.api_core.client_options import ClientOptions
from google.auth.credentials import AnonymousCredentials
from google.cloud.bigquery import (
    ArrayQueryParameter,
    Client,
    DatasetReference,
    ScalarQueryParameter,
    SchemaField,
    Table,
)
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


class DropCreateViewEmulatorDriver(GoogleBigQueryDriver):
    def query(
        self,
        sql: str,
        parameters: Sequence[ScalarQueryParameter | ArrayQueryParameter] = (),
    ) -> list[tuple[Any, ...]]:
        if sql.startswith("create or replace view "):
            # v0.8.1's second replace raises "duplicate: table fct". Drop first
            # so the remaining switch can run against real client calls.
            view = sqlglot.parse_one(sql, read="bigquery").this
            self.client.delete_table(
                DatasetReference(self.client.project, view.db).table(view.name),
                not_found_ok=True,
            )
            sql = sql.replace("create or replace view ", "create view ", 1)
        return super().query(sql, parameters)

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
        self.logins: list[str] = []

    def _driver(self, variable: str) -> BigQueryDriver:
        self.logins.append(variable)
        return DropCreateViewEmulatorDriver(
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
        "reader_service_account": "reader@test.iam.gserviceaccount.com",
        "max_bytes_billed_per_query": 123456,
        "max_chain_runs_per_day": 3,
        "job_timeout_seconds": 10,
    },
)


def manifest(*names: str) -> dict[str, object]:
    return {
        "metadata": {"project_name": "fixture"},
        "nodes": {
            name: {
                "resource_type": "model",
                "package_name": "fixture",
                "alias": name,
                "fqn": ["fixture", "marts", name],
                "config": {"materialized": "table"},
            }
            for name in names
        },
    }


def build(warehouse: EmulatedWarehouse, run_id: str, value: int, *names: str) -> None:
    from metrics_book_runner.warehouses.run_schemas import run_schema

    schema = run_schema(run_id)
    warehouse.create_run_dataset(run_id)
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
                    "label_dataset",
                    "grant_reader",
                    "authorize_dataset",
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
