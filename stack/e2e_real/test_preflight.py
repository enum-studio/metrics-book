import ast
import json
import secrets
import subprocess
import sys
from pathlib import Path

import pytest
import yaml
from e2e_support import CORE_ROOT, make_project
from preflight import (
    CREDENTIALS,
    TOTAL_BYTES_CAP,
    billed_bytes,
    guarded_script,
    preflight,
    refuse_namespace,
    refuse_snowflake_spend,
    refuse_total_billed,
)

from metrics_book.dev.identity import derive_dev_identity
from metrics_book.output.refusal import RefusalError

SETTINGS = yaml.safe_load("""
bigquery:
  {project: disposable, location: EU, reader_service_account: reader@example.test,
   max_bytes_billed_per_query: 5368709120, max_chain_runs_per_day: 4}
snowflake:
  {account: disposable, database: DISPOSABLE, warehouse: SMALL,
   owner_user: OWNER, owner_role: OWNER, reader_user: READER, reader_role: READER,
   statement_timeout_seconds: 600, max_chain_runs_per_day: 4}
""")
WAREHOUSE = dict(size="X-Small", max_cluster_count=1, resource_monitor="E2E")
MONITOR = dict(
    credit_quota="1",
    suspend_immediately_at="100%",
    frequency="NEVER",
    start_time="2000-01-01T00:00:00+00:00",
)


