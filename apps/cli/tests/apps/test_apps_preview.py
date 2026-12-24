"""What mb apps preview says of the shots: the page preview's words and codes."""

from pathlib import Path
from typing import Any

from metrics_book.app_backends import preview
from metrics_book.output import codes
from metrics_book.palettes import Palette
from metrics_book.palettes.resolve import resolve_project

COLOURS = {mode: {"ink": "#111111", "surface": "#ffffff"} for mode in ("light", "dark")}


def text(colour: str) -> dict[str, Any]:
    return {
        "selector": "body > p",
        "owner": "project",
        "colour": colour,
        "ground": {"layers": ["#ffffffff"], "open": False},
        "size": 14,
        "weight": 400,
    }


def facts(**found: object) -> dict[str, object]:
    return {"width": 375, "overflow": 0, "texts": [], "controls": [], **found}


def shot(state: preview.State = "hello", **found: Any) -> preview.Shot:
    given: dict[str, Any] = {
        "shell": facts(culprit_owner="core"),
        "app": (),
        "classes": (),
        **found,
    }
    return preview.Shot(375, 812, "light", state, b"", **given)


def told(*shots: preview.Shot) -> list[tuple[object, ...]]:
    found = preview.findings(shots, COLOURS, "Purchasing", "http://p.localhost:1")
    return [(each["code"], each["severity"], each["owner"]) for each in found]


def test_width_and_contrast_of_the_app_are_errors_and_of_the_shell_information() -> (
    None
):
    wide = facts(width=300, overflow=80, culprit="div", culprit_owner="project")
    wide["texts"] = [text("#ccccccff")]
    shell = facts(overflow=20, culprit="nav", culprit_owner="core")

    assert told(shot(shell=shell, app=(wide,))) == [
        (codes.KIT_RENDER_OVERFLOW, "info", "core"),
        (codes.KIT_RENDER_CONTRAST, "error", "project"),
        (codes.KIT_RENDER_OVERFLOW, "error", "project"),
    ]


def test_an_app_that_never_answers_is_one_finding_for_all_its_shots() -> None:
    found = preview.findings(
        [shot("silent"), shot("silent")], COLOURS, "Purchasing", "http://p.localhost:1"
    )

    [finding] = found
    assert finding["code"] == codes.APPS_NOT_ANSWERING
    assert finding["rule"] == "Purchasing isn't answering: no hello in 10 seconds."
    assert [each.code for each in preview.refusals(found)] == [codes.APPS_NOT_ANSWERING]


def test_a_class_the_stylesheet_does_not_promise_is_a_warning() -> None:
    found = preview.findings(
        [shot(classes=("mb-button", "mb-buton"))], COLOURS, "Purchasing", ""
    )

    [finding] = found
    assert (finding["code"], finding["field"], finding["suggestion"]) == (
        codes.STYLES_CLASS_UNKNOWN,
        ".mb-buton",
        ".mb-button",
    )
    assert finding["severity"] == "warning"
    assert preview.refusals(found) == ()


def test_a_font_that_did_not_load_is_an_error_named_once() -> None:
    font = "http://localhost:8080/brand/fonts/acme-400.woff2"
    lost = shot(faces=("acme",), fonts={font: "net::ERR_FAILED"})

    [finding] = preview.findings(
        [lost, lost], COLOURS, "Purchasing", "http://p.localhost:1"
    )

    assert (finding["code"], finding["value"], finding["severity"]) == (
        codes.APPS_PREVIEW_FONT_MISSING,
        "acme",
        "error",
    )
    assert f"{font} (net::ERR_FAILED)" in str(finding["rule"])


def test_a_file_that_failed_for_a_font_that_loaded_is_no_finding() -> None:
    later = shot(fonts={"http://p.localhost:1/first.woff2": "HTTP 404"})

    assert preview.findings([later], COLOURS, "Purchasing", "") == []


def test_a_file_that_is_no_font_is_said_without_a_file_that_failed() -> None:
    [finding] = preview.findings(
        [shot(faces=("acme",))], COLOURS, "Purchasing", "http://p.localhost:1"
    )

    assert "no font the browser reads" in str(finding["rule"])


def test_colours_typed_by_hand_are_listed_with_the_nearest_token() -> None:
    css = """
    .a { color: rgb(204, 204, 204); background: var(--mb-surface, #fff) }
    @media (min-width: 40em) { .b:hover { border: 1px solid red } }
    .c { grid-area: tan; color: rgba(0, 0, 0, 0) }
    [style] { color: rgba(1, 2, 3, 0.5) }
    """
    palette = {"light": preview_palette()["light"]}

    found = preview.typed_colours([shot(css=css), shot(css=css)], palette)

    assert [(each["selector"], each["property"], each["value"]) for each in found] == [
        (".a", "color", "#cccccc"),
        (".b:hover", "border", "red"),
        ("[style]", "color", "#010203"),
    ]
    assert str(found[0]["token"]).startswith("var(--mb-")
    # A see-through colour is no token's.
    assert found[2]["token"] is None


def test_a_token_inside_a_function_or_an_address_is_no_typed_colour() -> None:
    css = """
    .a { color: rgb(var(--x)); background: hsl(var(--h), 1%, 2%) }
    .b { color: var(--mb-ink, rgb(1, 2, 3)); mask: url(#abc) }
    .c { background: url(red.png) }
    """

    assert preview.typed_colours([shot(css=css)], preview_palette()) == []


def preview_palette() -> Palette:
    return resolve_project(Path(__file__).parents[4] / "examples/ecommerce")[1]
