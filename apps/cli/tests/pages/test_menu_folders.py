"""Folders in a menu group of shell.yml: read by every command that reads the
menu, carried by each entry in the catalog, and held to their form by mb check."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.layouts import page_layout
from metrics_book.project.pages import load_shell, menu_entries
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

ENTITY = {"page": "partners/[partner]", "badge": "number_of_partners"}


def with_pages(root: Path, *pages: Any, **group: Any) -> None:
    shell = root / "shell.yml"
    document = yaml.safe_load(shell.read_text())
    document["groups"] = [{"name": "Partners", **group, "pages": list(pages)}]
    shell.write_text(yaml.safe_dump(document, sort_keys=False))


def findings(root: Path) -> list[Problem]:
    return [
        p
        for p in check_pages(root / "semantic", read_repo(root / "semantic"))
        if p.path.name == "shell.yml"
    ]


def test_the_catalog_lists_every_page_and_each_says_its_folder(
    page_project: Path,
) -> None:
    with_pages(
        page_project,
        {
            "folder": "Accounts",
            "icon": "handshake",
            "pages": ["partners/overview", {"app": "goals"}],
        },
        ENTITY,
    )
    assert findings(page_project) == []
    [group] = json.loads(page_catalog_json(page_project))["shell"]["groups"]
    folder = {"name": "Accounts", "icon": "handshake"}
    # One flat list: whoever reads a group's pages reads them all.
    assert group["pages"] == [
        {"page": "partners/overview", "folder": folder},
        {"app": "goals", "folder": folder},
        {
            "page": "partners/[partner]",
            "badge": {"metric": "number_of_partners", "dataset": "sales"},
        },
    ]


def test_a_menu_without_folders_compiles_as_before(page_project: Path) -> None:
    with_pages(page_project, "partners/overview", ENTITY)
    [group] = json.loads(page_catalog_json(page_project))["shell"]["groups"]
    assert group["pages"][0] == "partners/overview"
    assert "folder" not in group["pages"][1]


def test_a_page_in_a_folder_takes_the_layout_of_its_group(page_project: Path) -> None:
    with_pages(
        page_project,
        {"folder": "Accounts", "pages": ["partners/overview"]},
        layout="fill",
    )
    shell = load_shell(page_project)
    assert page_layout("partners/overview", {}, None, shell) == (
        "fill",
        "group:Partners",
    )
    assert [e.page for e in menu_entries(shell["groups"][0])] == ["partners/overview"]


def test_the_book_counts_a_guide_wherever_it_stands(
    page_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (page_project / "pages/start.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Start",
                "kind": "guide",
                "sections": [{"blocks": [{"prose": {"text": "Hello"}}]}],
            }
        )
    )
    with_pages(page_project, {"folder": "First", "pages": ["start"]}, book=True)
    monkeypatch.chdir(page_project)
    result = CliRunner().invoke(app, ["book", "coverage", "--json"])
    assert json.loads(result.stdout)["guides"] == ["start"]


@pytest.mark.parametrize(
    ("pages", "code", "field", "value"),
    [
        (
            [{"folder": "Accounts", "pages": []}],
            "pages.folder_empty",
            "groups.0.pages.0.pages",
            "Accounts",
        ),
        (
            [
                {
                    "folder": "Accounts",
                    "pages": [{"folder": "Small", "pages": ["partners/overview"]}],
                }
            ],
            "pages.folder_nested",
            "groups.0.pages.0.pages.0.folder",
            "Small",
        ),
        (
            [
                {"folder": "Accounts", "pages": ["partners/overview"]},
                {"folder": "Accounts", "pages": [ENTITY]},
            ],
            "pages.folder_repeated",
            "groups.0.pages.1.folder",
            "Accounts",
        ),
        (
            ["partners/overview", {"folder": "All", "pages": ["partners/overview"]}],
            "pages.listed_twice",
            "groups.0.pages.1.pages.0",
            "partners/overview",
        ),
        (
            [{"folder": "All", "icon": "hand-shake", "pages": ["partners/overview"]}],
            "pages.unknown_icon",
            "groups.0.pages.0.icon",
            "hand-shake",
        ),
        (
            [{"folder": "All", "pages": ["partners/overviw"]}],
            "pages.unknown_page",
            "groups.0.pages.0.pages.0",
            "partners/overviw",
        ),
    ],
)
def test_a_wrong_folder_is_refused_where_it_stands(
    page_project: Path, pages: list[Any], code: str, field: str, value: str
) -> None:
    with_pages(page_project, *pages)
    [problem] = findings(page_project)
    assert (problem.code, problem.field, problem.value, problem.severity) == (
        code,
        field,
        value,
        "error",
    )
    assert problem.rule and problem.suggestion


def test_the_book_takes_no_folder(page_project: Path) -> None:
    with_pages(
        page_project, {"folder": "First", "pages": ["partners/overview"]}, book=True
    )
    assert "pages.folder_in_book" in {p.code for p in findings(page_project)}


def test_a_page_twice_in_a_group_without_folders_is_only_noted(
    page_project: Path,
) -> None:
    # Such a file passed before there were folders, so it still does.
    with_pages(page_project, "partners/overview", {"page": "partners/overview"})
    [problem] = findings(page_project)
    assert (problem.code, problem.severity) == ("pages.listed_twice", "warning")


@pytest.mark.parametrize("inside", [[], [{"folder": "Small", "pages": ["a"]}]])
def test_a_build_refuses_what_the_check_does(
    page_project: Path, inside: list[Any]
) -> None:
    with_pages(page_project, {"folder": "Accounts", "pages": inside})
    with pytest.raises(ProjectError):
        load_shell(page_project)
