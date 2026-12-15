"""The ecommerce template declares its nine dataset domains as a labelled block of
access/domains.yml, and install and removal keep the dbt groups in step with it
(docs/specs/2026-11-29-access-by-domain.md, decision 9)."""

import json
from pathlib import Path

import pytest
import testkit
import yaml
from templates_support import install, run_templates

from metrics_book.checks.domains import check_root, groups_findings
from metrics_book.project.domain_uses import dbt_uses
from metrics_book.project.domains import load_domains

DOMAINS = {
    "customers",
    "finance",
    "inventory",
    "marketing",
    "operations",
    "profit",
    "returns",
    "sales",
    "site",
}
GROUPS = "transform/models/_groups.yml"


@pytest.fixture
def project(tmp_path: Path) -> Path:
    made = testkit.project(tmp_path / "acme")
    assert install(made).exit_code == 0
    return made


def test_install_declares_the_dataset_domains_none_restricted(project: Path) -> None:
    declared = load_domains(project)

    assert set(declared) == DOMAINS
    assert {each.restricted for each in declared.values()} == {False}
    assert {each.template for each in declared.values()} == {"ecommerce@1"}


def test_the_installed_project_passes_the_domain_checks(project: Path) -> None:
    assert check_root(project) == []
    assert groups_findings(project) == []
    groups = yaml.safe_load((project / GROUPS).read_text())["groups"]
    assert {each["name"] for each in groups} == DOMAINS


def test_the_template_sets_no_dbt_group_and_no_source_domain(project: Path) -> None:
    assert dbt_uses(project) == []


def test_removal_empties_the_domains_and_the_groups_and_passes_the_checks(
    project: Path,
) -> None:
    removed = run_templates("remove", project, "--keep-data")

    assert removed.exit_code == 0, removed.stderr
    text = (project / "access/domains.yml").read_text()
    assert yaml.safe_load(text) == {"domains": {}}
    assert "template:ecommerce" not in text
    assert not (project / GROUPS).exists()
    assert check_root(project) == []
    assert groups_findings(project) == []


def test_removal_keeps_a_projects_own_domain_and_its_group(project: Path) -> None:
    domains = project / "access/domains.yml"
    domains.write_text(domains.read_text() + "  mine:\n    owner: me@example.com\n")

    removed = run_templates("remove", project, "--keep-data")

    assert removed.exit_code == 0, removed.stderr
    assert set(load_domains(project)) == {"mine"}
    assert "name: mine" in (project / GROUPS).read_text()
    assert groups_findings(project) == []


def test_removal_keeps_a_template_domain_a_project_resource_still_names(
    project: Path,
) -> None:
    (project / "transform/models/mine.yml").write_text(
        "models:\n  - name: mine\n    config:\n      group: sales\n"
    )
    (project / "terms/season.md").write_text(
        "---\nname: Season\naliases: []\nrelated: []\nowner: me@example.com\n"
        "domain: sales.orders\n---\nA part of the year.\n"
    )

    removed = run_templates("remove", project, "--keep-data", "--json")

    assert removed.exit_code == 0, removed.stderr
    assert json.loads(removed.stdout)["kept_domains"] == {
        "sales": ["dbt:mine", "term:season"]
    }
    text = (project / "access/domains.yml").read_text()
    assert "template:" not in text
    assert yaml.safe_load(text) == {"domains": {"sales": {"owner": "data@example.com"}}}
    assert load_domains(project)["sales"].template is None
    assert "name: sales" in (project / GROUPS).read_text()
    assert groups_findings(project) == []
    assert check_root(project) == []


def test_removal_refuses_a_linked_folder_of_terms(
    project: Path, tmp_path: Path
) -> None:
    """A term behind the link may still name a domain removal would take away."""
    (tmp_path / "elsewhere").mkdir()
    (project / "terms/linked").symlink_to(tmp_path / "elsewhere")
    before = (project / "access/domains.yml").read_text()

    removed = run_templates("remove", project, "--keep-data", "--json")

    assert removed.exit_code == 1, removed.output
    [refusal] = json.loads(removed.stdout)["refusals"]
    assert refusal["code"] == "template.refused"
    assert "replace the symlinked folder with a real folder" in removed.stdout
    assert (project / "access/domains.yml").read_text() == before


def test_removal_names_each_kept_domain_in_its_text(project: Path) -> None:
    (project / "transform/models/mine.yml").write_text(
        "models:\n  - name: mine\n    config:\n      group: sales\n"
    )

    removed = run_templates("remove", project, "--keep-data")

    assert removed.exit_code == 0, removed.stderr
    assert (
        "Kept domain sales in access/domains.yml as the project's own: dbt:mine "
        "still name it." in removed.stdout
    )
    assert "Kept domain marketing" not in removed.stdout


def test_install_refuses_a_project_domain_the_template_would_replace(
    tmp_path: Path,
) -> None:
    made = testkit.project(tmp_path / "acme")
    (made / "access").mkdir(exist_ok=True)
    (made / "access/domains.yml").write_text(
        "domains:\n  sales:\n    owner: me@example.com\n"
    )

    result = install(made)

    assert result.exit_code != 0
    assert "sales" in result.stderr
    assert (made / "access/domains.yml").read_text().count("sales:") == 1
