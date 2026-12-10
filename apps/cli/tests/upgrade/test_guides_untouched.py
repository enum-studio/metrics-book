"""An upgrade leaves a project's guides alone (docs/specs/2026-12-02-in-app-help.md,
A2, A4 and A7): its business guide, its own app guide and its replacement of a
core guide stay byte for byte, while the catalog lists the new core's guides and
`mb check` notes the replacement the core outgrew without failing."""

import json
import shutil
from pathlib import Path

import pytest
import testkit
import yaml
from typer.testing import CliRunner
from upgrade_support import CORE, commit

from metrics_book import guide_tree
from metrics_book.cli import app
from metrics_book.commands import upgrade
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


def guide(root: Path, name: str, text: str) -> None:
    path = root / "pages" / f"{name}.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        yaml.safe_dump(
            {
                "page": name,
                "kind": "guide",
                "filters": [],
                "sections": [{"title": "Part", "blocks": [{"prose": {"text": text}}]}],
            }
        )
    )


def bytes_of(root: Path) -> dict[str, bytes]:
    files = [root / "shell.yml", *sorted((root / "pages").rglob("*.yml"))]
    return {path.relative_to(root).as_posix(): path.read_bytes() for path in files}


def test_an_upgrade_and_a_build_leave_the_projects_guides_byte_identical(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    old = {g.slug: g.digest for g in guide_tree.core_guides()}
    guide(root, "guides/how-we-work", "Our business, in words.")
    guide(root, "guides/asking-for-access", "Ask the owner.")
    guide(root, "guides/our-goals", "How we read goals here.")
    shell = root / "shell.yml"
    document = yaml.safe_load(shell.read_text()) or {}
    document["groups"] = [
        {"name": "Book", "book": True, "pages": ["guides/how-we-work"]}
    ]
    document["guides"] = {
        "pages": [
            "guides/asking-for-access",
            {"page": "guides/our-goals", "replaces": "goals", "reviewed": old["goals"]},
        ]
    }
    shell.write_text(yaml.safe_dump(document))
    commit(root)
    recorded = bytes_of(root)

    def problems() -> list[Problem]:
        return check_pages(root / "semantic", read_repo(root / "semantic"))

    assert [p for p in problems() if p.code.startswith("shell.guide")] == []

    # The new core: one guide's text changed, so its digest did too.
    newer = tmp_path / "core_guides"
    shutil.copytree(guide_tree.FOLDER, newer)
    page = yaml.safe_load((newer / "goals.yml").read_text())
    page["sections"][0]["blocks"][0]["prose"]["text"] += "A new sentence.\n"
    (newer / "goals.yml").write_text(yaml.safe_dump(page))
    # A core guide the project does not replace changes too: its new text ships.
    budgets = yaml.safe_load((newer / "budgets.yml").read_text())
    budgets["sections"][0]["blocks"][0]["prose"]["text"] += "A budgets sentence.\n"
    (newer / "budgets.yml").write_text(yaml.safe_dump(budgets))
    index = json.loads((newer / "index.json").read_text())
    for entry in index:
        if entry["slug"] == "goals":
            entry["digest"] = "f" * 16
    (newer / "index.json").write_text(json.dumps(index))
    monkeypatch.setattr(guide_tree, "FOLDER", newer)
    guide_tree.core_guides.cache_clear()
    monkeypatch.setattr(upgrade, "real_check", lambda path: (0, "{}"))
    monkeypatch.chdir(root)
    try:
        result = CliRunner().invoke(app, ["upgrade", CORE, "--json"])
        assert result.exit_code == 0, result.output
        catalog = json.loads(page_catalog_json(root))
        found = problems()
    finally:
        guide_tree.core_guides.cache_clear()

    assert bytes_of(root) == recorded
    pages = {p["path"]: p for p in catalog["pages"]}
    assert "help/goals" not in pages
    assert pages["guides/our-goals"]["screens"] == ["/goals", "/goals/*"]
    assert "guides/asking-for-access" in pages and "guides/how-we-work" in pages
    assert "A budgets sentence." in json.dumps(pages["help/budgets"])
    assert "A new sentence." not in json.dumps(pages["guides/our-goals"])
    [note] = [p for p in found if p.code == "shell.guide_replaced_changed"]
    assert note.severity == "warning" and note.value == "f" * 16
    assert [p for p in found if p.severity == "error"] == []
