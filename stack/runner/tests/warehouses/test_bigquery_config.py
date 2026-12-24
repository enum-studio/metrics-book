import json
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from bigquery_support import (
    OWNER_EMAIL,
    EmulatedWarehouse,
    parse_profile,
    throwaway_service_account,
)
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client, ScalarQueryParameter, SchemaField, Table
from requests import Response

from metrics_book.dbt_profile import write_profile
from metrics_book.project import Project, WarehouseConfig
from metrics_book.secrets import load_manifest
from metrics_book_runner.jobs import bench
from metrics_book_runner.warehouses import (
    StoragePart,
    WarehouseError,
    WarehouseRefusal,
)
from metrics_book_runner.warehouses.bigquery import warehouse as configured

OWNER = "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON"
SETTINGS = {
    "project": "test",
    "location": "EU",
    "max_bytes_billed_per_query": 123456,
    "max_chain_runs_per_day": 3,
}
CONFIG = WarehouseConfig("bigquery", SETTINGS)


def test_profile_names_secrets_and_dbt_parse_loads_them(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = throwaway_service_account()
    owner["project_id"] = "credential-project"
    monkeypatch.setenv(OWNER, json.dumps(owner))
    warehouse = configured(CONFIG)
    profile = write_profile(tmp_path, warehouse.dbt_target(), "prod")
    assert warehouse.dbt_target()["maximum_bytes_billed"] == 123456
    assert warehouse.dbt_target()["job_retries"] == 1
    environment = warehouse.dbt_environment("00000000-0000-4000-8000-000000000001")
    for key in ("private_key", "private_key_id", "client_email"):
        assert environment[f"DBT_ENV_SECRET_BIGQUERY_{key.upper()}"] == owner[key]
        assert owner[key] not in profile.read_text()
    assert parse_profile(tmp_path, environment) == 0
    for path in tmp_path.rglob("*"):
        if path.is_file():
            assert (
                owner["private_key"].splitlines()[1].encode() not in path.read_bytes()
            )
            for key in ("private_key_id", "client_email"):
                assert owner[key].encode() not in path.read_bytes()
    destination = warehouse.dlt_destination()
    assert destination.config_params["location"] == "EU"
    assert destination.config_params["credentials"]["project_id"] == "test"
    assert set(destination.config_params["credentials"]) == {
        "project_id",
        "private_key",
        "client_email",
    }


@pytest.mark.parametrize(
    ("precision", "scale", "expected"),
    [
        # BigQuery refuses NUMERIC(38, 2): at most 29 digits go before the point.
        (38, 2, "NUMERIC(31,2)"),
        (38, 9, "NUMERIC(38,9)"),
        (18, 4, "NUMERIC(18,4)"),
        (38, 0, "BIGNUMERIC(38,0)"),
        (38, 12, "BIGNUMERIC(38,12)"),
        (None, None, "NUMERIC(38,9)"),
    ],
)
def test_dlt_asks_for_decimals_bigquery_has(
    monkeypatch: pytest.MonkeyPatch,
    precision: int | None,
    scale: int | None,
    expected: str,
) -> None:
    monkeypatch.setenv(OWNER, json.dumps(throwaway_service_account()))
    types = configured(CONFIG).dlt_destination().capabilities().get_type_mapper()
    column: Any = {"name": "value", "data_type": "decimal"}
    if precision is not None:
        column |= {"precision": precision, "scale": scale}
    assert types.to_destination_type(column, {"name": "t", "columns": {}}) == expected


def test_settings_and_child_environment() -> None:
    from metrics_book_runner.warehouses.bigquery import child_environment

    with pytest.raises(WarehouseError, match="typo"):
        configured(WarehouseConfig("bigquery", {**SETTINGS, "typo": 1}))
    declared = {OWNER, "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"}
    assert child_environment("dlt_pipeline", declared).inherited == {OWNER}
    assert child_environment("dbt_build", declared).supplied == {
        "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY",
        "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY_ID",
        "DBT_ENV_SECRET_BIGQUERY_CLIENT_EMAIL",
    }
    with pytest.raises(WarehouseError, match="benchmark_warehouse_bills"):
        configured(CONFIG).benchmark_size_bytes()


def test_a_refused_benchmark_leaves_its_reason_as_the_result() -> None:
    recorded: list[dict[str, Any]] = []
    context: Any = SimpleNamespace(
        warehouse=configured(CONFIG),
        run_id=str(uuid4()),
        git_sha="a" * 40,
        redact=str,
        _confirm_locks=lambda _: None,
        record_step=lambda *_, detail, **__: recorded.append(detail["result"]),
    )
    # The api passes the reason on for a run whose error starts with this.
    with pytest.raises(
        WarehouseRefusal, match=r"^benchmark_warehouse_bills: "
    ) as error:
        bench.isolated_target(context)
    [check] = recorded[0]["checks"]
    assert (check["code"], check["passed"]) == ("benchmark_warehouse_bills", False)
    assert check["suggestion"] == error.value.suggestion


@pytest.mark.parametrize(
    "payload",
    ["malformed-private-marker", '{"private_key":"private-marker"}', "bad-key"],
)
def test_malformed_credentials_never_echo_input(
    payload: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.warehouses.bigquery import driver_from_env

    if payload == "bad-key":
        info = {**throwaway_service_account(), "private_key": "private-marker"}
        payload = json.dumps(info)
    monkeypatch.setenv(OWNER, payload)
    with pytest.raises(WarehouseError) as caught:
        driver_from_env(OWNER, "test", maximum_bytes_billed=123456)
    assert OWNER in str(caught.value)
    assert "private-marker" not in str(caught.value)
    assert caught.value.__suppress_context__


def test_real_driver_metadata_query_and_dry_run(emulator: Client) -> None:
    from metrics_book_runner.warehouses.bigquery import GoogleBigQueryDriver

    driver = GoogleBigQueryDriver(
        emulator, maximum_bytes_billed=123456, owner_email=OWNER_EMAIL
    )
    requests: list[Any] = []
    statements: list[Any] = []

    def record(response: Response, **kwargs: Any) -> None:
        if response.request.method != "POST":
            return
        path = urlsplit(response.request.url).path
        if path.endswith("/jobs"):
            requests.append(json.loads(response.request.body))
        elif path.endswith("/queries"):
            statements.append(json.loads(response.request.body))

    emulator._http.hooks["response"].append(record)
    assert not driver.dataset_exists("probe")
    driver.create_dataset("probe", "EU", {"test": "config"})
    assert driver.dataset_labels("probe") == {"test": "config"}
    assert "probe" in driver.list_datasets()
    emulator.create_table(
        Table("test.probe.orders", schema=[SchemaField("id", "INT64")])
    )
    assert [(table.name, table.kind) for table in driver.list_tables("probe")] == [
        ("orders", "table")
    ]
    assert driver.query("select 1") == [(1,)]
    assert driver.query(
        "select @number", [ScalarQueryParameter("number", "INT64", 7)]
    ) == [(7,)]
    total, references = driver.dry_run("select id from probe.orders")
    assert total >= 0 and isinstance(references, tuple)
    assert [statement["maximumBytesBilled"] for statement in statements] == [
        "123456",
        "123456",
    ]
    assert all("useQueryCache" not in statement for statement in statements)
    dry_run = requests[-1]["configuration"]
    assert dry_run["query"]["maximumBytesBilled"] == "123456"
    assert dry_run["dryRun"] is True
    assert dry_run["query"]["useQueryCache"] is False
    emulator._http.hooks["response"].remove(record)
    driver.delete_dataset("probe")
    driver.delete_dataset("probe")
    assert not driver.dataset_exists("probe")


def test_warehouse_plans_storage_and_catalog(
    emulator: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    plan = warehouse.explain_model("select 1")
    assert plan.sql == "select 1" and plan.format == "json"
    assert json.loads(plan.plan)["total_bytes_processed"] >= 0
    assert json.loads(plan.plan)["referenced_tables"] == []
    with pytest.raises(WarehouseError, match="diagnostics_sql"):
        warehouse.explain_model("delete from missing.orders where true")
    with monkeypatch.context() as missing_project:
        missing_project.setattr(emulator, "project", "missing")
        with pytest.raises(WarehouseError, match=r"^diagnostics_failed$"):
            warehouse.explain_model("select 1")
    driver = warehouse._driver()
    driver.create_dataset("storage", "EU", {})
    assert StoragePart("schema", "storage", 0) in warehouse.storage().parts
    driver.delete_dataset("storage")
    run_id = "00000000-0000-4000-8000-000000000001"
    monkeypatch.setenv(OWNER, json.dumps(throwaway_service_account()))
    assert warehouse.dbt_catalog_environment(run_id)["MB_RUN_ID"] == run_id


def test_secrets_only_apply_to_this_warehouse(project: Project) -> None:
    manifest = load_manifest(project.root)
    secret = manifest.get(OWNER)
    assert secret is not None and secret.used_by == ("jobs",)
    for kind in ("duckdb", "snowflake", "bigquery"):
        stack = replace(project.stack, warehouse=WarehouseConfig(kind, {}))
        assert (manifest.applying_to(stack).get(OWNER) is not None) == (
            kind == "bigquery"
        )


@pytest.mark.parametrize("key", ["project", "location"])
@pytest.mark.parametrize(
    "value",
    [
        "{{ 'rendered_setting_marker' }}",
        "a{b",
        "a}b",
        "a%b",
        "a b",
        "a\nb",
        "a/b",
        "a#b",
        "a?b",
        "a\n",
    ],
)
def test_direct_settings_are_plain_values(key: str, value: str) -> None:
    with pytest.raises(WarehouseRefusal) as caught:
        configured(WarehouseConfig("bigquery", {**SETTINGS, key: value}))
    assert caught.value.code == "warehouse_setting_not_plain"
    assert caught.value.field == f"warehouse.settings.{key}"
    assert caught.value.value == value
    assert caught.value.rule and caught.value.suggestion


@pytest.mark.parametrize("cap", [None, 0, -1, True, 1.5, 2**63])
def test_query_caps_are_refused_at_both_entry_points(
    cap: object, emulator: Client
) -> None:
    from metrics_book_runner.warehouses.bigquery import GoogleBigQueryDriver

    with pytest.raises(WarehouseRefusal) as caught:
        GoogleBigQueryDriver(
            emulator, maximum_bytes_billed=cap, owner_email=OWNER_EMAIL
        )
    assert caught.value.code == "warehouse_byte_cap"
    with pytest.raises(WarehouseRefusal) as caught:
        configured(
            WarehouseConfig("bigquery", {**SETTINGS, "max_bytes_billed_per_query": cap})
        )
    assert caught.value.code == "warehouse_byte_cap"


def test_invalid_cap_is_refused_with_python_optimization() -> None:
    script = """
import json, sys
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import WarehouseRefusal
from metrics_book_runner.warehouses.bigquery import warehouse as configured
try:
    configured(WarehouseConfig('bigquery', json.loads(sys.stdin.read())))
except WarehouseRefusal as error:
    print(error.code)
else:
    raise SystemExit(1)
"""
    result = subprocess.run(
        [sys.executable, "-O", "-c", script],
        input=json.dumps({**SETTINGS, "max_bytes_billed_per_query": None}).encode(),
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0 and result.stdout.strip() == b"warehouse_byte_cap"


def test_production_client_ignores_emulator_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses.bigquery import driver_from_env

    monkeypatch.setenv(OWNER, json.dumps(throwaway_service_account()))
    monkeypatch.setenv("BIGQUERY_EMULATOR_HOST", "http://127.0.0.1:1")
    driver = driver_from_env(OWNER, "test", maximum_bytes_billed=123456)
    try:
        assert (
            driver.client._connection.API_BASE_URL == "https://bigquery.googleapis.com"
        )
    finally:
        driver.client.close()


@pytest.mark.parametrize("key", ["project", "location"])
def test_dbt_parse_cannot_render_a_setting_template(
    key: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(OWNER, json.dumps(throwaway_service_account()))
    warehouse = configured(CONFIG)
    write_profile(tmp_path, warehouse.dbt_target(), "prod")
    settings = {**SETTINGS, key: "{{ 'rendered_setting_marker' }}"}
    try:
        unsafe_target = configured(WarehouseConfig("bigquery", settings)).dbt_target()
    except WarehouseRefusal as error:
        assert error.code == "warehouse_setting_not_plain"
    else:
        write_profile(tmp_path, unsafe_target, "prod")
    assert (
        parse_profile(
            tmp_path,
            warehouse.dbt_environment("unused"),
            sql="{{ config(meta={'project': target.project, "
            "'location': target.location}) }} select 1 as number",
        )
        == 0
    )
    rendered = (
        "rendered_setting_marker" in (tmp_path / "target/manifest.json").read_text()
    )
    assert not rendered
