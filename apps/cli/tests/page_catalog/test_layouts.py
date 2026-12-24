"""Layouts resolve to the shapes packages/layouts/README.md describes, and what a
project's layout may not say is refused."""

import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.conventions.model import DEFAULTS
from metrics_book.layouts import (
    NAMES,
    PART_DEFAULTS,
    core_layout,
    extended,
    fills,
    resolve_document,
    resolve_layout,
)
from metrics_book.project import ProjectError, validate
from metrics_book.project.layouts import (
    Finding,
    layout_problems,
    page_layout,
    page_problems,
)

ROOT = Path(__file__).resolve().parents[4]

# A made-up layout that leaves out all it can.
WRITTEN = {
    "label": "Made up",
    "top": [{"row": "bar", "class": "mb-bar  quiet", "start": ["title"]}],
    "body": {"scroll": "block"},
    "below": ["questions"],
    "settings": {"title": {"size": "heading"}},
    "tablet": {
        "top": [{"row": "wide", "start": ["title", "tabs"]}],
        "body": {"scroll": "page"},
        "top_bar": ["actions.save"],
        "settings": {"title": {"crumb": "inline", "class": "quiet"}},
    },
    "phone": {
        "top": [{"row": "tabs", "sticky": True, "end": ["tabs"]}],
        "below": [],
        "settings": {"title": {"size": "title"}},
    },
}


@pytest.fixture
def widths() -> dict[str, Any]:
    return resolve_document("made-up", WRITTEN)["widths"]


def test_desktop_is_the_file_with_every_gap_filled(widths: dict[str, Any]) -> None:
    desktop = widths["desktop"]
    assert desktop["top"] == [
        {
            "row": "bar",
            "sticky": False,
            "scroll": "wrap",
            "class": ["mb-bar", "quiet"],
            "start": ["title"],
            "middle": [],
            "end": [],
        }
    ]
    assert desktop["body"] == {
        "scroll": "block",
        "top_band": None,
        "columns": [],
        "stack": [],
        "tiles": {"per_row": 4},
    }
    assert desktop["below"] == ["questions"]
    assert desktop["top_bar"] == []
    assert desktop["settings"] == {
        **PART_DEFAULTS,
        "title": {**PART_DEFAULTS["title"], "size": "heading"},
    }


def test_tablet_is_desktop_with_its_changes(widths: dict[str, Any]) -> None:
    desktop, tablet = widths["desktop"], widths["tablet"]
    assert tablet["top_bar"] == ["actions.save"]
    assert tablet["settings"]["title"] == {
        **desktop["settings"]["title"],
        "crumb": "inline",
        "class": ["quiet"],
    }
    assert [row["row"] for row in tablet["top"]] == ["wide"]
    assert tablet["body"]["scroll"] == "page"
    assert tablet["below"] == desktop["below"]


def test_phone_is_tablet_with_its_changes(widths: dict[str, Any]) -> None:
    tablet, phone = widths["tablet"], widths["phone"]
    assert [row["row"] for row in phone["top"]] == ["tabs"]
    assert phone["below"] == []
    assert phone["settings"]["title"] == {
        **tablet["settings"]["title"],
        "size": "title",
    }
    for key in ("body", "top_bar"):
        assert phone[key] == tablet[key]


def test_a_resolved_layout_is_a_copy() -> None:
    resolve_layout("standard")["widths"]["desktop"]["body"]["scroll"] = "block"
    assert resolve_layout("standard")["widths"]["desktop"]["body"]["scroll"] == "page"


def test_an_unknown_layout_names_the_known_ones() -> None:
    with pytest.raises(ValueError, match="standard, fill"):
        core_layout("wide")
    with pytest.raises(ValueError, match="standard, fill"):
        resolve_layout("wide")


def test_the_resolved_file_the_typescript_tests_read_is_what_build_resolves() -> None:
    resolved = json.loads((ROOT / "packages/layouts/resolved.json").read_bytes())
    assert resolved == {name: resolve_layout(name) for name in NAMES}


@pytest.mark.parametrize("name", ["standard", "fill"])
def test_the_shipped_copy_equals_the_package_file(name: str) -> None:
    source = ROOT / "packages/layouts" / f"{name}.yml"
    shipped = ROOT / "apps/cli/src/metrics_book/assets/layouts" / f"{name}.yml"
    assert shipped.read_bytes() == source.read_bytes()


