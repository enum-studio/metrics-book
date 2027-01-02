"""mb shell preview: the command, and what it finds from a shot's facts.

The browser side has its tests in stack/runner/tests/jobs. Here the dev stack is a
stand-in for run_job, and the facts are written down.
"""

import copy
import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest
import testkit
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.kit import nav_render, render
from metrics_book.kit.nav_render import MANY, NONE, OWN, Shot, nav_findings
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError
from metrics_book.project.pages import load_pages

SCRIPT = "shell/rail.js"
COLOURS = {"page": "#ffffff", "surface": "#ffffff", "ink": "#171b1e"}
SHELL: dict[str, Any] = {
    "ui": {"sections": {"off": ["pages"]}},
    "groups": [
        {
            "name": "Sales",
            "pages": [
                {
                    "path": "sales/orders",
                    "title": "Orders",
                    "subpages": [],
                    "badge": {"dataset": "orders", "metric": "open_orders"},
                }
            ],
        }
    ],
    "guides": [{"name": "start"}],
    "filters": [
        {"name": "period", "kind": "period"},
        {"name": "m", "kind": "dimension"},
    ],
    "parts": {
        "nav": {
            "template": SCRIPT,
            "place": "left",
            "hide": ["groups", "help"],
            "order": [],
            "code": {"js": "x"},
        }
    },
}


def item(name: str, **more: object) -> dict[str, object]:
    return {
        "kind": "entry",
        "id": name,
        "label": name.title(),
        "href": "/" + name,
        "current": None,
        "count": False,
        **more,
    }


def stop(index: int, left: float, top: float) -> dict[str, object]:
    return {
        "at": index,
        "stands": [index],
        "left": left,
        "top": top,
        "right": left + 100,
        "bottom": top + 40,
    }


def good() -> dict[str, Any]:
    """The facts of a drawing with nothing wrong in it."""
    return {
        "drawn": "own",
        "wanted": [item("home", current="page"), item("orders")],
        "standing": [
            {"found": True, "current": "page"},
            {"found": True, "current": None},
        ],
        "stops": [stop(0, 0, 0), stop(1, 0, 50)],
        "opened": [True, True],
        "unfinished": 0,
    }


def frames(**drawing: object) -> list[dict[str, object]]:
    return [
        {"frame": 0, "child": False, "texts": [], "controls": []},
        {"frame": 1, "child": True, "texts": [], "controls": []},
        {"frame": 2, "child": True, "texts": [], "controls": [], **drawing},
    ]


def shot(scene: str = OWN, width: int = 1280, template: str | None = SCRIPT) -> Shot:
    return Shot(scene, width, 800 if width == 1280 else 812, "light", COLOURS, template)


def found(nav: Mapping[str, object], **options: Any) -> list[render.Measurement]:
    return nav_findings(
        options.pop("shot", shot()), nav, options.pop("frames", frames()), **options
    )


def test_a_drawing_with_nothing_wrong_has_no_finding() -> None:
    assert found(good()) == []


def test_a_script_that_did_not_start_is_one_finding_with_its_own_errors() -> None:
    (finding,) = found({"drawn": "ours"}, thrown=["Error: no entries"], errors=["bad"])
    assert finding.code == "nav.falls_back"
    assert finding.owner == render.PROJECT
    assert finding.value == "Error: no entries | bad"
    assert SCRIPT in str(finding.suggestion)

    (silent,) = found({"drawn": "ours"})
    assert silent.value == nav_render.DREW_NOTHING


def test_our_own_navigation_never_falls_back_and_refuses_nothing() -> None:
    nav = {**good(), "drawn": "ours", "stops": [stop(0, 0, 0)]}
    (finding,) = found(nav, shot=shot(template=None))
    assert (finding.code, finding.owner) == ("nav.every_entry_reachable", render.CORE)


def test_an_entry_tab_never_reaches_is_named() -> None:
    (finding,) = found({**good(), "stops": [stop(0, 0, 0)]})
    assert finding.code == "nav.every_entry_reachable"
    assert finding.value == "orders"
    assert finding.owner == render.PROJECT


def test_no_stop_at_all_fails_rather_than_passes() -> None:
    (finding,) = found({**good(), "stops": []})
    assert finding.code == "nav.every_entry_reachable"


