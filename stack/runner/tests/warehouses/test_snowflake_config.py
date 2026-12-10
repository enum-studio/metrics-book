import json
import os
import uuid
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
import snowflake.connector
import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from snowflake_support import RUN_ID, SETTINGS, GuardDriver, GuardWarehouse
from snowflake_support import fakesnow as fakesnow

from metrics_book.project import FORMAT, WarehouseConfig, parse_stack
from metrics_book.secrets import load_manifest
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal, cloud_sql
from metrics_book_runner.warehouses.snowflake import (
    BENCHMARK_ENVIRONMENT,
    ConnectorDriver,
    child_environment,
    warehouse,
)


def test_missing_monitor_refuses_before_reading_key() -> None:
    with pytest.raises(WarehouseRefusal) as error:
        GuardWarehouse(monitor=None).dbt_environment(RUN_ID)
    assert error.value.code == "warehouse_no_resource_monitor"
    assert error.value.field == "warehouse.settings.warehouse"
    assert error.value.value is None
    assert error.value.rule and error.value.suggestion


@pytest.mark.parametrize("seconds", [0, 61])
def test_timeout_guard(seconds: int) -> None:
    with pytest.raises(WarehouseRefusal) as error:
        GuardWarehouse(seconds).dbt_environment(RUN_ID)
    assert error.value.code == "warehouse_no_statement_timeout"
    assert error.value.field == "warehouse.settings.warehouse"
    assert error.value.value == seconds


def test_login_and_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WAREHOUSE_SNOWFLAKE_PRIVATE_KEY", "test-only-value")
    adapter = GuardWarehouse(seconds=30)
    assert adapter.dbt_environment(RUN_ID) == {
        "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY": "test-only-value",
        "SNOWFLAKE_DISABLE_PLATFORM_DETECTION": "true",
    }
    assert adapter.dbt_catalog_environment() == {
        "MB_RUN_ID": RUN_ID,
        "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY": "test-only-value",
        "SNOWFLAKE_DISABLE_PLATFORM_DETECTION": "true",
    }
    assert (
        adapter.logins == [("loader", "builder", "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY")] * 2
    )
    monkeypatch.setattr(adapter, "current_run", lambda: None)
    with pytest.raises(WarehouseRefusal, match="warehouse_no_served_run"):
        adapter.dbt_catalog_environment()


@pytest.mark.parametrize("field", ["reader_user", "reader_role"])
def test_owner_cannot_be_reader(field: str) -> None:
    settings = {**SETTINGS, field: SETTINGS[field.replace("reader", "owner")]}
    with pytest.raises(WarehouseRefusal) as error:
        warehouse(WarehouseConfig("snowflake", settings))
    assert error.value.code == "warehouse_reader_is_owner"
    assert error.value.field == "warehouse.settings." + field
    with pytest.raises(WarehouseError, match="unknown_setting"):
        warehouse(WarehouseConfig("snowflake", {**SETTINGS, "unknown_setting": 1}))


def test_configs_and_serving_need_no_credential(tmp_path: Path) -> None:
    adapter = warehouse(
        WarehouseConfig(
            "snowflake", {**SETTINGS, "extra_outbound_hosts": ["stage.example.com"]}
        )
    )
    assert adapter.sql_dialect == "snowflake"
    assert adapter.dlt_loader_file_format == "jsonl"
    assert adapter.dbt_target() == {
        "type": "snowflake",
        "account": "sample-org",
        "user": "loader",
        "role": "builder",
        "database": "analytics",
        "warehouse": "compute_wh",
        "schema": "public",
        "threads": 4,
        "query_tag": "metrics_book",
        "private_key": "{{ env_var('DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY') }}",
    }
    adapter.create_unpublished_views(tmp_path / "missing.json")
    assert adapter.serving_catalog_missing() is False
    adapter.prepare_serving(tmp_path / "missing.json", tmp_path)
    source = yaml.safe_load((tmp_path / "data_sources.template.yml").read_text())
    assert source["data_sources"]["serve"] == {
        "type": "snowflake",
        "settings": {"statement_timeout_ms": 60000},
        "connection": {
            "host": "sample-org.snowflakecomputing.com",
            "authenticator": "SNOWFLAKE_JWT",
            "port": 443,
            "user": "reader",
            "dbname": "analytics",
            "warehouse": "compute_wh",
        },
    }
    assert (tmp_path / "data_sources.credential").read_text() == (
        "private_key WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY\n"
    )
    assert json.loads((tmp_path / "gateway/outbound_hosts.json").read_text()) == [
        "ocsp.snowflakecomputing.com",
        "sample-org.snowflakecomputing.com",
        "stage.example.com",
    ]