SIDE = {
    "extends": "standard",
    "body": {
        "columns": [
            {"name": "main", "span": 4},
            {
                "name": "summary",
                "span": 2,
                "sticky": True,
                "class": "summary-panel",
            },
        ],
        "tiles": {"per_row": 3},
    },
    "tablet": {"body": {"stack": ["summary", "main"]}},
}


def test_columns_stack_and_tiles_are_resolved_at_every_width() -> None:
    widths = resolve_layout("side", {"side": SIDE})["widths"]
    assert widths["desktop"]["body"] == {
        "scroll": "page",
        "top_band": None,
        "columns": [
            {"name": "main", "span": 4, "sticky": False, "class": []},
            {"name": "summary", "span": 2, "sticky": True, "class": ["summary-panel"]},
        ],
        "stack": [],
        "tiles": {"per_row": 3},
    }
    for width in ("tablet", "phone"):
        assert widths[width]["body"]["stack"] == ["summary", "main"]


def test_a_child_that_writes_the_desktop_keeps_its_parents_narrow_widths() -> None:
    parent = core_layout("standard")
    child = {
        "extends": "standard",
        "top": [{"row": "one", "start": ["title"]}],
        "settings": {"actions": {"counts": "hidden"}},
    }
    merged = extended(parent, child)
    assert merged["top"] == child["top"]
    assert merged["tablet"] == parent["tablet"]
    assert merged["phone"] == parent["phone"]
    # Settings merge one option at a time.
    assert merged["settings"]["actions"] == {"labels": "auto", "counts": "hidden"}
    assert "extends" not in merged
    # body comes whole from the child that writes it.
    assert extended(core_layout("fill"), {"body": {"columns": []}})["body"] == {
        "columns": []
    }


@pytest.mark.parametrize("name", NAMES)
def test_the_cores_layouts_pass_what_a_projects_must(name: str) -> None:
    validate(f"layouts/{name}.yml", core_layout(name), "layout")
    own = f"layouts/own_{name}.yml"
    found, definitions = layout_problems({own: {"extends": name}}, DEFAULTS)
    assert found == []
    assert definitions[f"own_{name}"]["widths"] == resolve_layout(name)["widths"]
    assert fills(definitions[f"own_{name}"]) == (name == "fill")


def refused(document: dict[str, Any], **limits: int) -> list[Finding]:
    validate("layouts/own.yml", document, "layout")
    return layout_problems({"layouts/own.yml": document}, replace(DEFAULTS, **limits))[
        0
    ]


def row(name: str, *parts: str, **more: Any) -> dict[str, Any]:
    return {"row": name, "start": list(parts), **more}


EVERY = ("title", "tabs", "filters", "views", "freshness", "actions")


def on_standard(**changes: Any) -> dict[str, Any]:
    return {"extends": "standard", **changes}


def two_columns(*spans: int) -> dict[str, Any]:
    return on_standard(
        body={"columns": [{"name": f"c{i}", "span": s} for i, s in enumerate(spans)]}
    )


