"""mb domains: list, show and sync."""

import json
import shutil
from pathlib import Path
from typing import Any

import pytest
from testkit.cache import CHECKOUT
from typer.testing import CliRunner

from metrics_book.checks.domains import groups_findings
from metrics_book.cli import app

DOMAINS = """domains:
  sales:
    owner: sales@example.com
  people:
    owner: hr@example.com
"""
DATASET = """@tag('domain:sales')
Dataset orders {
  label: 'Orders'
  data_source_name: 'serve'
  models: [fct_orders]
  relationships: []

  @tag('domain:sales.orders')
  metric order_count {
    label: 'Order count'
    type: 'number'
    definition: @aql count(fct_orders.id);;
  }
}
"""
MODEL = """Model fct_orders {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'marts.fct_orders'
  dimension id {
    label: 'Id'
    type: 'text'
    primary_key: true
    definition: @sql {{ #SOURCE.id }};;
  }
}
"""


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    files = {
        "stack.yml": "format: 2\n",
        "access/domains.yml": DOMAINS,
        "semantic/datasets/orders.dataset.aml": DATASET,
        "semantic/models/fct_orders.model.aml": MODEL,
        "transform/dbt_project.yml": "name: p\nmodels:\n  p:\n    +group: sales\n",
        "transform/models/sources.yml": "sources:\n  - name: hr\n    tables:\n"
        "      - name: salaries\n        config:\n          meta:\n"
        "            domain: people\n",
    }
    for relative, text in files.items():
        (tmp_path / relative).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / relative).write_text(text)
    monkeypatch.chdir(tmp_path)
    return tmp_path


def run(*arguments: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, ["domains", *arguments, "--json"])
    return result.exit_code, json.loads(result.stdout)


def test_the_list_gives_owner_restriction_and_counts(project: Path) -> None:
    code, out = run()

    assert code == 0
    rows = {row["name"]: row for row in out["domains"]}
    assert rows["sales"]["owner"] == "sales@example.com"
    assert rows["sales"]["restricted"] is False
    assert rows["sales"]["counts"] == {
        "datasets": 1,
        "models": 1,
        "raw_tables": 0,
        "metrics": 1,
    }
    assert rows["people"]["counts"]["raw_tables"] == 1
    assert out["undeclared"] == []


def test_a_domain_a_resource_names_but_nobody_declares_is_listed_as_undeclared(
    project: Path,
) -> None:
    (project / "access/domains.yml").write_text("domains:\n  sales: {owner: a@b.c}\n")

    code, out = run()

    assert code == 0
    assert out["undeclared"] == ["people"]


def test_show_lists_what_is_in_the_domain_and_who_opens_it(project: Path) -> None:
    code, out = run("show", "sales")

    assert code == 0
    assert [each["name"] for each in out["datasets"]] == ["orders"]
    assert [each["name"] for each in out["metrics"]] == ["orders.order_count"]
    assert out["metrics"][0]["domain"] == "sales.orders"
    assert [each["name"] for each in out["models"]] == ["p"]
    assert out["roles"] == ["admin", "sales_viewer", "viewer"]
    assert out["restricts_downstream"] == []


def test_show_refuses_an_unknown_domain_with_the_nearest(project: Path) -> None:
    code, out = run("show", "sale")

    assert code == 1
    refusal = out["refusals"][0]
    assert refusal["code"] == "domains.unknown"
    assert refusal["field"] == "domain"
    assert refusal["value"] == "sale"
    assert "Use sales" in refusal["suggestion"]


def test_a_malformed_domains_yml_is_refused_by_the_list(project: Path) -> None:
    (project / "access/domains.yml").write_text("domains:\n  sales: {}\n")

    code, out = run()

    assert code == 1
    assert out["refusals"][0]["code"] == "domains.invalid"
    assert out["refusals"][0]["field"] == "access/domains.yml:domains.sales"