def test_keys_never_reach_files_and_dlt_uses_credential_fields(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    monkeypatch.setenv("WAREHOUSE_SNOWFLAKE_PRIVATE_KEY", pem)
    reader_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    monkeypatch.setenv(
        "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY",
        reader_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode(),
    )
    adapter = GuardWarehouse()
    adapter.prepare_serving(tmp_path / "unused", tmp_path)
    profile = yaml.safe_dump(adapter.dbt_target())
    assert pem not in profile and "BEGIN PRIVATE KEY" not in profile
    for path in tmp_path.rglob("*"):
        if path.is_file() and not path.is_symlink():
            assert (
                pem not in path.read_text()
                and "BEGIN PRIVATE KEY" not in path.read_text()
            )
    for destination in (adapter.dlt_destination(), adapter.dlt_read_destination()):
        credentials = destination.config_params["credentials"]
        assert credentials.is_resolved()
        assert credentials.host == "sample-org"
        assert credentials.username == "loader"
        assert credentials.private_key == pem
        assert credentials.role == "builder"
        assert (
            credentials.query["session_parameters"]["STATEMENT_TIMEOUT_IN_SECONDS"]
            == 60
        )


def test_key_loader_and_session_parameters(
    monkeypatch: pytest.MonkeyPatch, fakesnow: Any
) -> None:
    monkeypatch.delenv("SNOWFLAKE_DISABLE_PLATFORM_DETECTION", raising=False)
    adapter = warehouse(WarehouseConfig("snowflake", SETTINGS))
    monkeypatch.setenv("WAREHOUSE_SNOWFLAKE_PRIVATE_KEY", "malformed-test-only")
    with pytest.raises(WarehouseRefusal) as error:
        adapter.driver_for("loader", "builder", "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY")
    assert error.value.field == "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"
    assert "malformed-test-only" not in str(error.value)
    assert error.value.value is None
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    monkeypatch.setenv(
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode(),
    )

    def connect(**kwargs: Any) -> Any:
        assert os.environ["SNOWFLAKE_DISABLE_PLATFORM_DETECTION"] == "true"
        assert kwargs == {
            "account": "sample-org",
            "user": "loader",
            "role": "builder",
            "database": "analytics",
            "network_timeout": 120,
            "private_key": key.private_bytes(
                serialization.Encoding.DER,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            ),
            "session_parameters": {
                "STATEMENT_TIMEOUT_IN_SECONDS": 60,
                "STATEMENT_QUEUED_TIMEOUT_IN_SECONDS": 60,
                "QUERY_TAG": "metrics_book",
            },
        }
        return fakesnow

    monkeypatch.setattr(snowflake.connector, "connect", connect)
    assert adapter.driver_for(
        "loader", "builder", "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"
    ).execute(cloud_sql.snowflake_statement("SELECT %s"), (7,)) == [(7,)]


def test_storage_uses_show_without_warehouse(fakesnow: Any) -> None:
    # The fakesnow server is shared by the session, so ANALYTICS holds other
    # tests' schemas. A database of its own makes the exact set provable.
    database = f"STORAGE_{uuid.uuid4().hex[:12].upper()}"
    driver = ConnectorDriver(fakesnow)
    driver.execute("CREATE DATABASE IDENTIFIER(%s)", (database,))
    driver.execute("USE DATABASE IDENTIFIER(%s)", (database,))
    try:
        driver.execute("CREATE SCHEMA PUBLIC")
    finally:
        driver.execute("USE DATABASE ANALYTICS")
        driver.execute("USE SCHEMA PUBLIC")
    driver.execute(
        "CREATE TABLE IDENTIFIER(%s) (id INT)", (f"{database}.PUBLIC.example",)
    )
    driver.execute(
        "INSERT INTO IDENTIFIER(%s) VALUES (%s)", (f"{database}.PUBLIC.example", 1)
    )
    adapter = GuardWarehouse()
    adapter.database = database
    adapter.driver_for = lambda *args: driver
    report = adapter.storage()
    assert {part.name for part in report.parts} == {"PUBLIC"}
    assert all(part.bytes >= 0 and part.kind == "schema" for part in report.parts)


def test_storage_sums_bytes_by_schema() -> None:
    class StorageDriver(GuardDriver):
        def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
            assert statement == cloud_sql.SNOWFLAKE_TABLES
            assert parameters == ("analytics",)
            return [
                {"schema_name": schema, "bytes": size}
                for schema, size in (("PUBLIC", 17), ("PUBLIC", 23), ("RAW", 4))
            ]

    adapter = GuardWarehouse()
    adapter.driver_for = lambda *args: StorageDriver()
    assert {part.name: part.bytes for part in adapter.storage().parts} == {
        "PUBLIC": 40,
        "RAW": 4,
    }


def test_monitor_guard_matches_the_exact_warehouse() -> None:
    class ShowsDriver(ConnectorDriver):
        def __init__(self) -> None:
            return None

        def execute(self, statement: str, parameters: tuple = ()) -> list[tuple]:
            assert statement == cloud_sql.SNOWFLAKE_TIMEOUT
            return [("STATEMENT_TIMEOUT_IN_SECONDS", "60")]

        def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
            assert statement == cloud_sql.SNOWFLAKE_WAREHOUSES
            return [
                {"name": "COMPUTEXWH", "resource_monitor": "OTHER_BUDGET"},
                {"name": "COMPUTE_WH", "resource_monitor": None},
            ]

    assert ShowsDriver().warehouse_guards("compute_wh") == (60, None)


def test_explain_failure_and_swap_identifiers() -> None:
    class FailedDriver(GuardDriver):
        def explain(self, sql: str) -> list[tuple]:
            raise snowflake.connector.Error("test-only-driver-error")

    adapter = GuardWarehouse()
    adapter.driver = FailedDriver()
    with pytest.raises(WarehouseError, match=r"^diagnostics_failed$"):
        adapter.explain_model("select 1")
    assert cloud_sql.snowflake_swap("marts", "marts__abc") == (
        'ALTER SCHEMA "MARTS" SWAP WITH "MARTS__ABC"'
    )
    assert cloud_sql.snowflake_explain("select 1") == "EXPLAIN USING JSON select 1"
    with pytest.raises(WarehouseRefusal, match="warehouse_unsafe_name"):
        cloud_sql.snowflake_swap("marts;drop", "safe")


def test_explain_roles_and_invalid_sql() -> None:
    adapter = GuardWarehouse()
    assert json.loads(adapter.explain("select 1").plan) == [["plan"]]
    assert adapter.explain_model("select 1").format == "json"
    assert adapter.logins == [
        ("reader", "served_reader", "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY"),
        ("loader", "builder", "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"),
    ]
    for sql in ("", "select 1; select 2", "delete from t", "select ("):
        with pytest.raises(WarehouseError):
            adapter.explain(sql)
    with pytest.raises(WarehouseError, match="diagnostics_sql"):
        adapter.explain_model("select unknown_function()")


def test_bench_and_child_credentials() -> None:
    adapter = GuardWarehouse()
    for method, args in (
        (adapter.benchmark_environment, (RUN_ID,)),
        (adapter.benchmark_size_bytes, ()),
    ):
        with pytest.raises(WarehouseRefusal) as error:
            method(*args)
        assert error.value.code == "benchmark_warehouse_bills"
        assert error.value.field and error.value.rule and error.value.suggestion
    assert frozenset() == BENCHMARK_ENVIRONMENT
    assert child_environment("dlt_pipeline", set()).inherited == {
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"
    }
    assert child_environment("dbt_build", set()).supplied == {
        "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY",
        "SNOWFLAKE_DISABLE_PLATFORM_DETECTION",
    }


@pytest.mark.parametrize("kind", ["duckdb", "postgres", "bigquery", "snowflake"])
def test_secrets_apply_only_to_this_warehouse(tmp_path: Path, kind: str) -> None:
    stack = parse_stack(
        yaml.safe_dump(
            {
                "format": FORMAT,
                "name": "sample",
                "core": "0.1.0",
                "warehouse": {"type": "duckdb", "settings": {}},
                "secrets": {"provider": "env"},
                "schedules": [],
                "search": {"provider": "openai", "model": "unused"},
                "checks": {"off": []},
            }
        )
    )
    (tmp_path / "secrets.yml").write_text("")
    manifest = load_manifest(tmp_path).applying_to(
        replace(stack, warehouse=WarehouseConfig(kind, {}))
    )
    names = {s.name: s.used_by for s in manifest.secrets if "SNOWFLAKE" in s.name}
    assert names == (
        {
            "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY": ("jobs",),
            "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY": ("jobs", "anfra"),
        }
        if kind == "snowflake"
        else {}
    )