@pytest.mark.parametrize(
    ("document", "code", "value", "suggestion"),
    [
        (
            on_standard(top=[row("a", *EVERY, "titel")]),
            "layouts.part_unknown",
            "titel",
            "title",
        ),
        (
            on_standard(top=[row("a", *EVERY, "sections")]),
            "layouts.part_unknown",
            "sections",
            "Remove sections",
        ),
        (
            on_standard(top=[row("a", *EVERY, "questions")]),
            "layouts.part_unknown",
            "questions",
            "below: [questions]",
        ),
        (
            on_standard(below=["title"]),
            "layouts.part_unknown",
            "title",
            "below: [questions]",
        ),
        (
            on_standard(top=[row("a", *(p for p in EVERY if p != "tabs"))]),
            "layouts.part_missing",
            "tabs",
            "start: [tabs] in the row a",
        ),
        (
            on_standard(top=[row("a", *EVERY[:-1])]),
            "layouts.part_missing",
            "actions",
            "end: [actions]",
        ),
        (
            on_standard(top=[row("a", *EVERY[:-1], "actions.save")]),
            "layouts.part_missing",
            "actions.usage",
            "end: [actions]",
        ),
        (
            on_standard(top=[row("a", *EVERY), row("b", "title")]),
            "layouts.part_twice",
            "title",
            "remove the other from the row b",
        ),
        (
            on_standard(
                top=[
                    row(
                        "a",
                        *EVERY,
                        "actions.save",
                        "actions.usage",
                        "actions.alert",
                        "actions.export",
                        "actions.space",
                    )
                ]
            ),
            "layouts.part_twice",
            "actions",
            "Remove actions from the row a",
        ),
        (
            on_standard(settings={"title": {"size": "huge"}}),
            "layouts.option",
            "huge",
            "heading",
        ),
        (
            on_standard(settings={"filters": {"order": "as_listed"}}),
            "layouts.option",
            "order",
            "period_first: false",
        ),
        (
            on_standard(phone={"settings": {"actions": {"counts": False}}}),
            "layouts.option",
            "false",
            "shown",
        ),
        (
            on_standard(settings={"tabs": {"off": True}}),
            "shell.part_choice",
            "off",
            "Remove off",
        ),
        (
            on_standard(settings={"filters": "off"}),
            "shell.part_choice",
            "off",
            "Remove filters from settings",
        ),
        (
            on_standard(
                top=[
                    row("a", *EVERY, sticky=True),
                    row("b", sticky=True),
                ]
            ),
            "layouts.sticky_twice",
            "a, b",
            "remove it from b",
        ),
        ({"extends": "nope"}, "layouts.extends", "nope", "extends: standard"),
        (two_columns(4, 4), "layouts.span", "4 + 4", "4 and 2"),
        (
            on_standard(tablet={"body": {"stack": ["side"]}}),
            "layouts.column_unknown",
            "side",
            "Remove stack",
        ),
        (
            on_standard(top_bar=["actions.save"]),
            "layouts.top_bar",
            "actions.save",
            "under tablet",
        ),
        (
            on_standard(tablet={"top_bar": ["actions.export"]}),
            "layouts.top_bar",
            "actions.export",
            "keep top_bar: [actions.save]",
        ),
        (
            {
                "extends": "fill",
                "body": {"scroll": "block", **two_columns(4, 2)["body"]},
            },
            "pages.fill_layout",
            2,
            "one column",
        ),
    ],
)
def test_a_layout_that_cannot_be_drawn_is_refused(
    document: dict[str, Any], code: str, value: object, suggestion: str
) -> None:
    found = [each for each in refused(document) if each.code == code]
    assert [each.value for each in found][:1] == [value], refused(document)
    assert suggestion in found[0].suggestion
    assert found[0].file == "layouts/own.yml"
    assert found[0].severity == "error"


@pytest.mark.parametrize(
    ("document", "limits", "setting"),
    [
        (
            on_standard(top=[row("a", *EVERY), row("b"), row("c")]),
            {"max_rows": 2},
            "layouts.max_rows",
        ),
        (two_columns(2, 2, 2), {"max_columns": 2}, "layouts.max_columns"),
        (
            on_standard(top=[row("a", *EVERY, **{"class": ["x", "y"]})]),
            {"max_classes": 1},
            "layouts.max_classes",
        ),
        (
            on_standard(settings={"title": {"class": ["x", "y", "z", "w"]}}),
            {},
            "layouts.max_classes",
        ),
    ],
)
def test_more_than_a_limit_allows_is_refused(
    document: dict[str, Any], limits: dict[str, int], setting: str
) -> None:
    found = [e for e in refused(document, **limits) if e.code == "layouts.limit"]
    assert found and setting in found[0].rule


def test_more_layouts_than_the_limit_are_refused() -> None:
    files = {f"layouts/{name}.yml": {"extends": "standard"} for name in "abc"}
    [found] = layout_problems(files, replace(DEFAULTS, max_layouts=2))[0]
    assert (found.code, found.file, found.value) == (
        "layouts.limit",
        "layouts/c.yml",
        3,
    )