def test_sync_dry_run_shows_the_diff_and_writes_nothing(project: Path) -> None:
    code, out = run("sync", "--dry-run")

    assert code == 0
    assert out["dry_run"] is True
    assert out["files"] == ["transform/models/_groups.yml"]
    assert "+  - name: people" in out["diff"]
    assert not (project / "transform/models/_groups.yml").exists()


def test_sync_writes_the_groups_that_the_check_then_accepts(project: Path) -> None:
    assert [e["code"] for e in groups_findings(project)] == ["domains.groups_stale"]

    code, out = run("sync")

    assert code == 0
    assert out["changed"] == ["transform/models/_groups.yml"]
    written = (project / "transform/models/_groups.yml").read_text()
    assert "- name: people" in written
    assert 'email: "hr@example.com"' in written
    assert groups_findings(project) == []
    # A second run changes nothing.
    again_code, again = run("sync")
    assert again_code == 0
    assert again["changed"] == []
    assert again["diff"] == ""


def test_sync_writes_in_the_first_model_path(project: Path) -> None:
    (project / "transform/dbt_project.yml").write_text(
        "name: p\nmodel-paths: [marts, more]\n"
    )

    code, _ = run("sync")

    assert code == 0
    assert (project / "transform/marts/_groups.yml").is_file()


def test_sync_without_a_dbt_project_has_nothing_to_write(project: Path) -> None:
    (project / "transform/dbt_project.yml").unlink()

    code, out = run("sync")

    assert code == 0
    assert out["files"] == []


def test_an_empty_groups_file_with_no_domains_is_left_alone_by_both(
    project: Path,
) -> None:
    (project / "access/domains.yml").write_text("domains: {}\n")
    (project / "transform/models").mkdir(parents=True, exist_ok=True)
    (project / "transform/models/_groups.yml").write_text("")

    assert groups_findings(project) == []
    code, out = run("sync")
    assert code == 0
    assert out["changed"] == []


@pytest.mark.parametrize("dry_run", [True, False])
def test_sync_refuses_a_groups_file_that_is_a_link(
    project: Path, tmp_path_factory: pytest.TempPathFactory, dry_run: bool
) -> None:
    secret = tmp_path_factory.mktemp("outside") / "credentials"
    secret.write_text("not for the diff\n")
    (project / "transform/models").mkdir(parents=True, exist_ok=True)
    (project / "transform/models/_groups.yml").symlink_to(secret)

    code, out = run("sync", *(["--dry-run"] if dry_run else []))

    assert code == 1
    assert out["refusals"][0]["code"] == "brand.symlink"
    assert "not for the diff" not in json.dumps(out)
    assert secret.read_text() == "not for the diff\n"
    assert [e["value"] for e in groups_findings(project)] == ["symlink"]


def test_sync_refuses_a_model_path_that_leaves_transform(project: Path) -> None:
    (project / "transform/dbt_project.yml").write_text(
        "name: p\nmodel-paths: [../access]\n"
    )

    code, out = run("sync", "--dry-run")

    assert code == 1
    assert out["refusals"][0]["code"] == "brand.outside_project"


def test_counts_come_from_the_manifest_so_a_folder_group_counts_each_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "project"
    shutil.copytree(CHECKOUT / "stack/testkit/fixtures/restricted_domains", root)
    (root / "stack.yml").write_text("format: 2\n")
    monkeypatch.chdir(root)

    code, out = run()

    assert code == 0
    assert out["counted_from"] == "manifest"
    rows = {row["name"]: row["counts"] for row in out["domains"]}
    # fct_pay by its folder, fct_bonus by its own group, and the ephemeral
    # stg_salaries by nothing: only a node's own domain counts.
    assert rows["people"] == {
        "datasets": 0,
        "models": 2,
        "raw_tables": 1,
        "metrics": 0,
    }
    assert rows["sales"]["raw_tables"] == 1
    assert rows["sales"]["datasets"] == 1
