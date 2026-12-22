"""The look: radius, shadow, density, type, variants and modes as brand settings."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from brand_support import STACK, make_project, run, svg

from metrics_book.brand.edit import load
from metrics_book.brand.look import FAMILY_NAME, drawn_modes
from metrics_book.brand.tokens import CHOSEN, tokens
from metrics_book.checks.brand import is_brand_input
from metrics_book.palettes import rules
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.resolve import CORE, PaletteError, resolve
from metrics_book.project import load_project

WOFF2 = b"wOF2" + bytes(60)
FULL = """\
modes: [light, dark]
default_mode: system
fonts:
  text: {family: Acme Sans, files: brand/fonts/acme-sans-*.woff2}
  display: ibm-plex-sans
  numbers: text
  labels: {font: text, case: upper, tracking: 0.06}
radius: {control: 10, card: 20, chip: pill, nav_item: 12}
shadow: {card: soft}
density: compact
components:
  rail: {style: dark}
  page: {inset: none}
  kpi_tiles: {layout: cards}
  segmented: {style: pills}
  nav_item: {style: filled}
  tooltip: {style: inverse}
  section_titles: {numbered: true}
"""


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = make_project(
        tmp_path / "acme",
        {"fonts/acme-sans-regular.woff2": WOFF2, "fonts/acme-sans-700.woff2": WOFF2},
    )
    monkeypatch.chdir(root)
    return root


def apply(root: Path, text: str, *flags: str) -> dict[str, Any]:
    (root / "look.yml").write_text(text)
    code, output = run("brand", "apply", "look.yml", "--json", *flags)
    result: dict[str, Any] = json.loads(output)
    assert (code == 0) == result["ok"], output
    return result


def refused(root: Path, text: str) -> dict[str, Any]:
    result = apply(root, text)
    assert not result["ok"]
    first: dict[str, Any] = result["refusals"][0]
    return first


def test_a_document_with_every_new_key_passes_and_a_dry_run_writes_nothing(
    project: Path,
) -> None:
    before = (project / "stack.yml").read_text()

    result = apply(project, FULL, "--dry-run")

    assert result["dry_run"] and "radius" in result["diff"]
    assert (project / "stack.yml").read_text() == before


def test_apply_writes_the_look_and_stack_yml_reads_it_back(project: Path) -> None:
    apply(project, FULL)

    brand: Any = load_project(project).stack.brand
    assert brand["radius"] == {
        "control": 10,
        "card": 20,
        "chip": "pill",
        "nav_item": 12,
    }
    assert brand["fonts"]["text"]["family"] == "Acme Sans"
    assert brand["components"]["section_titles"] == {"numbered": True}
    assert brand["components"]["nav_item"] == {"style": "filled"}
    assert brand["components"]["tooltip"] == {"style": "inverse"}
    assert apply(project, FULL)["changed"] == []


def test_a_later_document_changes_only_the_keys_it_names_and_null_resets(
    project: Path,
) -> None:
    apply(project, "radius: {card: 20}\nshadow: {card: soft}\n")

    apply(project, "radius: {chip: pill}\n")
    assert load_project(project).stack.brand["radius"] == {"card": 20, "chip": "pill"}

    apply(project, "radius: {card: null}\nshadow: null\n")
    brand = load_project(project).stack.brand
    assert brand["radius"] == {"chip": "pill"} and "shadow" not in brand

    apply(project, "radius: null\n")
    assert "radius" not in load_project(project).stack.brand


def test_show_gives_every_look_key_with_its_default_and_its_source(
    project: Path,
) -> None:
    apply(project, "radius: {card: 20}\n")

    _, output = run("brand", "show", "--json")

    settings = json.loads(output)["settings"]
    assert settings["radius"] == {
        "value": {
            "control": 10,
            "card": 20,
            "chip": "pill",
            "nav_item": 10,
            "button": 10,
            "field": 10,
        },
        "source": "project",
    }
    assert settings["density"] == {"value": "comfortable", "source": "default"}
    assert settings["modes"]["value"] == ["light", "dark"]
    assert settings["components"]["value"]["kpi_tiles"] == {
        "layout": "cards",
        "change": "pill",
        "label": "plain",
        "text": "regular",
    }
    assert settings["components"]["value"]["sign_in"] == {}
    # Unset, the selected rail item and the tooltips draw as they always have.
    assert settings["components"]["value"]["nav_item"] == {"style": "soft"}
    assert settings["components"]["value"]["tooltip"] == {"style": "raised"}

    apply(project, "components: {kpi_tiles: {layout: joined}}\n")
    _, output = run("brand", "show", "--json")
    chosen = json.loads(output)["settings"]["components"]["value"]
    assert chosen["kpi_tiles"] == {
        "layout": "joined",
        "change": "pill",
        "label": "plain",
        "text": "regular",
    }


@pytest.mark.parametrize(
    ("text", "code", "field"),
    [
        ("modes: [light, light]", "brand.modes", "brand.modes"),
        ("default_mode: sepia", "brand.default_mode", "brand.default_mode"),
        (
            "modes: [light]\ndefault_mode: dark",
            "brand.default_mode_one_mode",
            "brand.default_mode",
        ),
        ("font: inter\nfonts: {text: inter}", "brand.font_twice", "brand.font"),
        ("fonts: {text: comic-sans}", "font_unknown", "brand.fonts.text"),
        ("fonts: {numbers: serif}", "font_unknown", "brand.fonts.numbers"),
        (
            "fonts: {text: {family: Acme Sans, files: assets/*.woff2}}",
            "brand.font_files",
            "brand.fonts.text.files",
        ),
        (
            "fonts: {text: {family: Acme Sans, files: brand/fonts/acme-sans-7*.woff2}}",
            "brand.font_no_regular",
            "brand.fonts.text.files",
        ),
        (
            "fonts: {display: {family: Other, files: brand/fonts/other-*.woff2}}",
            "brand.font_no_regular",
            "brand.fonts.display.files",
        ),
        ("fonts: {labels: {case: shout}}", "brand.labels", "brand.fonts.labels.case"),
        (
            "fonts: {labels: {kpi_case: shout}}",
            "brand.labels",
            "brand.fonts.labels.kpi_case",
        ),
        ("fonts: {labels: {font: mono}}", "brand.labels", "brand.fonts.labels.font"),
        (
            "fonts: {labels: {tracking: 0.5}}",
            "brand.tracking",
            "brand.fonts.labels.tracking",
        ),
        ("fonts: {head: inter}", "brand.look_key", "brand.fonts.head"),
        ("fonts: {headings: huge}", "brand.component", "brand.fonts.headings"),
        (
            "components: {kpi_tiles: {text: heavy}}",
            "brand.component",
            "brand.components.kpi_tiles.text",
        ),
        (
            "components: {segmented: {selected: solid}}",
            "brand.component",
            "brand.components.segmented.selected",
        ),
        (
            "components: {table: {style: grid}}",
            "brand.component",
            "brand.components.table.style",
        ),
        (
            "components: {section_titles: {rule: 1}}",
            "brand.component",
            "brand.components.section_titles.rule",
        ),
        ("radius: {card: 40}", "brand.radius", "brand.radius.card"),
        ("radius: {control: pill}", "brand.radius", "brand.radius.control"),
        ("radius: {card: -1}", "brand.radius", "brand.radius.card"),
        ("shadow: {card: heavy}", "brand.shadow", "brand.shadow.card"),
        ("density: tight", "brand.density", "brand.density"),
        (
            "components: {rail: {style: blue}}",
            "brand.component",
            "brand.components.rail.style",
        ),
        (
            "components: {nav_item: {style: solid}}",
            "brand.component",
            "brand.components.nav_item.style",
        ),
        (
            "components: {tooltip: {style: dark}}",
            "brand.component",
            "brand.components.tooltip.style",
        ),
        (
            "components: {section_titles: {numbered: 1}}",
            "brand.component",
            "brand.components.section_titles.numbered",
        ),
        ("radius: {button: 33}", "brand.radius", "brand.radius.button"),
        ("shadow: {card: glossy}", "brand.shadow", "brand.shadow.card"),
        (
            "fonts: {display: {family: Acme Sans, "
            "files: brand/fonts/acme-sans-*.woff2, fallback: script}}",
            "brand.font_family",
            "brand.fonts.display.fallback",
        ),
        (
            "components: {rail: {active: filled}}",
            "brand.component",
            "brand.components.rail.active",
        ),
        (
            "components: {rail: {logo_height: 40}}",
            "brand.component",
            "brand.components.rail.logo_height",
        ),
        (
            "components: {rail: {colour: green}}",
            "brand.look_key",
            "brand.components.rail.colour",
        ),
        (
            "components: {strip: {style: rainbow}}",
            "brand.component",
            "brand.components.strip.style",
        ),
        (
            "components: {section_titles: {number_colour: accent}}",
            "brand.component",
            "brand.components.section_titles.number_colour",
        ),
        (
            "components: {kpi_tiles: {change: bar}}",
            "brand.component",
            "brand.components.kpi_tiles.change",
        ),
        (
            "components: {charts: {tooltip: plain}}",
            "brand.component",
            "brand.components.charts.tooltip",
        ),
        (
            # Main's sign-in page is always split: there is no layout to choose.
            "components: {sign_in: {layout: split}}",
            "brand.look_key",
            "brand.components.sign_in.layout",
        ),
        (
            "components: {sign_in: {eyebrow: " + "x" * 41 + "}}",
            "sign_in_line_length",
            "brand.components.sign_in.eyebrow",
        ),
        (
            'components: {sign_in: {headline: "One.\\nTwo.\\nThree."}}',
            "sign_in_line_control_character",
            "brand.components.sign_in.headline",
        ),
    ],
)
def test_each_new_rule_refuses_with_its_field_value_rule_and_a_suggestion(
    project: Path, text: str, code: str, field: str
) -> None:
    before = (project / "stack.yml").read_text()

    refusal = refused(project, text)

    assert (refusal["code"], refusal["field"]) == (code, field)
    assert refusal["value"] and refusal["rule"] and refusal["suggestion"]
    assert (project / "stack.yml").read_text() == before


@pytest.mark.parametrize(
    ("text", "wrong"),
    [
        ("density: comfy", "comfy"),
        ("radius: {card: 40}", "40"),
        ("fonts: {labels: {tracking: 0.9}}", "0.9"),
        ("shadow: {card: sofft}", "sofft"),
        ("fonts: {text: plex}", "plex"),
        ("components: {nav_item: {style: fill}}", "fill"),
        ("components: {tooltip: {style: inverted}}", "inverted"),
        ("components: {rail: {logo_height: 8}}", "8"),
        ("components: {strip: {style: gradiant}}", "gradiant"),
        ("radius: {field: 99}", "99"),
        ("fonts: {headings: larg}", "larg"),
        ("components: {table: {style: cards}}", "cards"),
        ("components: {segmented: {selected: fill}}", "fill"),
    ],
)
def test_a_suggestion_for_a_value_is_one_that_passes(
    project: Path, text: str, wrong: str
) -> None:
    suggestion = refused(project, text)["suggestion"]

    fixed = text.replace(wrong, suggestion)

    assert apply(project, fixed, "--dry-run")["ok"], fixed


def test_a_key_written_in_the_wrong_shape_is_refused_before_anything_is_written(
    project: Path,
) -> None:
    refusal = refused(project, "radius: 12")

    assert refusal["code"] == "bad_document" and refusal["field"] == "radius"


@pytest.mark.parametrize(
    ("name", "data", "code"),
    [
        ("acme-sans-300.woff2", b"<html>not a font</html>", "brand.font_not_font"),
        ("acme-sans-300.ttf", WOFF2, "brand.font_not_font"),
        ("acme sans.woff2", WOFF2, "brand.font_name"),
        ("acme-sans-550.woff2", WOFF2, "brand.font_name"),
    ],
)
def test_a_font_file_is_a_font_by_its_first_bytes_extension_and_name(
    project: Path, name: str, data: bytes, code: str
) -> None:
    (project / "brand/fonts" / name).write_bytes(data)

    exit_code, output = run("brand", "check", "--json")

    refusals = json.loads(output)["refusals"]
    assert exit_code == 1
    assert [r for r in refusals if r["code"] == code and name in r["field"]]
    assert all(r["suggestion"] for r in refusals)


@pytest.mark.parametrize(
    ("start", "extension"),
    [
        (b"wOF2", "woff2"),
        (b"wOFF", "woff"),
        (b"\x00\x01\x00\x00", "ttf"),
        (b"true", "ttf"),
        (b"OTTO", "otf"),
    ],
)
def test_every_font_format_is_known_by_its_signature(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, start: bytes, extension: str
) -> None:
    files = {f"fonts/acme-sans-regular.{extension}": start + bytes(60)}
    monkeypatch.chdir(make_project(tmp_path / "p", files))

    code, _ = run("brand", "check", "--json")

    assert code == 0


def test_a_font_over_two_mebibytes_is_refused_unread(project: Path) -> None:
    big = project / "brand/fonts/acme-sans-900.woff2"
    big.write_bytes(WOFF2 + bytes(2 * 1024 * 1024))

    _, output = run("brand", "check", "--json")

    assert json.loads(output)["refusals"][0]["code"] == "brand.font_too_large"


def test_a_seventeenth_font_is_refused_before_any_is_read(project: Path) -> None:
    for n in range(15):
        (project / f"brand/fonts/more-{n + 1}00.woff2").write_bytes(WOFF2)

    _, output = run("brand", "check", "--json")

    refusal = json.loads(output)["refusals"][0]
    assert refusal["code"] == "brand.font_too_many" and refusal["value"] == "17 files"


def test_a_link_in_the_fonts_folder_is_not_followed(project: Path) -> None:
    (project / "brand/fonts/acme-sans-300.woff2").symlink_to(
        project / "brand/fonts/acme-sans-regular.woff2"
    )

    _, output = run("brand", "check", "--json")

    assert json.loads(output)["refusals"][0]["code"] == "brand.symlink"


def light_only(root: Path, brand: str = "  modes: [light]\n") -> None:
    """A project palette with a light mode only, and the brand block given."""
    harbor = yaml.safe_load((CORE / "harbor.yml").read_text())
    (root / "palettes").mkdir()
    (root / "palettes/acme.yml").write_text(yaml.safe_dump({"light": harbor["light"]}))
    (root / "stack.yml").write_text(f"{STACK}palette: acme\nbrand:\n{brand}")


def test_a_light_only_project_needs_no_dark_palette_logo_or_mark(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_project(tmp_path / "p", {"logo.svg": svg(100, 30), "mark.svg": svg()})
    light_only(root)
    monkeypatch.chdir(root)

    code, output = run("brand", "check", "--json")

    result = json.loads(output)
    assert code == 0 and not result["refusals"]
    assert [c["field"] for c in result["checks"] if "(" in c["field"]] == [
        "brand/mark.svg (light)",
        "brand/logo.svg (light)",
    ]
    assert list(load(root).colours) == ["light"]


def test_the_same_palette_with_both_modes_offered_is_refused_for_the_dark_role(
    tmp_path: Path,
) -> None:
    root = make_project(tmp_path / "p")
    light_only(root, "  modes: [light, dark]\n")

    with pytest.raises(PaletteError) as error:
        load(root)

    assert error.value.refusal.code == "palette.role.missing"
    assert error.value.refusal.field.startswith("dark.")


def test_a_dark_only_project_draws_its_icons_and_preview_from_the_dark_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    files = {"logo-dark.svg": svg(100, 30), "mark-dark.svg": svg()}
    root = make_project(tmp_path / "p", files, STACK + "brand:\n  modes: [dark]\n")
    monkeypatch.chdir(root)
    shots = root / ".metrics_book/state/shots"

    code, _ = run("brand", "preview", "--png", str(shots))

    assert code == 0
    assert [p.name for p in shots.iterdir()] == ["preview-dark.png"]


def test_preview_draws_only_the_modes_offered(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_project(tmp_path / "p", None, STACK + "brand:\n  modes: [light]\n")
    monkeypatch.chdir(root)
    shots = root / ".metrics_book/state/shots"

    run("brand", "preview", "--png", str(shots))

    assert [p.name for p in shots.iterdir()] == ["preview-light.png"]


def test_badge_ink_on_badge_and_ink_on_nav_highlight_must_reach_text_contrast() -> None:
    palette = {mode: dict(c) for mode, c in resolve("harbor").items()}
    palette["light"].update({"badge": "#6da7ec", "nav-highlight": "#256abf"})

    refusals = {f.refusal.field: f.refusal for f in rules.check(palette)}

    assert refusals["light.badge-ink"].code == "palette.contrast.text"
    assert refusals["light.nav-highlight"].code == "palette.contrast.text"
    assert float(str(refusals["light.badge-ink"].value)) < 4.5
    assert all(r.suggestion for r in refusals.values())


def test_a_palette_without_the_new_roles_is_refused_with_a_value_that_passes(
    project: Path,
) -> None:
    harbor = yaml.safe_load((CORE / "harbor.yml").read_text())
    for mode in harbor.values():
        for role in ("nav-highlight", "badge", "badge-ink"):
            del mode[role]
    (project / "palettes").mkdir()
    (project / "palettes/acme.yml").write_text(yaml.safe_dump(harbor))

    with pytest.raises(PaletteError) as error:
        resolve("acme", project)

    refusal = error.value.refusal
    assert (refusal.code, refusal.field) == (
        "palette.role.missing",
        "light.nav-highlight",
    )
    harbor["light"].update(
        {
            "nav-highlight": refusal.suggestion,
            "badge": "#256abf",
            "badge-ink": "#ffffff",
        }
    )
    harbor["dark"].update(
        {"nav-highlight": "#16263b", "badge": "#3987e5", "badge-ink": "#0e1013"}
    )
    (project / "palettes/acme.yml").write_text(yaml.safe_dump(harbor))
    assert not rules.check(resolve("acme", project))


def test_a_palette_that_extends_a_core_palette_inherits_the_new_roles(
    project: Path,
) -> None:
    (project / "palettes").mkdir()
    (project / "palettes/acme.yml").write_text("extends: harbor\n")

    palette = resolve("acme", project)

    assert palette["dark"]["badge-ink"] == resolve("harbor")["dark"]["badge-ink"]


@pytest.mark.parametrize(
    "family",
    ['Acme"; } body{x:y} \\', "Acme\nSans", "Acme{Sans}", "A" * 65, ""],
)
def test_a_family_name_that_could_end_a_stylesheet_string_is_refused(
    project: Path, family: str
) -> None:
    files = "brand/fonts/acme-sans-*.woff2"
    text = yaml.safe_dump({"fonts": {"text": {"family": family, "files": files}}})

    refusal = refused(project, text)

    assert (refusal["code"], refusal["field"]) == (
        "brand.font_family",
        "brand.fonts.text.family",
    )
    assert FAMILY_NAME.fullmatch(refusal["suggestion"])


def test_a_family_name_of_words_is_accepted(project: Path) -> None:
    text = "fonts: {text: {family: Acme Sans, files: brand/fonts/acme-sans-*.woff2}}"

    assert apply(project, text, "--dry-run")["ok"]


@pytest.mark.parametrize("modes", ["[light]", "[dark]"])
def test_accent_apply_and_reset_work_with_one_mode_offered(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, modes: str
) -> None:
    mode = modes.strip("[]")
    root = make_project(tmp_path / "acme", None, STACK + f"brand:\n  modes: {modes}\n")
    monkeypatch.chdir(root)

    code, output = run("brand", "accent", "#0b6e4f", "--json")
    assert code == 0, output
    palette = yaml.safe_load((root / "palettes/acme.yml").read_text())
    assert [k for k in palette if k != "extends"] == [mode]

    assert apply(root, "accent: '#225588'\n")["ok"]
    palette = yaml.safe_load((root / "palettes/acme.yml").read_text())
    assert [k for k in palette if k != "extends"] == [mode]

    code, output = run("brand", "reset", "--json")
    assert code == 0, output
    assert not (root / "palettes/acme.yml").exists()


def test_a_default_mode_is_refused_when_one_mode_is_offered_system_included(
    project: Path,
) -> None:
    refusal = refused(project, "modes: [dark]\ndefault_mode: system\n")

    assert refusal["code"] == "brand.default_mode_one_mode"


def test_another_familys_file_is_not_the_regular_file_of_this_one(
    project: Path,
) -> None:
    (project / "brand/fonts/other-regular.woff2").write_bytes(WOFF2)
    text = "fonts: {text: {family: Acme Sans, files: 'brand/fonts/*-regular.woff2'}}"

    assert apply(project, text, "--dry-run")["ok"]
    (project / "brand/fonts/acme-sans-regular.woff2").unlink()

    assert refused(project, text)["code"] == "brand.font_no_regular"


@pytest.mark.parametrize(
    ("name", "suggested"),
    [
        ("Acme Bold.woff2", "acme-bold.woff2"),
        ("Acme Sans Italic.woff2", "acme-sans-regular-italic.woff2"),
        ("acme sans.woff2", "acme-sans-regular.woff2"),
    ],
)
def test_a_font_name_suggestion_keeps_the_weight_the_name_has(
    project: Path, name: str, suggested: str
) -> None:
    (project / "brand/fonts" / name).write_bytes(WOFF2)

    _, output = run("brand", "check", "--json")

    refusals = json.loads(output)["refusals"]
    found = [r for r in refusals if r["code"] == "brand.font_name"]
    found = [r for r in found if name in r["field"]]
    assert found[0]["suggestion"] == suggested


def test_show_gives_buttons_and_fields_the_controls_corners_unless_set(
    project: Path,
) -> None:
    # The kit's tokens and the app draw a button and a field at the control's
    # radius when the project leaves them out, so mb brand show says the same.
    apply(project, "radius: {control: 4}\n")

    _, output = run("brand", "show", "--json")

    radius = json.loads(output)["settings"]["radius"]["value"]
    assert (radius["control"], radius["button"], radius["field"]) == (4, 4, 4)

    apply(project, "radius: {button: pill}\n")
    _, output = run("brand", "show", "--json")

    radius = json.loads(output)["settings"]["radius"]["value"]
    assert (radius["control"], radius["button"], radius["field"]) == (4, "pill", 4)


def test_a_changed_font_file_selects_the_brand_check() -> None:
    assert is_brand_input(Path("brand/fonts/acme-sans-regular.woff2"))
    assert not is_brand_input(Path("brand/fonts/notes.txt"))


HOUSE_STYLE = """\
fonts:
  display: {family: Acme Sans, files: brand/fonts/acme-sans-*.woff2, fallback: serif}