def test_a_layout_extends_only_one_that_extends_nothing() -> None:
    files = {
        "layouts/a.yml": {"extends": "b"},
        "layouts/b.yml": {"extends": "fill"},
    }
    [found] = layout_problems(files, DEFAULTS)[0]
    assert (found.code, found.file, found.suggestion) == (
        "layouts.extends",
        "layouts/a.yml",
        "extends: fill",
    )


@pytest.mark.parametrize(
    ("file", "suggestion"),
    [
        ("layouts/standard.yml", "layouts/my_standard.yml"),
        ("layouts/A b.yml", "layouts/a_b.yml"),
        ("layouts/sub/own.yml", "layouts/own.yml"),
        ("layouts/own.yaml", "layouts/own.yml"),
    ],
)
def test_a_layout_file_has_a_name_of_its_own(file: str, suggestion: str) -> None:
    [found] = layout_problems({file: {}}, DEFAULTS)[0]
    assert found.code == "layouts.name"
    assert suggestion in found.suggestion


def test_a_layouts_key_is_settings_not_parts() -> None:
    with pytest.raises(ProjectError, match="Rename parts to settings"):
        validate("layouts/own.yml", {"parts": {}}, "layout")


SHELL = {
    "layout": "compact",
    "groups": [
        {"name": "Maps", "layout": "fill", "pages": ["maps", {"page": "stores"}]},
        {"name": "Plain", "pages": ["sales", "maps"]},
    ],
}


@pytest.mark.parametrize(
    ("path", "document", "parent", "expected"),
    [
        ("maps", {"layout": "side"}, None, ("side", "page")),
        ("maps", {}, None, ("fill", "group:Maps")),
        ("stores", {}, None, ("fill", "group:Maps")),
        ("stores/one", {}, "stores", ("fill", "group:Maps")),
        ("sales", {}, None, ("compact", "shell")),
        ("guide", {"kind": "guide"}, None, ("standard", "core")),
    ],
)
def test_a_page_takes_the_first_layout_that_is_named(
    path: str, document: dict[str, Any], parent: str | None, expected: tuple[str, str]
) -> None:
    assert page_layout(path, document, parent, SHELL) == expected


def test_a_page_nothing_names_a_layout_for_is_standard() -> None:
    assert page_layout("sales", {}, None, {}) == ("standard", "core")


def noted(
    pages: dict[str, dict[str, Any]], shell: dict[str, Any] | None = None
) -> list[Finding]:
    definitions = layout_problems({"layouts/side.yml": SIDE}, DEFAULTS)[1]
    return page_problems(pages, shell or {}, ["side"], definitions, DEFAULTS)


def page(*sections: dict[str, Any], **more: Any) -> dict[str, Any]:
    return {"page": "A page", "sections": list(sections), **more}


@pytest.mark.parametrize(
    ("pages", "shell", "code", "file", "suggestion"),
    [
        (
            {"a": page(layout="sid")},
            {},
            "layouts.unknown",
            "pages/a.yml",
            "side",
        ),
        ({}, {"layout": "fil"}, "layouts.unknown", "shell.yml", "fill"),
        (
            {},
            {"groups": [{"name": "One", "layout": "sid", "pages": []}]},
            "layouts.unknown",
            "shell.yml",
            "side",
        ),
        (
            {"a": page()},
            {
                "groups": [
                    {"name": "One", "layout": "side", "pages": ["a"]},
                    {"name": "Two", "layout": "fill", "pages": ["a"]},
                ]
            },
            "layouts.group_conflict",
            "shell.yml",
            "Set layout: side on pages/a.yml",
        ),
        (
            {"a": page({"in": "sumary", "blocks": []}, layout="side")},
            {},
            "layouts.column_unknown",
            "pages/a.yml",
            "summary",
        ),
        (
            {"a": page({"in": "summary", "blocks": []})},
            {},
            "layouts.column_unknown",
            "pages/a.yml",
            "Remove in",
        ),
        (
            {"a": page({"class": ["a", "b", "c", "d"], "blocks": []})},
            {},
            "layouts.limit",
            "pages/a.yml",
            "Remove 1",
        ),
    ],
)
def test_what_a_page_or_the_menu_names_wrongly_is_refused(
    pages: dict[str, dict[str, Any]],
    shell: dict[str, Any],
    code: str,
    file: str,
    suggestion: str,
) -> None:
    [found] = noted(pages, shell)
    assert (found.code, found.file, found.severity) == (code, file, "error")
    assert suggestion in found.suggestion


