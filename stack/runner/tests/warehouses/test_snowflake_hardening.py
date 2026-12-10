import json
import os
from pathlib import Path
from typing import Any

import pytest
import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from snowflake_support import RUN_ID, SETTINGS, GuardDriver, GuardWarehouse

from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.project import FORMAT, ProjectError, WarehouseConfig, parse_stack
from metrics_book_runner.warehouses import WarehouseRefusal, cloud_sql
from metrics_book_runner.warehouses.snowflake import ConnectorDriver, warehouse


def stack(settings: dict[str, Any]) -> str:
    return yaml.safe_dump(
        {
            "format": FORMAT,
            "name": "sample",
            "core": "0.1.0",
            "warehouse": {"type": "snowflake", "settings": settings},
            "secrets": {"provider": "env"},
            "schedules": [],
            "search": {"provider": "openai", "model": "unused"},
            "checks": {"off": []},
        }
    )


@pytest.mark.parametrize(
    "field",
    [
        "account",
        "database",
        "warehouse",
        "owner_user",
        "reader_user",
        "owner_role",
        "reader_role",
    ],
)
@pytest.mark.parametrize(
    "value", ["{{ env_var('PROBE') }}", "a%", "a b", "a/", "a#", "a?", "a\n", "a}"]
)
def test_settings_are_plain_in_schema_and_factory(field: str, value: str) -> None:
    settings = {**SETTINGS, field: value}
    with pytest.raises(ProjectError):
        parse_stack(stack(settings))
    with pytest.raises(WarehouseRefusal) as error:
        warehouse(WarehouseConfig("snowflake", settings))
    assert error.value.code == "warehouse_unsafe_setting"
    assert error.value.field == f"warehouse.settings.{field}"
    assert error.value.value == value
    assert error.value.rule and error.value.suggestion


@pytest.mark.parametrize("account", ["a/", "a#", "a?", "x@a:443"])
def test_account_cannot_change_the_host(account: str) -> None:
    settings = {**SETTINGS, "account": account}
    with pytest.raises(ProjectError):
        parse_stack(stack(settings))
    with pytest.raises(WarehouseRefusal, match="warehouse_unsafe_setting"):
        warehouse(WarehouseConfig("snowflake", settings))


@pytest.mark.parametrize(
    "field", ["database", "warehouse", "owner_role", "reader_role"]
)
def test_only_users_accept_at_sign(field: str) -> None:
    with pytest.raises(ProjectError):
        parse_stack(stack({**SETTINGS, field: "name@example.com"}))
    with pytest.raises(WarehouseRefusal):
        warehouse(WarehouseConfig("snowflake", {**SETTINGS, field: "name@example.com"}))


@pytest.mark.parametrize(
    "field,maximum",
    [("statement_timeout_seconds", 3600), ("max_chain_runs_per_day", 1440)],
)
def test_spend_settings_have_ceilings(field: str, maximum: int) -> None:
    assert (
        parse_stack(stack({**SETTINGS, field: maximum})).warehouse.settings[field]
        == maximum
    )
    with pytest.raises(ProjectError):
        parse_stack(stack({**SETTINGS, field: maximum + 1}))


def test_plain_profile_parses_without_rendering_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = parse_stack(
        stack(
            {
                **SETTINGS,
                "account": "org.account-region",
                "owner_user": "loader@example.com",
            }
        )
    ).warehouse
    target = warehouse(config).dbt_target()
    monkeypatch.setenv("DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY", "parse-only")
    (tmp_path / "dbt_project.yml").write_text(
        "name: sample\nversion: '1.0'\nprofile: metrics_book\n"
    )
    (tmp_path / "models").mkdir()
    (tmp_path / "models/probe.sql").write_text(
        "select '{{ target.database }}' as database_name"
    )
    with dev_harness(tmp_path, target, timeout_seconds=60) as harness:
        harness.dbt("parse")
        manifest = json.loads((harness.target / "manifest.json").read_text())
        assert manifest["nodes"]["model.sample.probe"]["database"] == "analytics"
        assert "parse-only" not in (harness.target / "manifest.json").read_text()


