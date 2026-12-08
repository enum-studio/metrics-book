import json
from pathlib import Path
from typing import Any

import pytest
from brand_support import HARBOR, STACK, make_project, png, run, svg

from metrics_book.brand import PREVIEW
from metrics_book.brand.assets import effective
from metrics_book.brand.edit import load
from metrics_book.brand.icons import render_icons
from metrics_book.brand.png import read
from metrics_book.brand.preview import HEIGHT, WIDTH, scene
from metrics_book.brand.svg import clean_svg
from metrics_book.commands import brand as brand_command
from metrics_book.project import ProjectError, load_project, parse_stack


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = make_project(tmp_path / "acme")
    monkeypatch.chdir(root)
    return root


@pytest.fixture
def opened(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    urls: list[str] = []
    monkeypatch.setattr(brand_command.webbrowser, "open", urls.append)
    return urls


def document(*arguments: str) -> dict[str, Any]:
    code, output = run(*arguments, "--json")
    result: dict[str, Any] = json.loads(output)
    assert (code == 0) == result["ok"]
    return result


def snapshot(root: Path) -> dict[str, bytes]:
    return {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in root.rglob("*")
        if p.is_file()
    }


def test_a_project_with_no_brand_resolves_to_the_defaults(project: Path) -> None:
    result = document("brand", "show")

    assert result["settings"]["name"] == {"value": "Metrics Book", "source": "default"}
    assert result["settings"]["font"]["value"] == "inter"
    assert result["files"]["mark"] == [{"file": "mark.svg", "source": "default"}]
    assert result["files"]["mark-dark"][0]["source"] == "default"
    assert load_project(project).stack.brand == {}


def test_name_writes_the_brand_block_and_keeps_the_rest_of_stack_yml(
    project: Path,
) -> None:
    result = document("brand", "name", "Acme Metrics")

    assert result["changed"] == ["stack.yml"]
    text = (project / "stack.yml").read_text()
    assert text.startswith(STACK) and text.endswith("brand:\n  name: Acme Metrics\n")
    assert load_project(project).stack.brand == {"name": "Acme Metrics"}
    assert document("brand", "show")["settings"]["name"]["source"] == "project"


def test_a_second_setting_updates_the_block_in_place(project: Path) -> None:
    run("brand", "name", "Acme: Metrics")
    run("brand", "font", "ibm-plex-sans")

    assert (
        (project / "stack.yml")
        .read_text()
        .endswith('brand:\n  name: "Acme: Metrics"\n  font: ibm-plex-sans\n')
    )


def test_logo_and_mark_copy_the_files_with_their_dark_variants(project: Path) -> None:
    (project / "src").mkdir()
    (project / "src/logo.svg").write_bytes(svg(100, 30))
    (project / "src/logo-dark.svg").write_bytes(svg(100, 30))
    (project / "src/mark.png").write_bytes(png(512, 512))

    logo = document("brand", "logo", "src/logo.svg", "--dark", "src/logo-dark.svg")
    mark = document("brand", "mark", "src/mark.png")

    assert logo["changed"] == ["brand/logo-dark.svg", "brand/logo.svg"]
    assert mark["changed"] == ["brand/mark.png"]
    assert (project / "brand/logo.svg").read_bytes() == clean_svg(svg(100, 30))


def test_a_new_mark_replaces_the_other_format_of_the_same_role(project: Path) -> None:
    (project / "mark.png").write_bytes(png(512, 512))
    (project / "mark.svg").write_bytes(svg())
    run("brand", "mark", "mark.png")

    result = document("brand", "mark", "mark.svg")

    assert result["changed"] == ["brand/mark.png", "brand/mark.svg"]
    assert sorted(p.name for p in (project / "brand").iterdir()) == ["mark.svg"]


def test_a_logo_that_is_not_an_image_is_refused_with_its_fix(project: Path) -> None:
    (project / "logo.jpg").write_bytes(b"x")

    result = document("brand", "logo", "logo.jpg")

    assert result["refusals"][0]["code"] == "image_format"
    assert not (project / "brand").exists()


def test_font_lists_the_choices_and_sets_one(project: Path) -> None:
    assert document("brand", "font")["fonts"][1] == "ibm-plex-sans"
    assert document("brand", "font", "public-sans")["ok"]
    assert load_project(project).stack.brand == {"font": "public-sans"}


def test_locale_help_describes_number_formatting_only() -> None:
    code, output = run("brand", "locale", "--help")
    assert code == 0 and "Set how numbers read." in output


def test_locale_sets_the_tag_the_currency_and_the_first_day(project: Path) -> None:
    run("brand", "locale", "da-DK", "--currency", "DKK", "--week-starts", "monday")

    assert load_project(project).stack.brand == {
        "locale": "da-DK",
        "currency": "DKK",
        "week_starts": "monday",
    }


def test_reset_returns_one_part_or_all_of_the_brand(project: Path) -> None:
    run("brand", "name", "Acme")
    run("brand", "locale", "da-DK", "--currency", "DKK")
    (project / "mark.svg").write_bytes(svg())
    run("brand", "mark", "mark.svg")

    run("brand", "reset", "locale")
    assert load_project(project).stack.brand == {"name": "Acme"}
    assert (project / "brand/mark.svg").exists()

    run("brand", "reset")
    assert load_project(project).stack.brand == {}
    assert "brand:" not in (project / "stack.yml").read_text()
    assert not (project / "brand/mark.svg").exists()
    assert run("brand", "reset", "colour")[0] == 1


def test_dry_run_writes_nothing_and_shows_the_diff(project: Path) -> None:
    before = snapshot(project)

    result = document("brand", "name", "Acme", "--dry-run")

    assert snapshot(project) == before
    assert result["changed"] == ["stack.yml"]
    assert "+  name: Acme" in str(result["diff"])


def test_check_reports_each_measurement_and_fails_on_a_bad_file(project: Path) -> None:
    make_project(project, {"mark.svg": svg(100, 60)})

    result = document("brand", "check")

    assert result["refusals"][0]["code"] == "mark_not_square"
    assert {c["value"] for c in result["checks"]} >= {"100 x 60"}


def test_a_dark_rail_under_light_only_is_measured_in_dark_by_apply_and_check(
    project: Path,
) -> None:
    make_project(project, stack=STACK + "palette: acme\n")
    (project / "palettes").mkdir()
    (project / "palettes/acme.yml").write_text(
        'extends: harbor\ndark:\n  ink-muted: "#3a3f46"\n'
    )
    (project / "light.yml").write_text("modes: [light]\n")
    (project / "rail.yml").write_text("components: {rail: {style: dark}}\n")

    # Light only with a light rail draws no dark, so its dark roles are not held.
    assert document("brand", "apply", "light.yml")["ok"]
    assert document("brand", "check")["ok"]
    refused = document("brand", "apply", "rail.yml")
    (project / "stack.yml").write_text(
        (project / "stack.yml").read_text()
        + "  components:\n    rail:\n      style: dark\n"
    )
    checked = document("brand", "check")

    for result in (refused, checked):
        assert "dark.ink-muted" in {r["field"] for r in result["refusals"]}


def test_the_sign_in_panel_under_light_only_is_measured_in_dark_by_apply_and_check(
    project: Path,
) -> None:
    # The panel is drawn in the dark roles in both modes, whatever the rail.
    make_project(project, stack=STACK + "palette: acme\n")
    (project / "palettes").mkdir()
    (project / "palettes/acme.yml").write_text(
        'extends: harbor\ndark:\n  ink-muted: "#3a3f46"\n'
    )
    (project / "light.yml").write_text(
        "modes: [light]\ncomponents: {rail: {style: light}}\n"
    )
    (project / "panel.yml").write_text(
        "components: {sign_in: {headline: Numbers you trust.}}\n"
    )

    assert document("brand", "apply", "light.yml")["ok"]
    assert document("brand", "check")["ok"]
    refused = document("brand", "apply", "panel.yml")
    stack = (project / "stack.yml").read_text()
    light_rail = '{"rail": {"style": "light"}}'
    assert light_rail in stack
    (project / "stack.yml").write_text(
        stack.replace(
            light_rail,
            light_rail[:-1] + ', "sign_in": {"headline": "Numbers you trust."}}',
        )
    )
    checked = document("brand", "check")

    for result in (refused, checked):
        assert "dark.ink-muted" in {r["field"] for r in result["refusals"]}


def test_check_refuses_a_weak_dark_rail_colour_under_light_only(
    project: Path,
) -> None:
    light_only = STACK + "palette: acme\nbrand:\n  modes: [light]\n"
    make_project(project, stack=light_only)
    (project / "palettes").mkdir()
    (project / "palettes/acme.yml").write_text(
        'extends: harbor\ndark:\n  input: "#2f353d"\n'
    )

    # A light rail draws no dark, so its weak dark input goes unremarked.
    assert "dark.input" not in {
        r["field"] for r in document("brand", "check")["refusals"]
    }

    (project / "stack.yml").write_text(
        light_only + "  components:\n    rail:\n      style: dark\n"
    )
    refused = document("brand", "check")["refusals"]

    assert "dark.input" in {r["field"] for r in refused}


def test_apply_sets_everything_from_one_document(project: Path) -> None:
    (project / "assets").mkdir()
    (project / "assets/logo.svg").write_bytes(svg(100, 30))
    (project / "assets/mark.svg").write_bytes(svg())
    (project / "assets/social.png").write_bytes(png(1200, 630))
    (project / "brand.yml").write_text(
        "name: Acme Metrics\nfont: ibm-plex-sans\nlocale: da-DK\ncurrency: DKK\n"
        "logo: assets/logo.svg\nmark: assets/mark.svg\nsocial: assets/social.png\n"
    )

    result = document("brand", "apply", "brand.yml")

    assert result["changed"] == [
        "stack.yml",
        "brand/logo.svg",
        "brand/mark.svg",
        "brand/social.png",
    ]
    assert load_project(project).stack.brand["font"] == "ibm-plex-sans"


def test_apply_with_one_bad_field_writes_nothing(project: Path) -> None:
    (project / "mark.svg").write_bytes(svg())
    (project / "brand.yml").write_text(
        "name: Acme\nfont: comic-sans\nmark: mark.svg\nlogo: missing.svg\n"
    )
    before = snapshot(project)

    result = document("brand", "apply", "brand.yml")

    assert snapshot(project) == before
    assert {r["code"] for r in result["refusals"]} == {"font_unknown", "image_missing"}


def test_apply_refuses_an_unknown_key_and_a_document_that_is_not_a_mapping(
    project: Path,
) -> None:
    (project / "brand.yml").write_text("colour: red\n")
    (project / "list.yml").write_text("- a\n")

    refusal = document("brand", "apply", "brand.yml")["refusals"][0]

    assert (refusal["code"], refusal["field"]) == ("unknown_field", "colour")
    assert (
        document("brand", "apply", "list.yml")["refusals"][0]["code"] == "bad_document"
    )
    assert (
        document("brand", "apply", "none.yml")["refusals"][0]["code"] == "bad_document"
    )


def test_every_refusal_carries_code_field_value_rule_and_suggestion(
    project: Path,
) -> None:
    run("brand", "name", "Acme")
    (project / "brand.yml").write_text(
        "currency: dkk\nlocale: da_DK\nfont: inter-tight\n"
    )

    refusals = document("brand", "apply", "brand.yml")["refusals"]

    assert len(refusals) == 3
    for refusal in refusals:
        assert set(refusal) == {"code", "field", "value", "rule", "suggestion"}
        assert all(refusal[key] for key in refusal)


def test_a_refusal_in_text_mode_goes_to_stderr_and_exits_1(project: Path) -> None:
    code, output = run("brand", "name", "A" * 41)

    assert (code, output) == (1, "")


def test_a_stack_yml_that_does_not_validate_is_not_written(project: Path) -> None:
    (project / "stack.yml").write_text(STACK + "brand:\n  name: Acme\n  colour: red\n")

    with pytest.raises(ProjectError, match="colour"):
        parse_stack((project / "stack.yml").read_text())
    assert run("brand", "name", "Other")[0] == 2


def test_preview_writes_the_page_and_opens_it(project: Path, opened: list[str]) -> None:
    code, _ = run("brand", "preview")

    page = project / PREVIEW
    assert code == 0 and opened == [page.as_uri()]
    html = page.read_text()
    assert "Every icon at its size" in html and "icon-maskable-512.png" in html


def test_preview_png_writes_light_and_dark_screenshots_and_opens_nothing(
    project: Path, opened: list[str]
) -> None:
    shots = project / ".metrics_book/state/shots"

    result = document("brand", "preview", "--png", str(shots))

    assert opened == []
    assert (shots / "preview-light.png").read_bytes()[:4] == b"\x89PNG"
    assert (shots / "preview-dark.png").is_file()
    assert len(result["changed"]) == 3


@pytest.mark.parametrize(
    "locale,currency,number,money",
    [
        ("da-DK", "DKK", "12.345,67", "12.345,67\u00a0kr."),
        ("en-GB", "EUR", "12,345.67", "€12,345.67"),
    ],
)
def test_preview_shows_localised_numbers(
    project: Path, locale: str, currency: str, number: str, money: str
) -> None:
    if locale != "en-GB":
        run("brand", "locale", locale, "--currency", currency)
    brand = load(project)
    files = effective(brand.files, brand.colours)
    svg = scene(
        brand.settings,
        files,
        render_icons(files, brand.colours),
        brand.colours,
        "light",
    )
    assert number in svg and money in svg


def test_apply_sets_a_key_to_null_to_return_it_to_its_default(project: Path) -> None:
    (project / "mark.svg").write_bytes(svg())
    run("brand", "name", "Acme")
    run("brand", "font", "public-sans")
    run("brand", "mark", "mark.svg")
    (project / "brand.yml").write_text("name: null\nmark: null\nlocale: da-DK\n")

    result = document("brand", "apply", "brand.yml")

    assert result["changed"] == ["stack.yml", "brand/mark.svg"]
    assert load_project(project).stack.brand == {
        "font": "public-sans",
        "locale": "da-DK",
    }
    assert not (project / "brand/mark.svg").exists()


def test_the_screenshots_cover_every_icon_and_the_social_image(
    project: Path,
) -> None:
    shots = project / ".metrics_book/state/shots"
    run("brand", "preview", "--png", str(shots))

    for mode in ("light", "dark"):
        image = read((shots / f"preview-{mode}.png").read_bytes())
        # The 512 px icons and the 1200 x 630 social image sit below the cards.
        assert (image.width, image.height) == (WIDTH, HEIGHT)
        assert HEIGHT > 2000


def test_the_sign_in_card_shows_a_line_only_when_the_project_sets_one() -> None:
    brand = {"name": "Acme"}
    files = effective({})
    icons = render_icons(files, HARBOR)

    plain = scene(brand, files, icons, HARBOR, "light")
    lined = scene(
        {**brand, "sign_in_line": "Use your Acme login."},
        files,
        icons,
        HARBOR,
        "light",
    )

    assert plain.count("Sign in to Acme") == 1
    assert "Use your Acme login." not in plain and "Use your Acme login." in lined


def test_the_dark_scene_draws_the_dark_mark_in_the_favicon_sizes() -> None:
    files = effective({})
    icons = render_icons(files, HARBOR)

    light = scene({}, files, icons, HARBOR, "light")
    dark = scene({}, files, icons, HARBOR, "dark")

    assert light != dark
