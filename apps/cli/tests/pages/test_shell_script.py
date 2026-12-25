"""A project's own navigation, shell/<name>.js: what mb check refuses and notes,
what the built catalog carries, and what mb shell writes and lists
(docs/specs/2026-12-23-parts-and-templates.md, D4, D6 and D9)."""

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.checks.semantic import is_semantic_input
from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.parts import nav_definition
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.shell_scripts import COPY_HEAD, shipped_side_sha256

DRAWING = "mb.onNav((nav) => document.body.replaceChildren(nav.no_team));\n"


def write(root: Path, text: str, name: str = "tabs") -> Path:
    path = root / "shell" / f"{name}.js"
    path.parent.mkdir(exist_ok=True)
    path.write_text(text)
    return path


def choose(root: Path, nav: dict[str, Any]) -> None:
    path = root / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["parts"] = {"nav": nav}
    path.write_text(yaml.safe_dump(shell, sort_keys=False))


def problems(root: Path) -> list[Problem]:
    found = check_pages(root / "semantic", read_repo(root / "semantic"))
    return [p for p in found if p.code.startswith(("shell.", "codeowners."))]


def refused(root: Path) -> list[tuple[str, Any]]:
    return [(p.code, p.value) for p in problems(root) if p.severity == "error"]


def run(*arguments: str) -> tuple[int, str]:
    result = CliRunner().invoke(app, [*arguments])
    return result.exit_code, result.stdout


@pytest.mark.parametrize(
    ("line", "code", "value", "suggestion"),
    [
        ('el.style.color = "red";', "shell.template_literal", "red", None),
        (
            'el.style.cssText = "color: #ff0000";',
            "shell.template_literal",
            "#ff0000",
            None,
        ),
        (
            'el.style.padding = "12px";',
            "shell.template_literal",
            "12px",
            "var(--mb-space-3)",
        ),
        ('el.className = "mb-crad";', "shell.template_class", "mb-crad", "mb-card"),
        (
            'el.innerHTML = `\n<b class="mb-crad">`;',
            "shell.template_class",
            "mb-crad",
            "mb-card",
        ),
    ],
)
def test_a_typed_colour_size_or_unknown_class_is_refused_with_the_fix(
    page_project: Path, line: str, code: str, value: str, suggestion: str | None
) -> None:
    write(page_project, DRAWING + line + "\n")

    found = [p for p in problems(page_project) if p.code == code]

    assert [(p.value, p.severity, p.field) for p in found] == [
        (value, "error", "shell/tabs.js")
    ]
    assert found[0].suggestion
    if suggestion is not None:
        assert found[0].suggestion == suggestion
    with pytest.raises(RefusalError):
        page_catalog_json(page_project)


def test_the_help_s_example_and_the_kit_s_own_names_pass(page_project: Path) -> None:
    write(page_project, nav_definition()["example"])
    write(page_project, nav_definition()["top_example"], "bar")
    write(
        page_project,
        DRAWING + 'el.className = "mb-button";\nel.dataset.id = "data-mb-entry";\n'
        'el.style.gap = "var(--mb-space-2)";\n',
        "other",
    )

    assert refused(page_project) == []


def test_a_script_over_the_limit_or_not_utf8_is_refused(page_project: Path) -> None:
    write(page_project, " " * (256 * 1024 + 1), "large")
    (page_project / "shell/latin.js").write_bytes(b"// \xff\n")

    assert sorted(refused(page_project), key=str) == [
        ("shell.template_missing", "invalid UTF-8"),
        ("shell.template_missing", 256 * 1024 + 1),
    ]


def test_blocks_are_not_held_to_the_navigation_s_checks(page_project: Path) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/chart.js").write_text(
        'fetch("x");\nel.className = "mb-crad";\n'
    )

    assert refused(page_project) == []


def test_editing_a_script_runs_the_check(page_project: Path) -> None:
    assert is_semantic_input(write(page_project, DRAWING))
    assert not is_semantic_input(page_project / "shell/notes.md")


def test_an_owner_is_asked_for_and_not_required(page_project: Path) -> None:
    write(page_project, DRAWING)
    # mb init names an owner for shell/.
    assert problems(page_project) == []

    owners = page_project / ".github/CODEOWNERS"
    kept = owners.read_text().splitlines(keepends=True)
    owners.write_text("".join(line for line in kept if "/shell/" not in line))

    (warning,) = problems(page_project)
    assert (warning.code, warning.severity) == ("codeowners.coverage", "warning")
    page_catalog_json(page_project)


def test_the_catalog_carries_the_script_its_place_and_size(page_project: Path) -> None:
    write(page_project, DRAWING)
    digest = hashlib.sha256(DRAWING.encode()).hexdigest()
    code = {"text": DRAWING, "sha256": digest}

    for settings, place, size in (
        ({}, "side", 256),
        ({"place": "top"}, "top", 56),
        ({"place": "top", "size": 64}, "top", 64),
    ):
        choose(page_project, {"template": "shell/tabs.js", "settings": settings})
        assert json.loads(page_catalog_json(page_project))["shell"]["parts"] == {
            "nav": {
                "template": "shell/tabs.js",
                "hide": [],
                "order": [],
                "place": place,
                "size": size,
                "code": code,
            }
        }


