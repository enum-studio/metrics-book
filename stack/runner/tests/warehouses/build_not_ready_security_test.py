"""A project that names a cloud warehouse that cannot build yet is refused before a
login is read. One that can build reads its login only for a request to the cloud."""

import pkgutil
import subprocess
import sys
from pathlib import Path
from signal import SIGTERM

import psycopg
import pytest
import yaml
from bigquery_support import CONFIG as BIGQUERY
from runner_support import GIT_SHA, wait_until
from snowflake_support import SETTINGS
from testkit import runner
from testkit.postgres import Database

from metrics_book.project import Project, WarehouseConfig, load_project
from metrics_book.project.warehouse_ready import build_not_ready
from metrics_book_runner import records, warehouses
from metrics_book_runner.cli import execute
from metrics_book_runner.warehouses import (
    WarehouseError,
    WarehouseRefusal,
    child_environment,
    load_warehouse,
    prepare_sync_inputs,
)
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE

MARKER = "private-marker"
CLOUD = [
    pytest.param(
        WarehouseConfig("snowflake", SETTINGS),
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
        id="snowflake",
    ),
]


@pytest.mark.parametrize(("config", "secret"), CLOUD)
@pytest.mark.parametrize("credential", [None, MARKER])
def test_a_cloud_warehouse_is_refused_without_its_credential_being_read(
    config: WarehouseConfig,
    secret: str,
    credential: str | None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A malformed credential would give its own refusal if anything read it.
    if credential is None:
        monkeypatch.delenv(secret, raising=False)
    else:
        monkeypatch.setenv(secret, credential)
    with pytest.raises(WarehouseRefusal) as caught:
        load_warehouse(config)
    refusal = caught.value
    assert (refusal.code, refusal.field, refusal.value) == (
        "warehouse.build_not_ready",
        "warehouse.type",
        config.type,
    )
    assert refusal.rule == (
        f"Building in {config.type} and serving from DuckDB is not ready "
        "in this version."
    )
    assert refusal.suggestion == "Use warehouse.type: duckdb or bigquery."
    assert MARKER not in str(refusal)


@pytest.mark.parametrize("credential", [None, MARKER])
def test_a_warehouse_that_builds_in_bigquery_loads_without_its_credential(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, credential: str | None
) -> None:
    if credential is None:
        monkeypatch.delenv(OWNER_VARIABLE, raising=False)
    else:
        monkeypatch.setenv(OWNER_VARIABLE, credential)
    for variable, mode in (("MARTS_URI", 0o755), ("ANFRA_CONFIG_URI", 0o750)):
        folder = tmp_path / variable
        folder.mkdir()
        folder.chmod(mode)
        monkeypatch.setenv(variable, folder.as_uri())
    warehouse = load_warehouse(BIGQUERY)
    # What the api's side of a run asks: DuckDB answers, and knows no login.
    assert warehouse.current_run() is None
    # The first request to the cloud reads it, and says only its name.
    with pytest.raises(WarehouseError) as caught:
        warehouse.dbt_environment("0" * 8 + "-0000-4000-8000-" + "0" * 12)
    assert MARKER not in str(caught.value)


def test_a_type_nobody_listed_as_ready_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A new module is refused until its type is in the list both sides read."""
    monkeypatch.setattr("metrics_book_runner.warehouses.refuse_unknown_type", id)
    with pytest.raises(WarehouseRefusal, match=r"^warehouse\.build_not_ready"):
        load_warehouse(WarehouseConfig("future", {}))


@pytest.mark.parametrize(("config", "secret"), CLOUD)
def test_sync_admits_no_cloud_warehouse(config: WarehouseConfig, secret: str) -> None:
    with pytest.raises(WarehouseError, match=r"^export_permissions$"):
        prepare_sync_inputs(config)


@pytest.mark.parametrize(("config", "secret"), CLOUD)
def test_a_build_job_fails_with_the_refusal_and_builds_nothing(
    project: Project,
    database: Database,
    config: WarehouseConfig,
    secret: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(secret, MARKER)
    stack_path: Path = project.root / "stack.yml"
    document = yaml.safe_load(stack_path.read_text())
    document["warehouse"] = {"type": config.type, "settings": dict(config.settings)}
    stack_path.write_text(yaml.safe_dump(document))
    outcome = execute(
        load_project(project.root), "transform", trigger="manual", arguments={}
    )
    assert outcome.status == "failed"
    assert "warehouse.build_not_ready" in (outcome.error or "")
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute(
            "select error, git_sha from run where id = %s", (outcome.run_id,)
        ).fetchone() == (outcome.error, GIT_SHA)
        assert connection.execute(
            "select count(*) from run_step where run_id = %s and kind = 'dbt_build'",
            (outcome.run_id,),
        ).fetchone() == (0,)
    assert MARKER not in (outcome.error or "")


def test_the_steps_of_an_unknown_warehouse_get_no_environment() -> None:
    with pytest.raises(WarehouseError, match=r"'future' has no module"):
        child_environment(WarehouseConfig("future", {}), "dbt_build", set())


def test_every_warehouse_that_cannot_build_names_its_steps_login() -> None:
    waiting = [
        module.name
        for module in pkgutil.iter_modules(warehouses.__path__)
        if module.name not in warehouses.SUPPORT_MODULES
        and build_not_ready(module.name)
    ]
    assert "snowflake" in waiting
    for name in waiting:
        child_environment(WarehouseConfig(name, {}), "dbt_build", set())


@pytest.mark.parametrize("kind", ["dlt_pipeline", "dbt_build", "lineage"])
def test_the_steps_environment_needs_no_driver(kind: str) -> None:
    """The standard jobs image holds no driver of a cloud warehouse, and the worker
    asks for this environment before it starts."""
    script = (
        "import sys\n"
        "from metrics_book.project import WarehouseConfig\n"
        "from metrics_book_runner.warehouses import child_environment\n"
        "import os\n"
        "sys.modules['snowflake'] = None\n"
        "before = dict(os.environ)\n"
        f"found = child_environment(WarehouseConfig('snowflake', {SETTINGS!r}), "
        f"{kind!r}, {{'WAREHOUSE_SNOWFLAKE_PRIVATE_KEY'}})\n"
        "assert found.inherited or found.supplied\n"
        "assert dict(os.environ) == before\n"
    )
    ran = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, check=False
    )
    assert ran.returncode == 0, ran.stderr


def test_the_worker_says_so_once_and_keeps_taking_requests(
    database: Database, project: Project, jobs_runner: runner.Runner
) -> None:
    stack_path = project.root / "stack.yml"
    document = yaml.safe_load(stack_path.read_text())
    document["warehouse"] = {"type": "snowflake", "settings": dict(SETTINGS)}
    stack_path.write_text(yaml.safe_dump(document))
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        connection.execute(
            "insert into catalog_sync(git_sha,status,input_hash) "
            "values(%s,'passed','ready')",
            (GIT_SHA,),
        )
        jobs_runner.load(project.root)
        worker = jobs_runner.console("worker")
        try:
            for _ in range(2):
                request_id = records.request_job(
                    connection, "noop", {}, by="test", trigger="manual"
                )
                wait_until(
                    lambda request_id=request_id: (
                        connection.execute(
                            "select run.status from job_request "
                            "join run on run.id = job_request.run_id "
                            "where job_request.id = %s",
                            (request_id,),
                        ).fetchone()
                        == ("passed",)
                    )
                )
        finally:
            worker.send_signal(SIGTERM)
            output = worker.communicate(timeout=15)[0]
    assert worker.returncode == 128 + SIGTERM, output
    assert output.count("serving_bootstrap_failed") == 1
    assert "warehouse.build_not_ready" in output
