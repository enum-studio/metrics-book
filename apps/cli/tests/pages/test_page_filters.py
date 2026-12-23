"""A page's filters: plain names, always shown ones and the needed one."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.pages import load_pages, load_shell
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages


def write(root: Path, filters: list[Any], page: str = "partners/overview") -> None:
    document = {"page": "Partners", "filters": filters, "sections": []}
    (root / f"pages/{page}.yml").write_text(yaml.safe_dump(document))


def problems(root: Path) -> list[tuple[str | None, str | None, str | None]]:
    found = check_pages(root / "semantic", read_repo(root / "semantic"))
    return [(p.code, p.field, p.suggestion) for p in found]


def compiled(root: Path, path: str = "partners/overview") -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    return next(page for page in catalog["pages"] if page["path"] == path)


def test_plain_names_compile_as_they_did(page_project: Path) -> None:
    write(page_project, ["period", "country"])
    assert problems(page_project) == []
    page = compiled(page_project)
    assert page["filters"] == ["period", "country"]
    assert "filter_options" not in page


def test_only_a_dimension_filter_may_switch_narrowing_off(page_project: Path) -> None:
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    named = {entry["name"]: entry for entry in shell["filters"]}
    named["country"]["narrowed"] = False
    path.write_text(yaml.safe_dump(shell))
    assert problems(page_project) == []
    compiled_shell = json.loads(page_catalog_json(page_project))["shell"]
    kept = {entry["name"]: entry for entry in compiled_shell["filters"]}
    assert kept["country"]["narrowed"] is False

    named["period"]["narrowed"] = False
    path.write_text(yaml.safe_dump(shell))
    assert [field for _, field, _ in problems(page_project)] != []


def test_under_is_a_parent_filter_that_can_narrow(page_project: Path) -> None:
    (page_project / "semantic/models/classes.aml").write_text(
        "Model categories { dimension name { type: 'text' primary_key: true } }\n"
        "Model classes { dimension subcategory { type: 'text' } "
        "dimension category_name { type: 'text' } }\n"
        "Dataset venue_classes { models: [categories, classes] "
        "relationships: [relationship(classes.category_name > categories.name, true)] }"
    )
    path = page_project / "shell.yml"
    before = yaml.safe_load(path.read_text())

    def refused(**under: str) -> list[str | None]:
        shell = json.loads(json.dumps(before))
        for name, dimension in (
            ("category", "categories.name"),
            ("subcategory", "classes.subcategory"),
        ):
            entry = {"name": name, "dimension": dimension}
            if name in under:
                entry["under"] = under[name]
            shell["filters"].append(entry)
        path.write_text(yaml.safe_dump(shell))
        return [code for code, _, _ in problems(page_project)]

    assert refused(subcategory="category") == []
    compiled_shell = json.loads(page_catalog_json(page_project))["shell"]
    kept = {entry["name"]: entry for entry in compiled_shell["filters"]}
    assert kept["subcategory"]["under"] == "category"

    assert refused(subcategory="categroy") == ["pages.unknown_filter"]
    # The many side never narrows the one side.
    assert refused(category="subcategory") == ["pages.filter_conflict"]
    assert refused(category="subcategory", subcategory="category") == [
        "pages.filter_conflict",
        "pages.filter_conflict",
    ]
    assert refused(subcategory="subcategory") == ["pages.filter_conflict"]


def test_shown_and_needed_filters_compile_beside_the_names(page_project: Path) -> None:
    write(page_project, ["period", {"name": "country", "show": "always"}])
    assert problems(page_project) == []
    page = compiled(page_project)
    assert page["filters"] == ["period", "country"]
    assert page["filter_options"] == {"country": {"show": "always"}}

    write(page_project, [{"name": "country", "needed": "several"}, "period"])
    assert problems(page_project) == []
    page = compiled(page_project)
    assert page["filters"] == ["country", "period"]
    # The datasets say where the values to choose from are read.
    assert page["filter_options"] == {
        "country": {"needed": "several", "datasets": ["sales"]}
    }


@pytest.mark.parametrize(
    ("filters", "code", "field", "suggestion"),
    [
        (
            [{"name": "contry", "needed": "one"}],
            "pages.unknown_filter",
            "filters.0.name",
            "country",
        ),
        (
            ["country", {"name": "country", "show": "always"}],
            "pages.filter_repeated",
            "filters.1.name",
            "Remove one of the two country entries",
        ),
        (
            [{"name": "period", "needed": "one"}],
            "pages.filter_conflict",
            "filters.0.needed",
            "Write the plain name: period",
        ),
        (
            [{"name": "compare", "show": "always"}],
            "pages.filter_conflict",
            "filters.0.show",
            "Write the plain name: compare",
        ),
        (
            [{"name": "country", "needed": "one", "show": "always"}],
            "pages.filter_conflict",
            "filters.0.show",
            "Use {name: country, needed: one}",
        ),
    ],
)
def test_contradictions_are_refused_with_what_would_pass(
    page_project: Path, filters: list[Any], code: str, field: str, suggestion: str
) -> None:
    write(page_project, filters)
    assert problems(page_project) == [(code, field, suggestion)]


def test_an_entity_page_does_not_need_its_own_entity(page_project: Path) -> None:
    shell = yaml.safe_load((page_project / "shell.yml").read_text())
    shell["filters"].append({"name": "which", "dimension": "partners.partner"})
    (page_project / "shell.yml").write_text(yaml.safe_dump(shell))
    write(page_project, [{"name": "which", "needed": "one"}], "partners/[partner]")
    assert problems(page_project) == [
        ("pages.filter_conflict", "filters.0.needed", "Remove which from filters")
    ]


def test_an_unknown_option_is_refused_by_the_schema(page_project: Path) -> None:
    write(page_project, [{"name": "country", "needed": "yes"}])
    with pytest.raises(ProjectError, match="must be one of"):
        load_pages(page_project)


def test_page_list_names_the_filter_an_agent_must_pass(page_project: Path) -> None:
    write(page_project, ["period", {"name": "country", "needed": "one"}])
    listed = CliRunner().invoke(app, ["page", "list", "--json"])
    assert listed.exit_code == 0
    pages = {p["path"]: p for p in json.loads(listed.stdout)["pages"]}
    assert pages["partners/overview"]["needed_filters"] == [
        {"name": "country", "values": "one", "dimension": "partners.country"}
    ]
    assert pages["partners/[partner]"]["needed_filters"] == []

    # One with a default is never open, so a read need not name it.
    shell = yaml.safe_load((page_project / "shell.yml").read_text())
    country = next(f for f in shell["filters"] if f["name"] == "country")
    country["default"] = "AE"
    (page_project / "shell.yml").write_text(yaml.safe_dump(shell))
    listed = CliRunner().invoke(app, ["page", "list", "--json"])
    pages = {p["path"]: p for p in json.loads(listed.stdout)["pages"]}
    assert pages["partners/overview"]["needed_filters"] == []


def test_a_dimension_filter_may_take_one_value_at_a_time(page_project: Path) -> None:
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    named = {entry["name"]: entry for entry in shell["filters"]}
    named["country"].update(pick="one", default="AE")
    path.write_text(yaml.safe_dump(shell))
    write(page_project, ["period", "country"])
    assert problems(page_project) == []
    compiled_shell = json.loads(page_catalog_json(page_project))["shell"]
    kept = {entry["name"]: entry for entry in compiled_shell["filters"]}
    assert kept["country"]["pick"] == "one"
    listed = CliRunner().invoke(app, ["page", "list", "--json"])
    pages = {p["path"]: p for p in json.loads(listed.stdout)["pages"]}
    assert pages["partners/overview"]["pick_one_filters"] == [
        {"name": "country", "dimension": "partners.country"}
    ]

    write(page_project, [{"name": "country", "needed": "several"}])
    assert problems(page_project) == [
        (
            "pages.filter_conflict",
            "filters.0.needed",
            "Use {name: country, needed: one}, or remove pick: one from country "
            "in shell.yml",
        )
    ]


@pytest.mark.parametrize(
    ("name", "wrong", "field"),
    [
        ("period", {"pick": "one"}, ""),
        ("country", {"pick": "one", "default": ["AE", "QA"]}, ".default"),
    ],
)
def test_pick_takes_a_dimension_filter_and_one_default(
    page_project: Path, name: str, wrong: dict[str, Any], field: str
) -> None:
    path = page_project / "shell.yml"
    shell = load_shell(page_project)
    names = [entry["name"] for entry in shell["filters"]]
    shell["filters"][names.index(name)].update(wrong)
    path.write_text(yaml.safe_dump(shell))
    with pytest.raises(ProjectError) as refused:
        load_shell(page_project)
    assert refused.value.field == f"shell.yml:filters[{names.index(name)}]{field}"