def test_two_groups_conflict_once_for_a_page_and_its_sub_pages() -> None:
    shell = {
        "groups": [
            {"name": "One", "layout": "side", "pages": ["a"]},
            {"name": "Two", "layout": "fill", "pages": ["a"]},
        ]
    }
    assert len(noted({"a": page(), "a/b": page()}, shell)) == 1
    assert noted({"a": page(layout="side")}, shell) == []


@pytest.mark.parametrize(
    ("column", "block", "suggestion"),
    [
        ("main", {"waterfall": {"width": "half"}}, "Use width: full"),
        ("summary", {"waterfall": {}}, "wider column"),
        ("main", {"map": {"places": []}}, "wider column"),
        ("main", {"map": {"places": [], "width": "half"}}, "wider column"),
        ("main", {"waterfall": {"width": "full"}}, None),
        ("main", {"waterfall": {"width": "half", "draw": "steps"}}, None),
        ("main", {"map": {"width": "third"}}, None),
    ],
)
def test_a_block_too_narrow_for_all_it_draws_is_noted(
    column: str, block: dict[str, Any], suggestion: str | None
) -> None:
    found = noted({"a": page({"in": column, "blocks": [block]}, layout="side")})
    assert [(f.code, f.severity) for f in found] == (
        [("pages.block_part_dropped", "warning")] if suggestion else []
    )
    if suggestion:
        assert suggestion in found[0].suggestion


def test_the_core_fill_states_its_top_band_at_each_width() -> None:
    widths = resolve_layout("fill")["widths"]
    assert [widths[w]["body"]["top_band"] for w in ("desktop", "tablet", "phone")] == [
        "4rem",
        "4rem",
        "10rem",
    ]
    standard = resolve_layout("standard")["widths"]
    assert {each["body"]["top_band"] for each in standard.values()} == {None}


def test_a_top_band_is_said_only_where_the_body_scrolls_the_block() -> None:
    document = {
        "extends": "fill",
        "body": {"scroll": "block", "top_band": "5rem"},
        "tablet": {"body": {"scroll": "page"}},
        "phone": {"body": {"scroll": "block", "top_band": "7.5rem"}},
    }
    validate("layouts/own.yml", document, "layout")
    widths = resolve_layout("own", {"own": document})["widths"]
    assert widths["desktop"]["body"]["top_band"] == "5rem"
    assert widths["tablet"]["body"]["top_band"] is None
    assert widths["phone"]["body"]["top_band"] == "7.5rem"


@pytest.mark.parametrize("figure", ["64px", "4", 4, "4rem\n"])
def test_a_top_band_that_is_no_height_in_rem_is_refused(figure: object) -> None:
    with pytest.raises(ProjectError, match="top_band"):
        validate("layouts/own.yml", {"body": {"top_band": figure}}, "layout")