@pytest.mark.parametrize(
    ("places", "against"),
    [
        ([(0, 0), (0, 50)], False),
        ([(0, 0), (120, 0)], False),
        # The top of the next column.
        ([(0, 400), (120, 0)], False),
        ([(0, 50), (0, 0)], True),
        ([(120, 0), (0, 0)], True),
    ],
)
def test_tab_going_back_is_against_the_reading_order(
    places: list[tuple[int, int]], against: bool
) -> None:
    stops = [stop(index, *place) for index, place in enumerate(places)]
    codes_found = [each.code for each in found({**good(), "stops": stops})]
    assert codes_found == (["nav.every_entry_reachable"] if against else [])


@pytest.mark.parametrize(
    ("list_top", "foot", "against"),
    [
        # The last entry is far down in a list that ends above the foot.
        (0, 760, False),
        # A bar above the list that Tab comes to after it.
        (60, 0, True),
    ],
)
def test_what_is_beside_a_list_that_scrolls_is_read_against_the_list(
    list_top: float, foot: float, against: bool
) -> None:
    in_list = {"lists": [{**stop(9, 0, list_top), "bottom": 750}]}
    stops = [{**stop(0, 0, 1400), **in_list}, stop(1, 0, foot)]
    codes_found = [each.code for each in found({**good(), "stops": stops})]
    assert codes_found == (["nav.every_entry_reachable"] if against else [])


def test_within_a_list_that_scrolls_the_entries_are_read_against_each_other() -> None:
    in_list = {"lists": [{**stop(9, 0, 0), "bottom": 750}]}
    stops = [{**stop(0, 0, 1400), **in_list}, {**stop(1, 0, 900), **in_list}]
    (finding,) = found({**good(), "stops": stops})
    assert finding.code == "nav.every_entry_reachable"


def test_an_entry_enter_does_not_open_is_named_and_an_untried_one_is_not() -> None:
    (finding,) = found({**good(), "opened": [None, False]})
    assert (finding.code, finding.value) == ("nav.every_entry_reachable", "orders")
    assert found({**good(), "opened": [None, True]}) == []


def test_keys_that_ran_out_of_time_never_pass() -> None:
    (finding,) = found({**good(), "unfinished": 3})
    assert finding.code == "kit.render.error"
    assert finding.value == nav_render.UNFINISHED
    assert finding.owner == render.PROJECT


@pytest.mark.parametrize("mark", [None, "false", ""])
def test_a_current_entry_a_screen_reader_is_not_told_of(mark: str | None) -> None:
    nav = good()
    nav["standing"][0]["current"] = mark
    (finding,) = found(nav)
    assert finding.code == "nav.current_marked"
    assert finding.field == "home"


def test_many_entries_are_all_drawn() -> None:
    nav = good()
    nav["standing"][1] = {"found": False}
    (finding,) = found(nav, shot=shot(MANY))
    assert finding.code == "nav.everything_fits"
    assert finding.value == "1 of 2 not drawn"


def test_a_name_that_is_cut_off_is_found_and_an_ellipsis_is_not() -> None:
    text = {
        "selector": "a.entry",
        "hidden_x": 40,
        "hidden_y": 0,
        "ellipsis": False,
    }
    (finding,) = found(good(), frames=frames(texts=[text]))
    assert (finding.code, finding.value) == ("nav.everything_fits", 40)
    assert finding.owner == render.PROJECT
    assert found(good(), frames=frames(texts=[{**text, "ellipsis": True}])) == []


@pytest.mark.parametrize(
    ("width", "side", "small"),
    [(1280, 23, True), (1280, 24, False), (375, 43, True), (375, 44, False)],
)
def test_targets_are_24_px_and_44_on_a_phone(
    width: int, side: int, small: bool
) -> None:
    control = {"selector": "a.entry", "width": 200, "height": side}
    codes_found = [
        each.code
        for each in found(
            good(), shot=shot(width=width), frames=frames(controls=[control])
        )
    ]
    assert codes_found == (["nav.readable"] if small else [])


def test_what_the_host_draws_around_a_drawing_is_the_cores() -> None:
    around = frames()
    around[0]["controls"] = [{"selector": "button", "width": 10, "height": 10}]
    (finding,) = found(good(), frames=around)
    assert (finding.code, finding.owner) == ("nav.readable", render.CORE)


