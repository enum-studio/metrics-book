"""access/domains.yml: its schema, its loader and the empty file mb init writes."""

from pathlib import Path

import pytest

from metrics_book.assets import ASSETS
from metrics_book.project import ProjectError, parse_yaml, validate
from metrics_book.project.domains import (
    first_segment,
    groups_text,
    load_domains,
    model_path,
)

FILE = "access/domains.yml"
DECLARED = """domains:
  people:
    owner: hr@example.com
    restricted: true
  inventory:
    owner: ops@example.com
"""


def project(tmp_path: Path, text: str | None = DECLARED) -> Path:
    (tmp_path / "stack.yml").write_text("format: 1\n")
    if text is not None:
        (tmp_path / "access").mkdir()
        (tmp_path / FILE).write_text(text)
    return tmp_path


def test_domains_yml_declares_an_owner_and_a_restriction_that_defaults_to_open(
    tmp_path: Path,
) -> None:
    domains = load_domains(project(tmp_path))

    assert sorted(domains) == ["inventory", "people"]
    assert domains["people"].restricted is True
    assert domains["inventory"].restricted is False
    assert domains["inventory"].owner == "ops@example.com"


def test_a_project_without_domains_yml_declares_none(tmp_path: Path) -> None:
    assert load_domains(tmp_path) == {}


def test_the_file_mb_init_writes_declares_no_domain() -> None:
    document = parse_yaml(FILE, (ASSETS / "project/domains.yml").read_text())

    validate(FILE, document, "domains")
    assert document == {"domains": {}}


@pytest.mark.parametrize(
    ("text", "field"),
    [
        ("domains:\n  people: {restricted: true}\n", f"{FILE}:domains.people"),
        ("domains:\n  People: {owner: a@b.c}\n", f"{FILE}:domains"),
        ("domains:\n  " + "a" * 64 + ": {owner: a@b.c}\n", f"{FILE}:domains"),
        (
            "domains:\n  people: {owner: a@b.c, restricted: maybe}\n",
            f"{FILE}:domains.people.restricted",
        ),
        (
            "domains:\n  people: {owner: a@b.c, color: red}\n",
            f"{FILE}:domains.people",
        ),
        ("domains:\n  people: {owner: ''}\n", f"{FILE}:domains.people.owner"),
    ],
)
def test_a_file_that_breaks_the_schema_is_refused_with_the_key(
    tmp_path: Path, text: str, field: str
) -> None:
    with pytest.raises(ProjectError) as caught:
        load_domains(project(tmp_path, text))

    assert caught.value.field == field
    assert caught.value.suggestion


def test_a_metric_domain_counts_by_its_first_segment() -> None:
    assert first_segment("sales.orders.net") == "sales"
    assert first_segment("sales") == "sales"


def test_the_groups_block_names_each_domain_with_its_owner(tmp_path: Path) -> None:
    text = groups_text(load_domains(project(tmp_path)))

    assert '  - name: inventory\n    owner:\n      email: "ops@example.com"' in text
    assert text.index("name: inventory") < text.index("name: people")
    assert groups_text({}).endswith("groups: []\n")


def test_groups_go_in_the_first_model_path(tmp_path: Path) -> None:
    root = project(tmp_path)
    assert model_path(root) == "transform/models"
    (root / "transform").mkdir()
    (root / "transform/dbt_project.yml").write_text("model-paths: [marts, more]\n")
    assert model_path(root) == "transform/marts"
