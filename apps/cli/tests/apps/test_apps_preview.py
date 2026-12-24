"""What mb apps preview says of the shots: the page preview's words and codes."""

from typing import Any

from metrics_book.app_backends import preview
from metrics_book.output import codes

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


def test_a_font_the_app_did_not_get_is_an_error_named_once() -> None:
    font = "http://localhost:8080/brand/fonts/acme-400.woff2"
    lost = shot(fonts={font: "net::ERR_FAILED"})

    [finding] = preview.findings(
        [lost, lost], COLOURS, "Purchasing", "http://p.localhost:1"
    )

    assert (finding["code"], finding["value"], finding["severity"]) == (
        codes.APPS_PREVIEW_FONT_MISSING,
        font,
        "error",
    )
    assert "net::ERR_FAILED" in str(finding["rule"])