def test_a_drawing_that_was_not_measured_never_passes() -> None:
    for facts in (frames()[:2], frames(unmeasured=True)):
        findings = found(good(), frames=facts)
        assert findings
        assert all(each.code == "kit.render.error" for each in findings)
        assert all(each.owner == render.PROJECT for each in findings)


def test_facts_of_the_wrong_shape_are_refused_not_raised() -> None:
    nav = {
        "drawn": "own",
        "wanted": [1, {"id": None}],
        "standing": "x",
        "stops": [None],
    }
    assert found(nav)


def test_the_object_a_script_changed_is_read_as_data() -> None:
    assert nav_render.wanted("x") == []
    assert nav_render.wanted({"entries": 1, "tools": [3]}) == []
    given = {
        "tools": [{"id": "search", "label": "Search", "href": "/search"}],
        "entries": [
            {"id": "a", "label": "A\n" + "x" * 500, "href": "/a", "open": False,
             "entries": [{"id": "folded", "href": "/f"}]},
            {"id": "b", "label": "B", "open": True,
             "entries": [{"id": "shown", "href": "/s", "current": "page"}]},
        ],
    }  # fmt: skip
    names = [each["id"] for each in nav_render.wanted(given)]
    assert names == ["search", "a", "shown"]
    # A name leaves the page longer than a finding shows it, so that a secret in it
    # is whole when it is taken out.
    label = str(nav_render.wanted(given)[1]["label"])
    assert "\n" not in label and len(label) == 502
    assert len(nav_render.plain(label)) == 120


def test_a_closed_folder_is_asked_for_with_the_pages_it_holds() -> None:
    def page(name: str, folder: object) -> dict[str, object]:
        return {"id": name, "href": f"/{name}", "folder": folder}

    group = {
        "id": "g",
        "open": True,
        "entries": [
            page("a", "shut"),
            page("b", "wide"),
            page("c", ["odd"]),
            page("d", "shut"),
        ],
        "folders": [
            {"id": "shut", "label": "Shut", "open": False},
            {"id": "wide", "open": True},
            # Nothing in it opens, so there is nothing to lose.
            {"id": "empty", "open": False},
            7,
        ],
    }
    items = nav_render.wanted({"entries": [group]})
    assert [(each["kind"], each["id"]) for each in items] == [
        ("folder", "shut"),
        ("entry", "b"),
        ("entry", "c"),
    ]
    inside = items[0]["inside"]
    assert isinstance(inside, list)
    assert (items[0]["label"], items[0]["href"]) == ("Shut", None)
    assert [(each["id"], each["href"]) for each in inside] == [("a", "/a"), ("d", "/d")]
    # A group that is folded itself has neither.
    assert nav_render.wanted({"entries": [{**group, "open": False}]}) == []


def test_a_closed_folder_nothing_stands_for_is_named_with_its_fix() -> None:
    nav = good()
    nav["wanted"].append(item("folder:Sales/Late", kind="folder", href=None, inside=[]))
    nav["standing"].append({"found": False, "current": None})
    nav["opened"].append(None)
    (finding,) = found(nav)
    assert finding.code == "nav.every_entry_reachable"
    assert finding.value == "folder:Sales/Late"
    assert "Tab reaches 2 of 3 entries, closed folders and tools." in finding.rule
    assert "mb.fold(id, true)" in str(finding.suggestion)
    asked = nav_render.asked_of(nav)
    assert (asked["entries_and_tools"], asked["closed_folders"]) == (2, 1)

    # A control for it, or its pages, is a stop that stands for it.
    nav["stops"].append(stop(2, 0, 100))
    assert found(nav) == []
    # Enter is tried on what opens an address, and a folder is not counted there.
    (shut,) = found({**nav, "opened": [None, False, None]})
    assert "Enter opens 1 of 2 entries and tools." in shut.rule


def tool(name: str) -> dict[str, object]:
    return item(name, kind="tool")