@pytest.fixture(params=tuple(SETTINGS))
def configured(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> str:
    warehouse: str = request.param
    monkeypatch.setenv("MB_E2E_WAREHOUSE_SETTINGS", json.dumps(SETTINGS[warehouse]))
    monkeypatch.setenv("MB_E2E_SPEND_APPROVED", "yes")
    monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__SCALE", "0.1")
    for name in CREDENTIALS[warehouse]:
        monkeypatch.setenv(name, secrets.token_urlsafe())
    return warehouse


def test_offline_refusals(configured: str, monkeypatch: pytest.MonkeyPatch) -> None:
    capped = (
        "max_chain_runs_per_day",
        "max_bytes_billed_per_query"
        if configured == "bigquery"
        else "statement_timeout_seconds",
    )
    for field in (
        "MB_E2E_SPEND_APPROVED",
        "MB_E2E_WAREHOUSE_SETTINGS",
        "SOURCES__SAMPLE_ECOMMERCE__SCALE",
        *capped,
    ):
        with monkeypatch.context() as changed:
            if field in capped:
                settings = {
                    **SETTINGS[configured],
                    field: SETTINGS[configured][field] + 1,
                }
                changed.setenv("MB_E2E_WAREHOUSE_SETTINGS", json.dumps(settings))
            else:
                changed.setenv(field, "invalid")
            with pytest.raises(RefusalError) as found:
                preflight(configured)
            assert field in found.value.refusals[0].field
    for name in CREDENTIALS[configured]:
        monkeypatch.setenv(name, "")
    assert preflight(configured) == SETTINGS[configured]
    monkeypatch.delenv(CREDENTIALS[configured][0])
    with pytest.raises(RefusalError):
        preflight(configured)


@pytest.mark.parametrize("warehouse", SETTINGS)
def test_credentials_stay_in_disposable_project(
    tmp_path: Path, warehouse: str, request: pytest.FixtureRequest
) -> None:
    names = {name for pair in CREDENTIALS.values() for name in pair}
    overlay = yaml.safe_load((CORE_ROOT / "stack/dev/compose.dev.yml").read_text())
    assert not any(
        names.intersection(s.get("environment", {}))
        for s in overlay["services"].values()
    )
    root = request.getfixturevalue("project_factory")(
        tmp_path, warehouse, SETTINGS[warehouse]
    )
    services = yaml.safe_load((root / "compose.yml").read_text())["services"]
    receivers = {"jobs": names, "anfra": {n for n in names if "READER" in n}}
    for service, data in services.items():
        assert names.intersection(data.get("environment", {})) == receivers.get(
            service, set()
        )
        assert all(
            data["environment"][n] is None for n in receivers.get(service, set())
        )
    port = derive_dev_identity(root).port
    assert services["api"]["environment"]["PORT"] == str(port)
    assert services["api"]["ports"] == [f"127.0.0.1:{port}:{port}"]


def test_live_budget_and_namespace_guards() -> None:
    refuse_snowflake_spend(WAREHOUSE, MONITOR)
    for warehouse, monitor in (
        (dict(WAREHOUSE, size="Medium"), MONITOR),
        (WAREHOUSE, dict(MONITOR, credit_quota=None)),
        (WAREHOUSE, dict(MONITOR, credit_quota="2")),
        (WAREHOUSE, dict(MONITOR, suspend_immediately_at="")),
        (WAREHOUSE, dict(MONITOR, suspend_immediately_at="101%")),
        (dict(WAREHOUSE, max_cluster_count=2), MONITOR),
        (dict(WAREHOUSE, resource_monitor=""), MONITOR),
        (WAREHOUSE, dict(MONITOR, frequency="DAILY")),
        (WAREHOUSE, dict(MONITOR, start_time="9999-01-01T00:00:00+00:00")),
    ):
        with pytest.raises(RefusalError) as found:
            refuse_snowflake_spend(warehouse, monitor)
        assert json.loads(found.value.refusals[0].value) == dict(
            size=warehouse["size"], credit_quota=monitor["credit_quota"]
        )
    refuse_total_billed(TOTAL_BYTES_CAP)
    with pytest.raises(RefusalError) as found:
        refuse_total_billed(TOTAL_BYTES_CAP + 1)
    assert found.value.refusals[0].value == TOTAL_BYTES_CAP + 1
    assert str(TOTAL_BYTES_CAP) in found.value.refusals[0].rule
    with pytest.raises(RefusalError) as found:
        refuse_namespace(["existing"])
    assert "nothing else" in found.value.refusals[0].suggestion
    rows = [
        dict(job_id="parent", parent_job_id=None, total_bytes_billed=40),
        dict(job_id="child", parent_job_id="parent", total_bytes_billed=40),
        dict(job_id="reader", parent_job_id=None, total_bytes_billed=20),
    ]
    assert billed_bytes([*rows, rows[0]]) == 60
    assert billed_bytes(rows[1:]) == 60


@pytest.mark.parametrize(
    "variable", [CREDENTIALS["bigquery"][0], CREDENTIALS["snowflake"][0]]
)
def test_driver_traceback_redacts_synthetic_key(tmp_path: Path, variable: str) -> None:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    key = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    root = make_project(tmp_path, "duckdb", name_containers=False)
    source = (
        "import json,os\nfrom google.auth.exceptions import RefreshError\n"
        f"key=os.environ[{variable!r}]\n"
        "if key.startswith('{'): key=json.loads(key)['private_key']\n"
        "raise RefreshError(key.splitlines()[2])"
    )
    credential = json.dumps({"private_key": key}) if "JSON" in variable else key
    result = subprocess.run(
        [sys.executable, "-c", guarded_script(source)],
        cwd=root,
        env={"PROJECT_ROOT": str(root), variable: credential},
        capture_output=True,
        text=True,
        check=False,
    )
    leaked = any(part in result.stderr for part in key.splitlines()[1:-1])
    failed = result.returncode == 1
    assert failed
    assert not leaked
    assert "RefreshError" in result.stderr and "[redacted]" in result.stderr


@pytest.mark.parametrize("settings", [False, True])
def test_cli_refuses_without_clients_and_programs_compile(settings: bool) -> None:
    path = Path(__file__).with_name("preflight.py")
    command = [str(path), "--warehouse=bigquery", "--json"]
    result = subprocess.run(
        [sys.executable, "-Ximporttime", *command],
        env={"MB_E2E_WAREHOUSE_SETTINGS": json.dumps(SETTINGS["bigquery"])}
        if settings
        else {},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert json.loads(result.stdout)["refusals"][0]["field"] == (
        "MB_E2E_SPEND_APPROVED" if settings else "MB_E2E_WAREHOUSE_SETTINGS"
    )
    clients = ("google.cloud", "snowflake.connector", "metrics_book_runner.warehouses")
    assert not any(name in result.stderr for name in clients)
    for node in ast.parse(path.with_name("test_real_account.py").read_text()).body:
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant):
            compile(node.value.value, "container_program.py", "exec")
