"""A shell page entry may name the lucide icon the sidebar draws before it."""

from pathlib import Path

import yaml

from metrics_book.assets import ASSETS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


def with_icon(root: Path, icon: str) -> list[Problem]:
    shell = root / "shell.yml"
    document = yaml.safe_load(shell.read_text())
    page = document["groups"][0]["pages"][0]
    name = page if isinstance(page, str) else page["page"]
    document["groups"][0]["pages"][0] = {"page": name, "icon": icon}
    shell.write_text(yaml.safe_dump(document, sort_keys=False))
    return [
        p
        for p in check_pages(root / "semantic", read_repo(root / "semantic"))
        if p.code.startswith("pages.") and "icon" in (p.code + p.field)
    ]


def test_a_known_icon_passes(page_project: Path) -> None:
    assert with_icon(page_project, "handshake") == []


def test_an_unknown_icon_is_refused_with_the_nearest_names(
    page_project: Path,
) -> None:
    [problem] = with_icon(page_project, "hand-shake")
    assert problem.code == "pages.unknown_icon"
    assert problem.field == "groups.0.pages.0.icon"
    assert problem.value == "hand-shake"
    assert "handshake" in problem.suggestion


def test_the_icon_list_is_unique_kebab_case() -> None:
    import json

    names = json.loads((ASSETS / "shell_icons.json").read_text())
    assert len(set(names)) == len(names)
    assert all(n == n.lower() and " " not in n and "_" not in n for n in names)