def test_a_menu_may_leave_out_what_the_hosts_bar_has() -> None:
    given = {
        "tools": [{"id": "help", "label": "Help"}, {"id": "new_section", "label": "N"}],
        "entries": [],
    }
    in_bar = [each["in_bar"] for each in nav_render.wanted(given, menu=True)]
    assert in_bar == [True, False]
    assert not any(each["in_bar"] for each in nav_render.wanted(given))

    nav = good()
    nav["wanted"].append({**tool("help"), "in_bar": True})
    nav["standing"].append({"found": False, "current": None})
    nav["opened"].append(None)
    for scene in (OWN, MANY):
        assert found(nav, shot=shot(scene, 375)) == []
    # One it draws all the same is held to the rules.
    nav["standing"][2]["found"] = True
    (finding,) = found(nav, shot=shot(width=375))
    assert (finding.code, finding.value) == ("nav.every_entry_reachable", "tool help")
    assert "2 of 3" in finding.rule


def test_one_fault_of_the_keyboard_hides_no_other() -> None:
    nav = good()
    nav["wanted"].append(item("stock"))
    nav["standing"].append({"found": True, "current": None})
    nav["stops"] = [stop(0, 0, 50), stop(1, 0, 0)]
    nav["opened"] = [True, False, None]
    findings = found(nav)
    assert {each.code for each in findings} == {"nav.every_entry_reachable"}
    assert [each.field for each in findings] == ["stock", "orders", "orders"]


def test_a_drawing_that_stopped_while_it_was_used_is_not_said_to_draw_nothing() -> None:
    (silent,) = found({"drawn": "ours", "stopped": True})
    assert (silent.code, silent.value) == ("nav.falls_back", nav_render.STOPPED)
    (said,) = found({"drawn": "ours", "stopped": True}, thrown=["Error: x"])
    assert said.value == "Error: x"


def test_a_frame_that_is_no_touch_screen_never_passes() -> None:
    control = {"selector": "a.entry", "width": 200, "height": 32}
    around = frames(controls=[control])
    (finding,) = found({**good(), "touch": False}, shot=shot(width=375), frames=around)
    assert (finding.code, finding.value) == ("kit.render.error", nav_render.NOT_TOUCH)
    assert finding.owner == render.PROJECT
    (small,) = found({**good(), "touch": True}, shot=shot(width=375), frames=around)
    assert small.code == "nav.readable"


def test_every_name_of_the_page_is_cleaned_before_a_finding_quotes_it() -> None:
    nav = good()
    nav["wanted"][0]["id"] = "hunter2hunter2"
    nav["standing"][0]["current"] = "hunter2hunter2"
    clean = nav_render.cleaned(
        nav, lambda text: text.replace("hunter2hunter2", "[secret]")
    )
    assert "hunter2" not in json.dumps(clean)
    (finding,) = found(clean)
    assert finding.field == "[secret]"
    assert finding.value == "aria-current=[secret]"
    assert clean["stops"] == nav["stops"]


def test_the_projects_own_scene_is_its_own_answer() -> None:
    assert nav_render.scene_shell(SHELL, OWN) == SHELL


def test_many_and_none_keep_the_projects_drawing() -> None:
    before = copy.deepcopy(SHELL)
    many = nav_render.scene_shell(SHELL, MANY)
    none = nav_render.scene_shell(SHELL, NONE)
    assert before == SHELL
    for made in (many, none):
        assert made["parts"]["nav"]["template"] == SCRIPT
        assert made["parts"]["nav"]["code"] == {"js": "x"}
    (group,) = many["groups"]
    assert len(group["pages"]) == nav_render.MANY_ENTRIES
    assert many["parts"]["nav"]["hide"] == ["help"]
    assert many["ui"]["sections"]["off"] == []
    # A dimension's default would ask for figures.
    assert [each["kind"] for each in many["filters"]] == ["period"]
    # The count is the preview's own, and no project's dataset is asked for it.
    assert nav_render.badges(many) == {("mb_preview", "entries")}
    assert none["groups"] == [] and none["guides"] == []
    assert nav_render.badges(none) == set()
    assert nav_render.badges(SHELL) == {("orders", "open_orders")}


def test_a_project_without_a_navigation_setting_gets_ours_in_both_scenes() -> None:
    bare = {key: value for key, value in SHELL.items() if key != "parts"}
    for scene in (MANY, NONE):
        assert nav_render.scene_shell(bare, scene)["parts"]["nav"]["template"] == "side"


