import json
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from cli_support import Repository
from typer.testing import CliRunner

from metrics_book.checks import registry
from metrics_book.checks.registry import Check, register
from metrics_book.checks.services import API_TEST_STACK
from metrics_book.cli import app


@pytest.fixture
def node_checkout(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> Repository:
    registry.load_checks()
    monkeypatch.setattr(registry, "_checks", list(registry._checks))
    repository.write(".gitignore", "node_modules/\n.metrics_book/\n")
    repository.write("package.json", '{"private": true}\n')
    repository.write("pnpm-workspace.yaml", "packages: ['apps/*']\n")
    repository.write("apps/probe/package.json", '{"name": "probe"}\n')
    repository.commit("Create a Node workspace")
    register(
        Check(
            "python_probe",
            "python",
            (
                sys.executable,
                "-c",
                "from pathlib import Path; Path('python_started').touch()",
            ),
            lambda _: True,
            required=True,
        )
    )
    return repository


@pytest.mark.parametrize("missing", ["node_modules", "apps/probe/node_modules"])
@pytest.mark.parametrize("json_output", [False, True])
@pytest.mark.parametrize("borrow_api", [False, True])
def test_missing_node_packages_refuse_once_before_any_check(
    node_checkout: Repository, missing: str, json_output: bool, borrow_api: bool
) -> None:
    if borrow_api:
        registry._checks[:] = [
            replace(
                each,
                argv=(*each.argv, "{python_package}"),
                package_services={Path("apps/cli"): frozenset({API_TEST_STACK})},
            )
            for each in registry._checks
            if each.name == "python_probe"
        ]
        missing = missing.replace("apps/probe", "apps/api")
        node_checkout.write("apps/cli/pyproject.toml", "")
        node_checkout.write("apps/cli/probe.py", "")
        node_checkout.git("add", "apps/cli/probe.py")
    else:
        node_checkout.write("apps/probe/main.ts", "export {};\n")
        node_checkout.git("add", "apps/probe/main.ts")
    if missing != "node_modules":
        (node_checkout.root / "node_modules").mkdir()

    result = CliRunner().invoke(
        app, ["check", "--staged", "--jobs", "1", *(["--json"] if json_output else [])]
    )

    assert result.exit_code == 1, result.output
    if json_output:
        document = json.loads(result.stdout)
        assert document["checks"] == []
        assert len(document["refusals"]) == 1
        refusal = document["refusals"][0]
        assert refusal["code"] == "check.node_modules_missing"
        assert refusal["field"] == missing
        assert refusal["suggestion"] == "pnpm install --frozen-lockfile"
    else:
        assert result.stdout == ""
        assert len(result.stderr.splitlines()) == 1
        assert missing in result.stderr
        assert "pnpm install --frozen-lockfile" in result.stderr
    assert not (node_checkout.root / "python_started").exists()
    assert not (node_checkout.root / ".metrics_book/state/check").exists()


def test_python_only_plan_runs_without_node_packages(node_checkout: Repository) -> None:
    result = CliRunner().invoke(app, ["check", "--staged", "--jobs", "1", "--json"])

    assert result.exit_code == 0, result.output
    assert (node_checkout.root / "python_started").is_file()
    assert json.loads(result.stdout)["refusals"] == []


def test_dry_run_can_plan_node_checks_without_packages(
    node_checkout: Repository,
) -> None:
    node_checkout.write("apps/probe/main.ts", "export {};\n")
    node_checkout.git("add", "apps/probe/main.ts")

    result = CliRunner().invoke(app, ["check", "--staged", "--dry-run", "--json"])

    assert result.exit_code == 0, result.output
    assert any(
        each["argv"][0] == "pnpm" for each in json.loads(result.stdout)["planned"]
    )
    assert not (node_checkout.root / ".metrics_book/state/check").exists()