radius: {button: pill, field: pill}
shadow: {card: tinted}
components:
  rail: {style: dark, active: pill, items: large, logo_height: 14}
  strip: {style: gradient}
  section_titles: {numbered: true, number_font: display, number_style: italic}
  kpi_tiles: {change: inline, label: dotted}
  charts: {line: bold, tooltip: dark}
  sign_in:
    eyebrow: Acme Metrics
    headline: "Numbers you trust.\\nIn one place."
    line: For every team.
"""


def test_a_house_style_with_every_new_component_key_passes(project: Path) -> None:
    apply(project, HOUSE_STYLE)

    brand = load_project(project).stack.brand
    assert brand["components"]["sign_in"]["headline"] == (
        "Numbers you trust.\nIn one place."
    )
    assert brand["components"]["rail"]["logo_height"] == 14
    assert brand["components"]["charts"]["tooltip"] == "dark"


def test_sign_in_text_is_counted_in_characters_as_the_api_counts_it(
    project: Path,
) -> None:
    # Forty emoji are forty characters, though eighty UTF-16 units: the api's
    # brand.json reader (apps/api/src/brand/load.ts) takes the same eyebrow.
    emoji = "\\U0001F4C8"
    apply(project, f'components: {{sign_in: {{eyebrow: "{emoji * 40}"}}}}\n')
    eyebrow = load_project(project).stack.brand["components"]["sign_in"]["eyebrow"]
    assert eyebrow == "\U0001f4c8" * 40

    first = refused(project, f'components: {{sign_in: {{eyebrow: "{emoji * 41}"}}}}\n')
    assert (first["code"], first["field"]) == (
        "sign_in_line_length",
        "brand.components.sign_in.eyebrow",
    )


def test_section_numbers_in_previous_are_held_to_text_contrast(
    project: Path,
) -> None:
    previous = resolve("bottle")["light"]["previous"]
    page = resolve("bottle")["light"]["page"]
    numbered = "components: {section_titles: {number_colour: previous}}\n"

    result = apply(project, numbered, "--dry-run")
    measured = [
        check
        for check in result["checks"]
        if "section_titles.number_colour" in check["field"]
    ]

    assert measured, result["checks"]
    passes = contrast(previous, page) >= 4.5
    assert result["ok"] is all(check["passed"] for check in measured) or passes


def test_a_weak_previous_refuses_section_numbers_with_a_colour_that_passes() -> None:
    from metrics_book.brand.check import check_brand

    palette = {mode: dict(c) for mode, c in resolve("bottle").items()}
    palette["light"]["previous"] = "#a3609a"
    settings = {"components": {"section_titles": {"number_colour": "previous"}}}

    failed = [c for c in check_brand(settings, {}, palette) if not c.passed]

    assert [c.refusal().code for c in failed] == ["brand.contrast"] * len(failed)
    assert failed and failed[0].refusal().field.startswith("light.previous")
    suggestion = str(failed[0].refusal().suggestion)
    assert contrast(suggestion, palette["light"]["page"]) >= 4.5


def test_the_gradient_roles_default_to_the_accent_a_palette_ends_with(
    tmp_path: Path,
) -> None:
    (tmp_path / "palettes").mkdir()
    (tmp_path / "palettes/own.yml").write_text(
        "extends: bottle\nlight: {accent: '#0b6e4f', gradient-end: '#a8cf45'}\n"
    )

    palette = resolve("own", tmp_path)

    assert palette["light"]["gradient-start"] == "#0b6e4f"
    assert palette["light"]["gradient-end"] == "#a8cf45"
    assert palette["dark"]["gradient-start"] == resolve("bottle")["dark"]["accent"]


def test_the_panel_eyebrow_is_held_to_text_contrast_on_the_dark_surface() -> None:
    from metrics_book.brand.check import check_brand

    palette = {mode: dict(c) for mode, c in resolve("bottle").items()}
    palette["dark"]["accent"] = palette["dark"]["surface"]
    eyebrow = {"components": {"sign_in": {"eyebrow": "Acme"}}}

    failed = [c.refusal() for c in check_brand(eyebrow, {}, palette) if not c.passed]
    # A panel with a headline only has no eyebrow to measure.
    headline = {"components": {"sign_in": {"headline": "Acme"}}}

    assert [(r.code, r.field) for r in failed] == [
        ("brand.contrast", "dark.accent (brand.components.sign_in.eyebrow)")
    ]
    assert not [c for c in check_brand(headline, {}, palette) if not c.passed]


@pytest.mark.parametrize(
    ("components", "drawn"),
    [
        ({}, ("light",)),
        ({"rail": {"style": "light"}}, ("light",)),
        ({"rail": {"style": "dark"}}, ("light", "dark")),
        # The sign-in brand panel is drawn in the dark roles whatever the rail.
        ({"sign_in": {"headline": "Numbers you trust."}}, ("light", "dark")),
        ({"sign_in": {"eyebrow": "Acme Metrics"}}, ("light", "dark")),
        ({"sign_in": {"line": "One set of numbers"}}, ("light", "dark")),
        ({"sign_in": {"image": "brand/sign-in.jpg"}}, ("light", "dark")),
        (
            {"rail": {"style": "light"}, "sign_in": {"headline": "Numbers you trust."}},
            ("light", "dark"),
        ),
        # A focal point alone, or empty texts, draw no panel.
        ({"sign_in": {"position": "top"}}, ("light",)),
        ({"sign_in": {"headline": "", "line": ""}}, ("light",)),
    ],
)
def test_drawn_modes_under_light_only(
    components: dict[str, object], drawn: tuple[str, ...]
) -> None:
    assert drawn_modes({"modes": ["light"], "components": components}) == drawn


def test_drawn_modes_are_the_offered_ones_when_dark_is_offered() -> None:
    panel = {"sign_in": {"headline": "Numbers you trust."}, "rail": {"style": "dark"}}
    assert drawn_modes({"modes": ["dark"], "components": panel}) == ("dark",)
    assert drawn_modes({"components": panel}) == ("light", "dark")


# The tokens a choice may add: the kit and the app read each with today's drawing
# as its fallback, so a look that makes no choice must add none of them.
CHOICE_TOKENS = {name for found in CHOSEN.values() for name in found}
DEFAULT_CHOICES: dict[str, object] = {
    "fonts": {"headings": "regular"},
    "components": {
        "kpi_tiles": {"text": "regular"},
        "segmented": {"selected": "soft"},
        "section_titles": {"rule": True},
        "table": {"style": "lines"},
    },
}


@pytest.mark.parametrize("settings", [{}, DEFAULT_CHOICES])
def test_a_look_that_keeps_the_defaults_adds_no_choice_token(
    settings: dict[str, object],
) -> None:
    by_mode = tokens(settings)

    for names in by_mode.values():
        assert not (CHOICE_TOKENS | {"label-tracking-kpi"}) & set(names)


@pytest.mark.parametrize(
    ("settings", "added"),
    [
        (
            {"fonts": {"headings": "large"}},
            {
                "type-page": "34px",
                "type-section": "19px",
                "leading-section": "26px",
                "weight-heading": "500",
            },
        ),
        ({"components": {"kpi_tiles": {"text": "bold"}}}, {"weight-kpi": "600"}),
        (
            {"components": {"segmented": {"selected": "filled"}}},
            {
                "selected-ground": "var(--mb-accent)",
                "selected-ink": "var(--mb-accent-ink)",
            },
        ),
        ({"components": {"section_titles": {"rule": False}}}, {"section-rule": "0px"}),
        (
            {"components": {"table": {"style": "card"}}},
            {
                "radius-table": "var(--mb-radius-card)",
                "shadow-table": "var(--mb-shadow-card)",
                "table-head": "var(--mb-sunken)",
                "table-row": "44px",
                "table-ink": "var(--mb-ink)",
                "table-weight": "600",
                "table-label": "400",
            },
        ),
    ],
)
def test_each_choice_adds_its_own_tokens_and_no_other(
    settings: dict[str, object], added: dict[str, str]
) -> None:
    look = tokens(settings)["light"]

    assert {name: look[name] for name in CHOICE_TOKENS & set(look)} == added


@pytest.mark.parametrize(
    ("case", "kpi_case", "tracking"),
    [("upper", "none", "0em"), ("upper", None, None), ("none", "none", None)],
)
def test_a_sentence_case_kpi_label_beside_capitals_is_not_spaced(
    case: str, kpi_case: str | None, tracking: str | None
) -> None:
    labels: dict[str, object] = {"case": case, "tracking": 0.06}
    if kpi_case is not None:
        labels["kpi_case"] = kpi_case

    look = tokens({"fonts": {"labels": labels}})["light"]

    assert look.get("label-tracking-kpi") == tracking
    assert look["label-tracking"] == "0.06em"