@pytest.mark.parametrize(
    ("settings", "suggestion"),
    [
        ({"place": "left"}, None),
        ({"size": 40}, "56"),
        ({"size": 481}, "480"),
        ({"place": "top", "size": 121}, "120"),
    ],
)
def test_a_place_or_size_the_core_lacks_is_refused(
    page_project: Path, settings: dict[str, Any], suggestion: str | None
) -> None:
    write(page_project, DRAWING)
    choose(page_project, {"template": "shell/tabs.js", "settings": settings})

    found = [p for p in problems(page_project) if p.field.startswith("parts")]

    assert [p.code for p in found] == ["shell.part_choice"]
    if suggestion is not None:
        assert found[0].suggestion == suggestion


def test_new_writes_a_script_that_passes_and_prints_the_line_to_add(
    page_project: Path,
) -> None:
    before = (page_project / "shell.yml").read_bytes()

    code, out = run("shell", "template", "new", "tabs", "--dry-run", "--json")
    assert code == 0
    assert json.loads(out)["changed"] == []
    assert not (page_project / "shell").exists()

    code, out = run("shell", "template", "new", "tabs", "--json")
    answer = json.loads(out)
    assert code == 0
    assert answer["changed"] == ["shell/tabs.js"]
    assert answer["add"] == "parts:\n  nav:\n    template: shell/tabs.js\n"
    written = (page_project / "shell/tabs.js").read_bytes()
    assert written == (ASSETS / "shell/new.js").read_bytes()
    assert (page_project / "shell.yml").read_bytes() == before
    assert refused(page_project) == []


def test_copy_records_its_source_and_check_notes_when_ours_changed(
    page_project: Path,
) -> None:
    code, _ = run("shell", "template", "copy", "side", "--json")
    path = page_project / "shell/side.js"
    head, _, body = path.read_text().partition("\n")

    assert code == 0
    assert head == f"{COPY_HEAD}{shipped_side_sha256()}"
    assert body == (ASSETS / "shell/side.js").read_text()
    assert refused(page_project) == []
    assert "shell.template_behind" not in [p.code for p in problems(page_project)]

    path.write_text(f"{COPY_HEAD}{'0' * 64}\n{body}")

    behind = [p for p in problems(page_project) if p.code == "shell.template_behind"]
    assert [p.severity for p in behind] == ["warning"]
    # What the note says to run shows ours against theirs, and writes nothing.
    theirs = path.read_bytes()
    code, out = run("shell", "template", "copy", "side", "--dry-run", "--json")
    assert code == 0
    assert json.loads(out)["changed"] == []
    assert f"-{COPY_HEAD}{'0' * 64}" in json.loads(out)["diff"]
    assert path.read_bytes() == theirs
    # A note never stops a build.
    page_catalog_json(page_project)


@pytest.mark.parametrize("linked", ["shell/side.js", "shell"])
def test_a_dry_run_never_reads_through_a_link(
    page_project: Path, tmp_path: Path, linked: str
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "side.js").write_text("kept out of the diff\n")
    if linked == "shell":
        (page_project / "shell").symlink_to(outside, target_is_directory=True)
    else:
        (page_project / "shell").mkdir()
        (page_project / linked).symlink_to(outside / "side.js")

    code, out = run("shell", "template", "copy", "side", "--dry-run", "--json")

    assert "kept out of the diff" not in out
    if linked == "shell/side.js":
        assert code != 0


@pytest.mark.parametrize(
    ("arguments", "code", "suggestion", "status"),
    [
        (("new", "My-Tabs"), "shell.template_name", "my_tabs", 2),
        (("new", "../tabs"), "shell.template_name", "tabs", 2),
        (("copy", "top"), "shell.template_name", "side", 2),
    ],
)
def test_a_name_mb_cannot_write_is_refused(
    page_project: Path,
    arguments: tuple[str, str],
    code: str,
    suggestion: str,
    status: int,
) -> None:
    exit_code, out = run("shell", "template", *arguments, "--json")
    refusal = json.loads(out)["refusals"][0]

    assert (exit_code, refusal["code"]) == (status, code)
    assert refusal["suggestion"] == suggestion
    assert not (page_project / "shell").exists()


def test_shell_parts_shows_the_own_script_its_place_and_size(
    page_project: Path,
) -> None:
    write(page_project, DRAWING)
    choose(page_project, {"template": "shell/tabs.js", "settings": {"place": "top"}})

    code, out = run("shell", "parts", "--json")
    answer = json.loads(out)
    nav = answer["parts"][0]

    assert code == 0
    assert (nav["script"], nav["place"], nav["size"]) == ("shell/tabs.js", "top", 56)
    assert answer["scripts"] == ["shell/tabs.js"]
    assert "your own shell/tabs.js, place top, size 56 px" in run("shell", "parts")[1]