@pytest.fixture
def example(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "acme"
    testkit.example(root)
    monkeypatch.chdir(root)
    return root


def answered(*arguments: str, exit_code: int = 0) -> dict[str, Any]:
    result = CliRunner().invoke(app, [*arguments, "--json"])
    assert result.exit_code == exit_code, result.output
    return dict(json.loads(result.stdout))


def test_layouts_lists_the_cores_and_the_projects_with_their_pages(
    example: Path,
) -> None:
    before = {each["name"]: each for each in answered("layouts")["layouts"]}
    assert list(before) == ["standard", "fill"]
    assert before["standard"]["source"] == "core"
    assert before["standard"]["pages"] > 0

    (example / "layouts").mkdir()
    (example / "layouts/compact.yml").write_text("extends: standard\n")
    shell = yaml.safe_load((example / "shell.yml").read_text())
    shell["layout"] = "compact"
    (example / "shell.yml").write_text(yaml.safe_dump(shell, sort_keys=False))

    after = {each["name"]: each for each in answered("layouts")["layouts"]}
    assert after["compact"] == {
        "name": "compact",
        "source": "project",
        "file": "layouts/compact.yml",
        "label": None,
        "extends": "standard",
        # A guide takes no default, so standard keeps the guides.
        "pages": before["standard"]["pages"] - after["standard"]["pages"],
    }
    assert after["compact"]["pages"] > 0
    text = CliRunner().invoke(app, ["layouts"]).stdout
    assert "compact: project, extends standard, " in text


def test_layouts_show_writes_out_the_widths_and_marks_each_default(
    example: Path,
) -> None:
    shown = answered("layouts", "show", "fill")

    assert shown["layout_definition"] == resolve_layout("fill")
    assert shown["options"]["title"]["size"] == {
        "values": ["title", "heading"],
        "default": "title",
    }
    text = CliRunner().invoke(app, ["layouts", "show", "fill"]).stdout
    assert "  title.size: title | heading" in text
    assert "top_band: 10rem" in text


def test_layouts_show_refuses_an_unknown_name_and_a_broken_file(
    example: Path,
) -> None:
    (refusal,) = answered("layouts", "show", "fil", exit_code=1)["refusals"]
    assert (refusal["code"], refusal["suggestion"]) == (
        "layouts.unknown",
        "mb layouts show fill",
    )

    (example / "layouts").mkdir()
    (example / "layouts/broken.yml").write_text(
        "extends: standard\nsettings:\n  title: {size: huge}\n"
    )
    (refusal,) = answered("layouts", "show", "broken", exit_code=1)["refusals"]
    assert (refusal["code"], refusal["field"]) == (
        "layouts.option",
        "layouts/broken.yml:settings.title.size",
    )


def test_layouts_new_writes_extends_alone_and_edits_nothing_else(
    example: Path,
) -> None:
    shell = (example / "shell.yml").read_bytes()
    command = ("layouts", "new", "compact", "--extends", "standard")

    dry = answered(*command, "--dry-run")
    assert dry["changed"] == [] and "+extends: standard" in dry["diff"]
    assert not (example / "layouts/compact.yml").exists()

    written = answered(*command)
    assert written["changed"] == ["layouts/compact.yml"]
    assert written["add"] == "layout: compact\n"
    assert (example / "layouts/compact.yml").read_text() == "extends: standard\n"
    assert (example / "shell.yml").read_bytes() == shell

    (refusal,) = answered(*command, exit_code=1)["refusals"]
    assert refusal["code"] == "layouts.exists"
    assert (example / "layouts/compact.yml").read_text() == "extends: standard\n"


@pytest.mark.parametrize(
    ("name", "extends", "code", "suggestion"),
    [
        ("fill", "standard", "layouts.name", "my_fill"),
        ("Wide Page", "standard", "layouts.name", "wide_page"),
        ("compact", "standrd", "layouts.extends", "standard"),
    ],
)
def test_layouts_new_refuses_a_name_or_a_parent_it_cannot_write(
    example: Path, name: str, extends: str, code: str, suggestion: str
) -> None:
    answer = answered("layouts", "new", name, "--extends", extends, exit_code=2)
    (refusal,) = answer["refusals"]
    assert (refusal["code"], refusal["suggestion"]) == (code, suggestion)
    assert not (example / "layouts").exists()


def test_page_list_says_each_pages_layout_and_what_names_it(example: Path) -> None:
    pages = answered("page", "list")["pages"]
    assert {(p["layout"], p["layout_from"]) for p in pages} == {
        ("standard", "core"),
        ("fill", "page"),
    }

    shell = yaml.safe_load((example / "shell.yml").read_text())
    shell["layout"] = "fill"
    own = {p["path"] for p in pages if "layout" in p["document"]}
    group, listed = next(
        (group, path)
        for group in shell["groups"]
        for entry in group["pages"]
        for path in [entry if isinstance(entry, str) else entry["page"]]
        if path not in own and not path.startswith("guides/")
    )
    group["layout"] = "standard"
    (example / "shell.yml").write_text(yaml.safe_dump(shell, sort_keys=False))

    by_path = {p["path"]: p for p in answered("page", "list")["pages"]}
    assert by_path[listed]["layout_from"] == f"group:{group['name']}"
    assert ("fill", "shell") in {
        (p["layout"], p["layout_from"]) for p in by_path.values()
    }
