"""shell.yml `parts`: what mb check refuses and warns, what the built catalog
carries, and what mb shell parts and mb help parts nav say
(docs/specs/2026-12-23-parts-and-templates.md, D1, D5 and D7)."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.app_files import app_file_problems, load_app_files
from metrics_book.project.parts import nav_definition
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

PLANNING = """label: Planning
description: Plan the targets.
owner: owner@example.com
contract: trial-1
origin: https://planning.example.com
permissions:
  see:
    label: See targets
    roles: [viewer]
  edit:
    label: Change targets
    roles: [planner]
screens:
  targets: { label: Targets, path: /targets, permission: see }
  drafts: { label: Drafts, path: /drafts, permission: edit }
"""


def choose(root: Path, parts: dict[str, Any]) -> None:
    path = root / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["parts"] = parts
    path.write_text(yaml.safe_dump(shell, sort_keys=False))


def found(root: Path) -> dict[str, Problem]:
    problems = check_pages(root / "semantic", read_repo(root / "semantic"))
    return {p.field: p for p in problems if p.field.startswith("parts")}


@pytest.mark.parametrize(
    ("parts", "field", "code", "suggestion"),
    [
        ({"navv": {}}, "parts.navv", "shell.part_unknown", "nav"),
        (
            {"nav": {"settings": {"hid": []}}},
            "parts.nav.settings.hid",
            "shell.setting_unknown",
            "hide",
        ),
        (
            {"nav": {"settings": {"hide": ["resource"]}}},
            "parts.nav.settings.hide.0",
            "shell.setting_unknown",
            "resources",
        ),
        (
            {"nav": {"settings": {"order": ["alerts"]}}},
            "parts.nav.settings.order.0",
            "shell.setting_unknown",
            None,
        ),
        (
            {"nav": {"off": True}},
            "parts.nav.off",
            "shell.part_choice",
            "Use template: none for the logo and the account button with no list",
        ),
        (
            {"nav": {"screen": {"page": "partners/overview"}}},
            "parts.nav.screen",
            "shell.part_choice",
            "Remove screen",
        ),
        (
            {"home": {"settings": {}}},
            "parts.home.settings",
            "shell.part_choice",
            "Remove settings",
        ),
        (
            {"nav": {"template": "sdie"}},
            "parts.nav.template",
            "shell.part_choice",
            "side",
        ),
        (
            {"nav": {"template": "top"}},
            "parts.nav.template",
            "shell.part_choice",
            "A bar over the screen is a drawing of your own: template: "
            "shell/<name>.js with settings: {place: top}, started with mb shell "
            "template new <name>",
        ),
        (
            {"nav": {"template": "shell/tabs.js"}},
            "parts.nav.template",
            "shell.template_missing",
            "Run mb shell template new tabs",
        ),
        (
            {"nav": {"template": "shell/Tabs.js"}},
            "parts.nav.template",
            "shell.part_choice",
            "Name the file shell/<name>.js: lower case letters, digits and "
            "underscores, a letter first",
        ),
        (
            {"nav": {"settings": {"place": "top"}}},
            "parts.nav.settings.place",
            "shell.part_choice",
            "Remove place",
        ),
        (
            {"nav": {"template": "none", "settings": {"size": 64}}},
            "parts.nav.settings.size",
            "shell.part_choice",
            "Remove size",
        ),
        (
            {"home": {"screen": {"url": "https://example.com"}}},
            "parts.home.screen",
            "shell.part_choice",
            "Name either a page, or an app and one of its screens",
        ),
        (
            {"goals": {"screen": {"page": "partners/[partner]"}}},
            "parts.goals.screen.page",
            "shell.part_choice",
            "Name a page with no [..] in its path",
        ),
        (
            {"goals": {"screen": {"page": "partners/overvew"}}},
            "parts.goals.screen.page",
            "pages.unknown_page",
            "partners/overview",
        ),
    ],
)
def test_what_a_part_does_not_have_is_refused_with_what_would_pass(
    page_project: Path,
    parts: dict[str, Any],
    field: str,
    code: str,
    suggestion: str | None,
) -> None:
    choose(page_project, parts)

    problem = found(page_project)[field]

    assert (problem.code, problem.severity) == (code, "error")
    if suggestion is not None:
        assert problem.suggestion == suggestion
    # mb build refuses each of them too: a part nobody can open is no build.
    with pytest.raises(RefusalError):
        page_catalog_json(page_project)


@pytest.mark.parametrize(
    ("path", "audience", "warned"),
    [
        ("partners/overview", "everyone", False),
        ("partners/overview", ["viewer"], False),
        ("partners/overview", ["finance"], True),
        # A sub page needs its parent's audience too.
        ("partners/overview/late", ["finance"], True),
    ],
)
def test_a_replacement_fewer_people_may_open_is_warned_not_refused(
    page_project: Path, path: str, audience: str | list[str], warned: bool
) -> None:
    head = page_project / "pages/partners/overview.yml"
    document: dict[str, Any] = {"page": "Partners overview", "sections": []}
    document["audience"] = audience
    if path.endswith("/late"):
        document["subpages"] = ["late"]
        sub = page_project / "pages/partners/overview/late.yml"
        sub.parent.mkdir()
        sub.write_text("page: Late\nsections: []\n")
    head.write_text(yaml.safe_dump(document, sort_keys=False))
    choose(page_project, {"home": {"screen": {"page": path}}})

    problems = found(page_project)

    if warned:
        problem = problems["parts.home.screen.page"]
        assert problem.code == "shell.screen_audience"
        assert problem.severity == "warning"
    else:
        assert problems == {}
    assert json.loads(page_catalog_json(page_project))["shell"]["parts"] == {
        "screens": {"home": {"page": path}}
    }


def test_a_front_page_that_is_not_there_stops_the_build(page_project: Path) -> None:
    choose(page_project, {"goals": {"screen": {"page": "partners/overvew"}}})

    with pytest.raises(RefusalError) as refused:
        page_catalog_json(page_project)

    assert [(r.code, r.field) for r in refused.value.refusals] == [
        ("pages.unknown_page", "parts.goals.screen.page")
    ]


@pytest.mark.parametrize("off", ["goals", "pages"])
def test_a_front_screen_that_nobody_gets_is_said(page_project: Path, off: str) -> None:
    shell = page_project / "shell.yml"
    choose(page_project, {"goals": {"screen": {"page": "partners/overview"}}})
    document = yaml.safe_load(shell.read_text())
    document["ui"] = {"sections": {"off": [off]}}
    shell.write_text(yaml.safe_dump(document, sort_keys=False))

    problem = found(page_project)["parts.goals.screen"]

    assert (problem.code, problem.severity, problem.value) == (
        "shell.screen_off",
        "warning",
        off,
    )
    page_catalog_json(page_project)


def test_the_catalog_carries_the_parts_as_chosen(page_project: Path) -> None:
    assert "parts" not in json.loads(page_catalog_json(page_project))["shell"]

    # A key named `page` or `app` is kept as written, never read as a metric.
    choose(
        page_project,
        {
            "nav": {"settings": {"hide": ["resources", "help"]}},
            "catalog": {"screen": {"page": "partners/overview"}},
            "reports": {},
        },
    )

    assert json.loads(page_catalog_json(page_project))["shell"]["parts"] == {
        "nav": {"template": "side", "hide": ["resources", "help"], "order": []},
        "screens": {"catalog": {"page": "partners/overview"}},
    }


def test_a_front_screen_of_an_app_names_one_it_has(page_project: Path) -> None:
    (page_project / "apps").mkdir()
    (page_project / "apps/planning.yml").write_text(PLANNING)
    choose(
        page_project,
        {
            "home": {"screen": {"app": "planing", "screen": "targets"}},
            "goals": {"screen": {"app": "planning", "screen": "target"}},
            "catalog": {"screen": {"app": "planning", "screen": "drafts"}},
            "reports": {"screen": {"app": "planning", "screen": "targets"}},
        },
    )

    problems = {
        p.field: (p.code, p.severity, p.value)
        for p in app_file_problems(
            page_project,
            load_app_files(page_project),
            read_repo(page_project / "semantic"),
        )
        if p.field.startswith("parts")
    }

    assert problems == {
        "parts.home.screen.app": ("apps.unknown_app", "error", "planing"),
        "parts.goals.screen.screen": ("apps.unknown_screen", "error", "target"),
        "parts.catalog.screen": (
            "shell.screen_audience",
            "warning",
            "planning/drafts",
        ),
    }


def run(*arguments: str) -> tuple[int, str]:
    result = CliRunner().invoke(app, [*arguments])
    return result.exit_code, result.stdout


def test_shell_parts_lists_each_part_its_choice_and_the_others(
    page_project: Path,
) -> None:
    (page_project / "apps").mkdir()
    (page_project / "apps/planning.yml").write_text(PLANNING)
    choose(page_project, {"nav": {"template": "none"}})

    code, out = run("shell", "parts", "--json")
    answer = json.loads(out)
    parts = {each["part"]: each for each in answer["parts"]}

    assert code == 0
    assert list(parts) == [
        "nav",
        "home",
        "catalog",
        "goals",
        "questions",
        "reports",
    ]
    assert parts["nav"]["chosen"] == {"template": "none"}
    assert parts["nav"]["choices"]["template"] == ["side", "none"]
    assert parts["home"]["chosen"] is None
    assert "partners/overview" in answer["pages"]
    assert {"app": "planning", "screen": "targets"} in answer["app_screens"]
    assert "nav: " in run("shell", "parts")[1]


def test_shell_parts_lists_the_pages_layouts_and_what_else_could_be_chosen(
    page_project: Path,
) -> None:
    (page_project / "layouts").mkdir()
    (page_project / "layouts/compact.yml").write_text("extends: standard\n")

    layouts = json.loads(run("shell", "parts", "--json")[1])["layouts"]
    assert (layouts["default"], layouts["default_from"]) == ("standard", "core")
    assert layouts["choices"] == ["standard", "fill", "compact"]
    assert {
        "path": "partners/overview",
        "layout": "standard",
        "layout_from": "core",
    } in layouts["pages"]

    shell = yaml.safe_load((page_project / "shell.yml").read_text())
    shell["layout"] = "compact"
    (page_project / "shell.yml").write_text(yaml.safe_dump(shell, sort_keys=False))

    layouts = json.loads(run("shell", "parts", "--json")[1])["layouts"]
    assert (layouts["default"], layouts["default_from"]) == ("compact", "shell")
    assert "layout: compact (shell); also standard, fill" in run("shell", "parts")[1]


def test_help_parts_nav_says_every_setting_and_rule_with_its_check() -> None:
    code, out = run("help", "parts", "nav", "--json")
    body = json.loads(out)["body"]
    definition = nav_definition()

    assert code == 0
    for name, setting in definition["settings"].items():
        assert f"- {name} " in body
        if "of" in setting:
            assert ", ".join(setting["of"]) in body
    assert "with place side 56 to 480, default 256" in body
    for each in definition["runtime"]:
        assert f"- {each['call']}: " in body
    for each in definition["checks"]:
        assert f"- {each['code']}: " in body
    for rule in definition["rules"]:
        line = next(
            each for each in body.splitlines() if each.startswith(f"- {rule['id']}:")
        )
        assert f"checked_by: {rule['checked_by']}" in line
    assert "- entry: id, kind, label" in body


def test_help_refuses_a_second_word_it_does_not_have() -> None:
    code, out = run("help", "parts", "home", "--json")

    assert code == 2
    assert json.loads(out)["refusals"][0]["suggestion"] == (
        "use one of: mb help parts nav"
    )


def test_mb_reads_the_core_s_own_nav_files(repo_root: Path) -> None:
    for name in ("nav.yml", "nav.schema.json"):
        assert (ASSETS / "parts" / name).read_bytes() == (
            repo_root / "packages/parts" / name
        ).read_bytes()
