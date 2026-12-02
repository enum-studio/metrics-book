import json
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import psycopg
import pytest
import yaml
from bigquery_support import (
    OWNER_EMAIL,
    EmulatedWarehouse,
    parse_profile,
    throwaway_service_account,
)
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client, ScalarQueryParameter, SchemaField, Table
from requests import Response
from testkit.postgres import Database

from metrics_book.dbt_profile import write_profile
from metrics_book.project import Project, WarehouseConfig, load_project
from metrics_book.secrets import load_manifest
from metrics_book_runner import cli
from metrics_book_runner.warehouses import (
    StoragePart,
    WarehouseError,
    WarehouseRefusal,
    load_warehouse,
)

OWNER = "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON"
READER = "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON"
SETTINGS = {
    "project": "test",
    "location": "EU",
    "reader_service_account": "reader@test.iam.gserviceaccount.com",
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
    warehouse = load_warehouse(CONFIG)
    profile = write_profile(tmp_path, warehouse.dbt_target(), "prod")
    assert warehouse.dbt_target()["maximum_bytes_billed"] == 123456
    assert warehouse.dbt_target()["job_retries"] == 1
    warehouse.prepare_serving(tmp_path / "absent.json", tmp_path / "serving")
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
    assert owner["private_key"] not in json.dumps(warehouse.anfra_data_source())
    destination = warehouse.dlt_destination()
    assert destination.config_params["location"] == "EU"
    assert destination.config_params["credentials"]["project_id"] == "test"
    assert set(destination.config_params["credentials"]) == {
        "project_id",
        "private_key",
        "client_email",
    }


def test_serving_needs_no_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(OWNER, raising=False)
    monkeypatch.delenv(READER, raising=False)
    warehouse = load_warehouse(CONFIG)
    warehouse.create_unpublished_views(tmp_path / "absent.json")
    assert warehouse.serving_catalog_missing() is False
    warehouse.prepare_serving(tmp_path / "absent.json", tmp_path)
    assert yaml.safe_load((tmp_path / "data_sources.template.yml").read_text()) == {
        "data_sources": {
            "serve": {
                "type": "bigquery",
                "settings": {"maximum_bytes_billed": 123456},
                "connection": {"project_id": "test"},
            }
        }
    }
    assert (
        tmp_path / "data_sources.credential"
    ).read_text() == f"credentials_json {READER}\n"
    assert set(json.loads((tmp_path / "gateway/outbound_hosts.json").read_text())) == {
        "bigquery.googleapis.com",
        "bigquerystorage.googleapis.com",
        "oauth2.googleapis.com",
        "www.googleapis.com",
    }


def test_settings_and_child_environment() -> None:
    from metrics_book_runner.warehouses.bigquery import child_environment

    with pytest.raises(WarehouseError, match="typo"):
        load_warehouse(WarehouseConfig("bigquery", {**SETTINGS, "typo": 1}))
    assert child_environment("dlt_pipeline", {OWNER, READER}).inherited == {OWNER}
    assert child_environment("dbt_build", {OWNER, READER}).supplied == {
        "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY",
        "DBT_ENV_SECRET_BIGQUERY_PRIVATE_KEY_ID",
        "DBT_ENV_SECRET_BIGQUERY_CLIENT_EMAIL",
    }
    with pytest.raises(WarehouseError, match="benchmark_warehouse_bills"):
        load_warehouse(CONFIG).benchmark_size_bytes()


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


def test_reader_cannot_be_owner(monkeypatch: pytest.MonkeyPatch) -> None:
    owner = json.dumps(throwaway_service_account())
    monkeypatch.setenv(OWNER, owner)
    monkeypatch.setenv(READER, owner)
    with pytest.raises(WarehouseError) as caught:
        load_warehouse(CONFIG).dbt_environment("unused")
    assert caught.value.code == "warehouse_reader_is_owner"


@pytest.mark.parametrize(
    "sql", ["select 1; select 2", "delete from marts.orders where true"]
)
def test_explain_refuses_non_queries_before_login(sql: str) -> None:
    with pytest.raises(WarehouseError, match="exactly one query"):
        load_warehouse(CONFIG).explain(sql)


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
    assert warehouse.current_run() is None
    with pytest.raises(WarehouseError, match="no run has been published"):
        warehouse.dbt_catalog_environment()
    plan = warehouse.explain("select 1")
    assert plan.sql == "select 1" and plan.format == "json"
    assert json.loads(plan.plan)["total_bytes_processed"] >= 0
    assert json.loads(plan.plan)["referenced_tables"] == []
    assert warehouse.logins[-1] == READER
    warehouse.explain_model("select 1")
    assert warehouse.logins[-1] == OWNER
    with pytest.raises(WarehouseError, match="diagnostics_sql"):
        warehouse.explain_model("delete from missing.orders where true")
    with monkeypatch.context() as missing_project:
        missing_project.setattr(emulator, "project", "missing")
        with pytest.raises(WarehouseError, match=r"^diagnostics_failed$"):
            warehouse.explain_model("select 1")
    driver = warehouse._driver(OWNER)
    driver.create_dataset("storage", "EU", {})
    assert StoragePart("schema", "storage", 0) in warehouse.storage().parts
    driver.delete_dataset("storage")
    from bigquery_support import build, manifest

    run_id = "00000000-0000-4000-8000-000000000001"
    build(warehouse, run_id, 1, "fct")
    warehouse.publish(run_id, export_models=(), manifest=manifest("fct"))
    assert warehouse.current_run() == run_id
    monkeypatch.setenv(OWNER, json.dumps(throwaway_service_account()))
    assert warehouse.dbt_catalog_environment()["MB_RUN_ID"] == run_id
    driver.delete_dataset("serving")


def test_secrets_only_apply_to_this_warehouse(project: Project) -> None:
    manifest = load_manifest(project.root)
    for name in (OWNER, READER):
        secret = manifest.get(name)
        used_by = ("jobs", "anfra") if name == READER else ("jobs",)
        assert secret is not None and secret.used_by == used_by
        for kind in ("duckdb", "postgres", "snowflake", "bigquery"):
            stack = replace(project.stack, warehouse=WarehouseConfig(kind, {}))
            assert (manifest.applying_to(stack).get(name) is not None) == (
                kind == "bigquery"
            )


def test_bench_records_refusal(database: Database, project: Project) -> None:
    stack_path = project.root / "stack.yml"
    document = yaml.safe_load(stack_path.read_text())
    document["warehouse"] = {"type": "bigquery", "settings": SETTINGS}
    stack_path.write_text(yaml.safe_dump(document))
    result = cli.execute(
        load_project(project.root), "bench", trigger="manual", arguments={}
    )
    assert result.status == "failed"
    assert "benchmark_warehouse_bills" in (result.error or "")
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute(
            "select error from run where job = 'bench'"
        ).fetchone() == (result.error,)


@pytest.mark.parametrize("key", ["project", "location", "reader_service_account"])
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
        load_warehouse(WarehouseConfig("bigquery", {**SETTINGS, key: value}))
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
        load_warehouse(
            WarehouseConfig("bigquery", {**SETTINGS, "max_bytes_billed_per_query": cap})
        )
    assert caught.value.code == "warehouse_byte_cap"


def test_invalid_cap_is_refused_with_python_optimization() -> None:
    script = """
import json, sys
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import WarehouseRefusal, load_warehouse
try:
    load_warehouse(WarehouseConfig('bigquery', json.loads(sys.stdin.read())))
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


@pytest.mark.parametrize("configured", [False, True])
def test_owner_email_comparison_is_case_insensitive(
    configured: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    owner = throwaway_service_account()
    monkeypatch.setenv(OWNER, json.dumps(owner))
    settings = dict(SETTINGS)
    if configured:
        settings["reader_service_account"] = owner["client_email"].upper()
    else:
        monkeypatch.setenv(
            READER, json.dumps({**owner, "client_email": owner["client_email"].upper()})
        )
    with pytest.raises(WarehouseRefusal) as caught:
        load_warehouse(WarehouseConfig("bigquery", settings)).dbt_environment("unused")
    assert caught.value.code == "warehouse_reader_is_owner"


def test_reader_login_rechecks_an_owner_already_known(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = throwaway_service_account()
    monkeypatch.setenv(OWNER, json.dumps(owner))
    warehouse = load_warehouse(CONFIG)
    warehouse.dbt_environment("unused")
    monkeypatch.delenv(OWNER)
    monkeypatch.setenv(
        READER, json.dumps({**owner, "client_email": owner["client_email"].upper()})
    )
    with pytest.raises(WarehouseRefusal) as caught:
        warehouse._login(READER)
    assert caught.value.code == "warehouse_reader_is_owner"


@pytest.mark.parametrize("key", ["project", "location"])
def test_dbt_parse_cannot_render_a_setting_template(
    key: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(OWNER, json.dumps(throwaway_service_account()))
    warehouse = load_warehouse(CONFIG)
    write_profile(tmp_path, warehouse.dbt_target(), "prod")
    settings = {**SETTINGS, key: "{{ 'rendered_setting_marker' }}"}
    try:
        unsafe_target = load_warehouse(
            WarehouseConfig("bigquery", settings)
        ).dbt_target()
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
