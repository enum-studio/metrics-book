import shlex
import subprocess
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks.cerbos import _server_refusal, main, project_of
from metrics_book.project import parse_yaml

OVERLAY = Path("compose.warehouse_gateway.yml")
SCRIPT = Path(".metrics_book/stack/runner/src/metrics_book_runner/warehouse_gateway.py")


@pytest.mark.parametrize(
    "attack",
    ["egress", "port", "cerbos", "api_url", "script", "overlay_link", "script_link"],
)
def test_gateway_managed_inputs_refuse_edits(
    tmp_path: Path, attack: str, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / (SCRIPT if attack.startswith("script") else OVERLAY)
    assert project_of(path) == root
    assert _server_refusal(root) is None
    if attack.endswith("link"):
        outside = tmp_path / "planted"
        outside.write_bytes(path.read_bytes())
        path.unlink()
        path.symlink_to(outside)
    elif attack == "script":
        original = path.read_text()
        assert "if host not in self.hosts():" in original
        path.write_text(original.replace("if host not in self.hosts():", "if False:"))
    else:
        document = yaml.safe_load(path.read_text())
        if attack == "egress":
            document["services"]["anfra"]["networks"] = ["warehouse_gateway", "egress"]
        elif attack == "port":
            document["services"]["anfra"]["ports"] = ["7878:7878"]
        elif attack == "api_url":
            document["services"]["api"] = {
                "environment": {"ANFRA_URL": "http://different.invalid:7878"}
            }
        else:
            document["services"]["cerbos"] = {"image": "attacker/cerbos:latest"}
        path.write_text(yaml.safe_dump(document))
    refusal = _server_refusal(root)
    assert refusal is not None and str(path) in refusal
    if attack == "api_url":
        assert main([str(path)]) == 1
        assert "differs from what mb generates" in capsys.readouterr().out


@pytest.mark.parametrize("needed", [False, True])
@pytest.mark.parametrize("missing", [OVERLAY, SCRIPT])
def test_gateway_files_are_required_only_when_selected(
    tmp_path: Path, needed: bool, missing: Path
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    if needed:
        stack = root / "stack.yml"
        document = yaml.safe_load(stack.read_text())
        document["warehouse"] = {
            "type": "bigquery",
            "settings": {
                "project": "test",
                "location": "EU",
                "reader_service_account": "reader@test.iam.gserviceaccount.com",
                "max_bytes_billed_per_query": 1,
                "max_chain_runs_per_day": 1,
            },
        }
        stack.write_text(yaml.safe_dump(document))
    (root / missing).unlink()
    assert (_server_refusal(root) is not None) == needed


@pytest.mark.parametrize("missing", [OVERLAY, SCRIPT])
def test_gateway_refusal_repair_restores_the_generated_file(
    tmp_path: Path, missing: Path
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / missing
    path.write_text("changed")
    refusal = _server_refusal(root)
    assert refusal is not None
    command = shlex.split(refusal.split("; run ", 1)[1])
    subprocess.run(command, check=True, capture_output=True)
    assert _server_refusal(root) is None


def test_stack_file_selects_the_gateway_check(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    assert project_of(root / "stack.yml") == root


def test_gateway_check_refuses_a_non_string_warehouse_type(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / "stack.yml"
    document = parse_yaml(path.name, path.read_text())
    document["warehouse"]["type"] = [{"field": "private fixture value"}]
    path.write_text(yaml.safe_dump(document))
    refusal = _server_refusal(root)
    assert refusal is not None
    import json

    measured = json.loads(refusal)
    assert measured["code"] == "warehouse_type_invalid"
    assert measured["field"] == "warehouse.type"
    assert measured["value"] == "list"
    assert "private fixture value" not in refusal
    assert measured["rule"] and measured["suggestion"]
