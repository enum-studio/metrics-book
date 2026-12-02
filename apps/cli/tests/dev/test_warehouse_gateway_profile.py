import json
import re
from dataclasses import replace
from pathlib import Path

import pytest
import yaml
from dev_support import COMMIT
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import project_images
from metrics_book.dev.stack import Stack
from metrics_book.project import ProjectError


@pytest.mark.parametrize("kind", ["duckdb", "postgres", "bigquery", "snowflake"])
def test_only_external_warehouses_enable_the_gateway(
    acme: Path, kind: str, monkeypatch: pytest.MonkeyPatch, executor: object
) -> None:
    path = acme / "stack.yml"
    document = yaml.safe_load(path.read_text())
    document["schedules"] = []
    document["checks"] = {"off": []}
    settings = {
        "bigquery": {
            "project": "test",
            "location": "EU",
            "reader_service_account": "reader@test.iam.gserviceaccount.com",
            "max_bytes_billed_per_query": 123456,
            "max_chain_runs_per_day": 3,
        },
        "snowflake": {
            "account": "sample-org",
            "database": "analytics",
            "warehouse": "compute_wh",
            "owner_user": "owner",
            "owner_role": "owner",
            "reader_user": "reader",
            "reader_role": "reader",
            "statement_timeout_seconds": 30,
            "max_chain_runs_per_day": 3,
        },
    }.get(kind, {})
    document["warehouse"] = {"type": kind, "settings": settings}
    path.write_text(yaml.safe_dump(document))
    needs_gateway = kind in {"bigquery", "snowflake"}
    if not needs_gateway:
        (acme / "compose.warehouse_gateway.yml").unlink(missing_ok=True)
    (acme / "overlay").write_text("services: {}\n")
    stack = Stack(
        acme,
        derive_dev_identity(acme),
        project_images("acme", COMMIT),
        acme / "overlay",
        (),
    )
    for opened in (stack, replace(stack, with_monitoring=True)):
        environment = opened.environment()
        assert "COMPOSE_PROFILES" not in environment
        assert "MB_WAREHOUSE_PROXY" not in environment
        for stage in (("up", "--detach", "--wait"), ("down",), ("logs",), ("create",)):
            argv = opened.compose(*stage)
            assert (
                str(acme / "compose.warehouse_gateway.yml") in argv
            ) == needs_gateway
            if needs_gateway:
                index = argv.index(str(acme / "compose.warehouse_gateway.yml"))
                assert argv[index - 1] == "--file"
    monkeypatch.chdir(acme)
    result = CliRunner().invoke(app, ["build"])
    assert result.exit_code == 0, result.stderr
    declaration = "COMPOSE_FILE=compose.yml:compose.warehouse_gateway.yml"
    assert (declaration in result.stdout.splitlines()) == needs_gateway

    result = CliRunner().invoke(app, ["build", "--json"])
    assert result.exit_code == 0, result.stderr
    details = json.loads(result.stdout)
    assert set(details["images"]) == {
        f"MB_{name}_IMAGE" for name in ("API", "JOBS", "ANFRA", "CERBOS")
    }
    assert details.get("compose_file") == (
        "compose.yml:compose.warehouse_gateway.yml" if needs_gateway else None
    )
    if needs_gateway:
        for service in ("warehouse_gateway", "warehouse_relay"):
            result = CliRunner().invoke(app, ["dev", "logs", service])
            assert result.exit_code == 0, result.stderr
            assert service in executor.calls[-1].argv


@pytest.mark.parametrize("open_demo", [True, False])
def test_only_an_open_demo_opens_its_stack_without_search(
    acme: Path, open_demo: bool
) -> None:
    # access/anonymous.yml lets a demo leave search out; any other project needs it.
    path = acme / "stack.yml"
    # Edited as text: a YAML round trip would turn the key `off` into false.
    text = re.sub(r"^search:\n(?:  .*\n)*", "", path.read_text(), flags=re.M)
    assert "search:" not in text
    path.write_text(text)
    if open_demo:
        (acme / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    (acme / "overlay").write_text("services: {}\n")
    stack = Stack(
        acme,
        derive_dev_identity(acme),
        project_images("acme", COMMIT),
        acme / "overlay",
        (),
        with_monitoring=True,
    )
    if not open_demo:
        for opening in (stack.environment, lambda: stack.compose("down")):
            with pytest.raises(ProjectError) as refused:
                opening()
            assert refused.value.field == "stack.yml:search"
        return
    assert stack.environment()["ALERT_RECEIVER"] == "webhook"
    assert stack.compose("down")[0] == "docker"
