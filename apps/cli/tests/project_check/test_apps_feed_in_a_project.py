"""From nothing to a metric: a project made by mb init, with an app and the models of
its feed as mb writes them, passes mb check --all on each warehouse's stack.yml."""

from pathlib import Path

import pytest
from project_check_support import check_all, choose_review_owner
from typer.testing import CliRunner

from metrics_book.cli import app

# Of what the command writes: dbt's own parse, build and rules, and the semantic layer.
READS_THEM = {"dbt_rules", "dbt_catalog", "dbt_project_evaluator", "semantic_rules"}


def mb(*arguments: str) -> None:
    result = CliRunner().invoke(app, list(arguments))
    assert result.exit_code == 0, result.output


@pytest.mark.parametrize("warehouse", ["duckdb", "postgres"])
def test_a_project_with_an_apps_feed_passes_its_check(
    docker_engine: None,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    warehouse: str,
) -> None:
    root = tmp_path / "acme"
    mb("init", str(root), "--name", "acme")
    choose_review_owner(root)
    monkeypatch.chdir(root)
    stack = (root / "stack.yml").read_text()
    assert "type: duckdb" in stack
    (root / "stack.yml").write_text(stack.replace("type: duckdb", f"type: {warehouse}"))
    domains = root / "access/domains.yml"
    domains.write_text(
        domains.read_text().replace(
            "domains: {}", "domains:\n  supply:\n    owner: supply@example.com"
        )
    )
    mb("domains", "sync")
    mb("apps", "new", "purchasing")
    mb("apps", "feed", "purchasing", "--domain", "supply")

    exit_code, checks = check_all()

    failed = {
        name: entry["output_tail"]
        for name, entry in checks.items()
        if not entry["passed"]
    }
    assert failed == {}
    assert exit_code == 0
    assert checks.keys() >= READS_THEM