@pytest.mark.parametrize("monitor", ["null", "NULL", "NuLl"])
def test_monitor_null_string_fails_closed(monitor: str) -> None:
    class ShowsDriver(ConnectorDriver):
        def __init__(self) -> None:
            return None

        def execute(self, statement: str, parameters: tuple = ()) -> list[tuple]:
            return [("STATEMENT_TIMEOUT_IN_SECONDS", "60")]

        def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
            return [{"name": "COMPUTE_WH", "resource_monitor": monitor}]

    assert ShowsDriver().warehouse_guards("compute_wh") == (60, None)
    with pytest.raises(WarehouseRefusal, match="warehouse_no_resource_monitor"):
        GuardWarehouse(monitor=monitor).dbt_environment(RUN_ID)


@pytest.mark.parametrize(
    "privilege,name",
    [("USAGE", "OTHER"), ("MODIFY", "COMPUTE_WH"), ("OWNERSHIP", "COMPUTE_WH")],
)
def test_owner_cannot_escape_warehouse_guards(privilege: str, name: str) -> None:
    class GrantsDriver(GuardDriver):
        def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
            assert statement == cloud_sql.SNOWFLAKE_ROLE_GRANTS
            return [{"granted_on": "WAREHOUSE", "privilege": privilege, "name": name}]

    adapter = GuardWarehouse()
    adapter.driver = GrantsDriver()
    with pytest.raises(WarehouseRefusal) as error:
        adapter.dbt_environment(RUN_ID)
    assert error.value.code == "warehouse_unsafe_grants"
    assert error.value.field == "warehouse.settings.owner_role"
    assert error.value.value == f"{privilege} on {name}"
    assert error.value.rule and error.value.suggestion


def test_dlt_checks_guards_before_a_load() -> None:
    with pytest.raises(WarehouseRefusal, match="warehouse_no_resource_monitor"):
        GuardWarehouse(monitor="null").dlt_destination()


def test_owner_and_reader_cannot_share_a_key(monkeypatch: pytest.MonkeyPatch) -> None:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    monkeypatch.setenv("WAREHOUSE_SNOWFLAKE_PRIVATE_KEY", pem)
    monkeypatch.setenv("WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY", pem + "\n")
    with pytest.raises(WarehouseRefusal) as error:
        warehouse(WarehouseConfig("snowflake", SETTINGS))
    assert error.value.code == "warehouse_reader_is_owner"
    assert error.value.value is None
    assert pem not in str(error.value)


def test_dlt_credentials_cannot_be_overridden(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("SNOWFLAKE_DISABLE_PLATFORM_DETECTION", raising=False)
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".dlt").mkdir()
    (tmp_path / ".dlt/secrets.toml").write_text(
        '[destination.snowflake.credentials]\nhost = "other-account"\n'
    )
    monkeypatch.setenv("DESTINATION__SNOWFLAKE__CREDENTIALS__HOST", "another-account")
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    monkeypatch.setenv(
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ).decode(),
    )
    destination = GuardWarehouse().dlt_destination()
    assert os.environ["SNOWFLAKE_DISABLE_PLATFORM_DETECTION"] == "true"
    assert destination.config_params["credentials"].is_resolved()
    initial = destination.spec()
    initial.dataset_name = "raw_sample"
    assert destination.configuration(initial).credentials.host == "sample-org"


@pytest.mark.parametrize("source_role", ["builder", "PUBLIC", "child"])
def test_grants_include_inherited_roles(
    source_role: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    class GrantsDriver(GuardDriver):
        def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
            if parameters == (source_role,):
                return [
                    {"granted_on": "WAREHOUSE", "privilege": "USAGE", "name": "OTHER"}
                ]
            if parameters == ("builder",):
                return [{"granted_on": "ROLE", "privilege": "USAGE", "name": "child"}]
            return []

    adapter = GuardWarehouse()
    adapter.driver = GrantsDriver()
    with pytest.raises(WarehouseRefusal, match="warehouse_unsafe_grants"):
        adapter.dbt_environment(RUN_ID)


def test_grant_errors_fail_closed_without_driver_text() -> None:
    import snowflake.connector

    class FailedDriver(GuardDriver):
        def show(self, statement: str, parameters: tuple = ()) -> list[dict]:
            raise snowflake.connector.Error("test-only-driver-detail")

    adapter = GuardWarehouse()
    adapter.driver = FailedDriver()
    with pytest.raises(WarehouseRefusal) as error:
        adapter.dbt_environment(RUN_ID)
    assert error.value.code == "warehouse_guards_failed"
    assert "test-only-driver-detail" not in str(error.value)
