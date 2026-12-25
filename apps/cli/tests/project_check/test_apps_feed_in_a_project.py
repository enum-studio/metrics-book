"""From nothing to a metric: a project made by mb init, with an app and the models of
its feed as mb writes them, passes mb check --all on each warehouse's stack.yml."""

from pathlib import Path

import pytest
import yaml
from project_check_support import check_all, choose_review_owner
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.project import parse_yaml

# Of what the command writes: dbt's own parse, build and rules, and the semantic layer.
READS_THEM = {"dbt_rules", "dbt_catalog", "dbt_project_evaluator", "semantic_rules"}


def mb(*arguments: str) -> None:
    result = CliRunner().invoke(app, list(arguments))
    assert result.exit_code == 0, result.output


SETTINGS = {
    "duckdb": {},
    "bigquery": {
        "project": "sample",
        "location": "EU",
        "max_bytes_billed_per_query": 1,
        "max_chain_runs_per_day": 1440,
    },
}


@pytest.mark.parametrize("warehouse", ["duckdb", "bigquery"])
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
    stack = parse_yaml("stack.yml", (root / "stack.yml").read_text())
    assert stack["warehouse"]["type"] == "duckdb"
    stack["warehouse"] = {"type": warehouse, "settings": SETTINGS[warehouse]}
    (root / "stack.yml").write_text(yaml.safe_dump(stack))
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