@pytest.mark.parametrize("name", ["_nav", "_specimen"])
def test_no_page_takes_the_name_of_a_core_preview(tmp_path: Path, name: str) -> None:
    root = tmp_path / "acme"
    testkit.example(root)
    pages = root / "pages"
    first = pages / f"{load_pages(root)[0].path}.yml"
    (pages / f"{name}.yml").write_text(first.read_text())
    with pytest.raises(ProjectError, match="core's own previews"):
        load_pages(root)


@pytest.mark.parametrize(
    ("target", "command"),
    [("_nav", "mb shell preview"), ("_specimen", "mb kit preview --specimen")],
)
def test_kit_preview_does_not_take_the_name_of_a_core_preview(
    project: Path, monkeypatch: pytest.MonkeyPatch, target: str, command: str
) -> None:
    asked: list[Any] = []
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, asked, "core")
    )
    result = CliRunner().invoke(app, ["kit", "preview", target, "--json"])
    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.target"
    assert refusal["suggestion"].startswith(command)
    assert asked == []


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "acme"
    testkit.example(root)
    monkeypatch.chdir(root)
    return root


def stand_in(root: Path, asked: list[Any], owner: str) -> Any:
    # The jobs container's volume (conftest.jobs_volume).
    volume = root.parent / "jobs-volume"

    def run_job(
        workspace: object, executor: object, pipeline: str, **options: Any
    ) -> dict[str, object]:
        asked.append((pipeline, options.get("arguments")))
        if pipeline == "kit_preview":
            folder = volume / "nav"
            folder.mkdir(parents=True, exist_ok=True)
            for prefix in ("", "many-", "none-"):
                (folder / f"{prefix}375x812-light.png").write_bytes(b"a picture")
            finding = {
                "code": "nav.falls_back",
                "size": "375x812",
                "mode": "light",
                "field": SCRIPT,
                "value": "Error: no entries",
                "rule": "did not start",
                "suggestion": "Fix it",
                "owner": owner,
                "scene": OWN,
            }
            png = {
                "size": "375x812",
                "width": 375,
                "height": 812,
                "mode": "light",
                "bytes": 10,
            }
            (folder / "measurements.json").write_text(
                json.dumps(
                    {
                        "run_id": "run-2",
                        "role": "viewer",
                        "modes": ["light"],
                        "sizes": ["375x812"],
                        "pngs": [
                            {"file": prefix + "375x812-light.png", **png}
                            for prefix in ("", "many-", "none-")
                        ],
                        "measurements": [finding],
                        "measurement_count": 1,
                        "project_count": int(owner == "project"),
                        "core_count": int(owner == "core"),
                    }
                )
            )
        return {
            "run_id": "run-1" if pipeline == "chain" else "run-2",
            "request_id": "00000000-0000-4000-8000-00000000000a",
        }

    return run_job


@pytest.mark.parametrize(("owner", "exit_code"), [("project", 1), ("core", 0)])
def test_it_shoots_the_navigation_through_the_kit_preview_job(
    project: Path, monkeypatch: pytest.MonkeyPatch, owner: str, exit_code: int
) -> None:
    asked: list[Any] = []
    monkeypatch.setattr(
        "metrics_book.dev.stack.run_job", stand_in(project, asked, owner)
    )
    result = CliRunner().invoke(
        app, ["shell", "preview", "--size", "375x812", "--json"]
    )
    assert result.exit_code == exit_code, result.output
    assert [pipeline for pipeline, _ in asked] == ["chain", "kit_preview"]
    assert asked[1][1] == {"target": "_nav", "sizes": ["375x812"]}
    assert "nav.falls_back" in result.stdout
    for name in ("375x812-light.png", "many-375x812-light.png"):
        assert f".metrics_book/state/kit-preview/nav/{name}" in result.stdout


def test_without_a_running_stack_it_names_itself_and_starts_nothing(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def stopped(*_arguments: object, **_options: object) -> dict[str, object]:
        raise RefusalError(
            [Refusal(codes.DEV_STACK_STOPPED, "stack", "stopped", "stopped", "up")]
        )

    monkeypatch.setattr("metrics_book.dev.stack.run_job", stopped)
    result = CliRunner().invoke(app, ["shell", "preview", "--json"])
    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "kit.preview.no_stack"
    assert refusal["rule"].startswith("mb shell preview ")
    assert refusal["suggestion"] == "mb dev up --json"
