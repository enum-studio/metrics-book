"""The look's `material` (design kit, K10): the setting, the glass ground's opacity
computed per palette and mode, the warning when a palette draws solid glass, and the
tokens that reach the app through look.css alone."""

import json
import math
import re
from pathlib import Path

import pytest
import testkit
from brand_support import run

from metrics_book.brand import tokens as kit
from metrics_book.brand.look import check_look, with_defaults
from metrics_book.brand.look_css import stylesheet
from metrics_book.brand.material import (
    LEGIBLE,
    STEPS,
    material,
    opacities,
    tokens,
    warnings,
)
from metrics_book.output import codes
from metrics_book.palettes.colour import contrast, oklch, over
from metrics_book.palettes.resolve import CORE, resolve

PALETTES = sorted(path.stem for path in CORE.glob("*.yml"))
# The opacity each core palette's glass keeps, light and dark: the lowest step at
# which ink-muted holds 4.5:1 over every role behind it. A palette change that moves
# one is seen here, and in the pull request that makes it.
CHOSEN = {
    "bottle": {"light": 88, "dark": 88},
    "fjord": {"light": 88, "dark": 88},
    "graphite": {"light": 88, "dark": 88},
    "harbor": {"light": 88, "dark": 88},
    "iris": {"light": 88, "dark": 88},
}
# Written out here, apart from the module: what can sit behind the glass as a large
# area of one colour (K10), never ink, whose thin strokes the blur averages away,
# and the role the glass is mixed from in each mode.
BEHIND = (
    "page",
    "surface",
    "sunken",
    "accent",
    *(f"cat-{n}" for n in range(1, 9)),
    "current",
    "previous",
    "plan",
)
GROUND = {"light": "surface", "dark": "surface-raised"}
GROUNDS = ("page", "surface", "sunken", "surface-raised")
# A made-up light palette for every step, so each one is exercised.
AT_STEP = {72: "#404040", 80: "#505050", 88: "#5e5e5e", 100: "#707070"}


def made_up(mode: str, ink_muted: str) -> dict[str, dict[str, str]]:
    """A palette of one mode: every ground one grey, the accent at the far end of
    the scale and so the role that forces the glass up, and the ink-muted given."""
    light = mode == "light"
    grey, raised, accent = (
        ("#ffffff", "#ffffff", "#000000")
        if light
        else ("#202020", "#2c2c2c", "#ffffff")
    )
    colours = {role: grey for role in (*BEHIND, *GROUNDS)}
    colours.update({"surface-raised": raised, "accent": accent, "ink-muted": ink_muted})
    colours["ink"] = "#000000" if light else "#ffffff"
    return {mode: colours}


def least(colours: dict[str, str], mode: str, percent: int) -> float:
    """ink-muted's least contrast on the glass over every role, worked out here
    from the palette core's own blend and contrast, apart from the module."""
    page = over(colours["page"], "#ffffff")
    ground = over(colours[GROUND[mode]], page)
    alpha = f"{math.floor(percent * 255 / 100):02x}"
    ratios = []
    for role in BEHIND:
        mixed = over(ground + alpha, over(colours[role], page))
        ratios.append(contrast(over(colours["ink-muted"], mixed), mixed))
    return min(ratios)


def assert_lowest_legible_step(
    colours: dict[str, str], mode: str, percent: int, forced_by: str | None
) -> None:
    assert percent in STEPS
    if percent < STEPS[-1]:
        assert least(colours, mode, percent) >= LEGIBLE
    # Every step below it fails, over the role it names.
    for step in STEPS[: STEPS.index(percent)]:
        assert least(colours, mode, step) < LEGIBLE
    if percent > STEPS[0]:
        assert forced_by in BEHIND


def test_every_core_palette_has_its_recorded_opacity() -> None:
    assert sorted(CHOSEN) == PALETTES
    for name in PALETTES:
        found = opacities(resolve(name))
        assert {mode: each.percent for mode, each in found.items()} == CHOSEN[name]


@pytest.mark.parametrize("name", PALETTES)
@pytest.mark.parametrize("mode", ["light", "dark"])
def test_the_opacity_is_the_lowest_step_that_keeps_ink_muted_legible(
    name: str, mode: str
) -> None:
    colours = dict(resolve(name)[mode])
    chosen = opacities({mode: colours})[mode]

    assert_lowest_legible_step(colours, mode, chosen.percent, chosen.forced_by)


@pytest.mark.parametrize(("step", "ink_muted"), sorted(AT_STEP.items()))
def test_a_made_up_palette_lands_on_each_step(step: int, ink_muted: str) -> None:
    palette = made_up("light", ink_muted)

    chosen = opacities(palette)["light"]

    assert chosen.percent == step
    assert chosen.forced_by == (None if step == STEPS[0] else "accent")
    assert_lowest_legible_step(palette["light"], "light", step, chosen.forced_by)


@pytest.mark.parametrize("ink", ["#000000", "#ffffff"])
def test_ink_never_counts_as_behind_the_glass(ink: str) -> None:
    # Text is thin strokes the blur averages away, never a large area of one
    # colour, so no ink moves the glass.
    palette = made_up("light", AT_STEP[72])
    palette["light"]["ink"] = ink

    assert opacities(palette)["light"].percent == 72


@pytest.mark.parametrize(
    ("mode", "ink_muted"), [("light", AT_STEP[100]), ("dark", "#8a8a8a")]
)
def test_a_palette_that_needs_full_opacity_warns_with_an_ink_muted_that_passes(
    mode: str, ink_muted: str
) -> None:
    palette = made_up(mode, ink_muted)
    assert opacities(palette)[mode].percent == STEPS[-1]

    found = list(warnings({"material": "glass"}, palette))

    assert [f.refusal.code for f in found] == [codes.BRAND_MATERIAL_OPAQUE]
    assert found[0].warning
    refusal = found[0].refusal
    assert refusal.field == f"{mode}.ink-muted"
    # The measured value: the contrast at the last translucent step, over the role
    # that forced it.
    measured = math.floor(least(palette[mode], mode, STEPS[-2]) * 100) / 100
    assert refusal.value == measured
    assert measured < LEGIBLE
    assert "accent" in refusal.rule
    assert "4.5:1" in refusal.rule
    # The suggestion is a colour; applied, the glass is translucent again.
    suggested = str(refusal.suggestion)
    assert re.fullmatch(r"#[0-9a-f]{6}", suggested)
    fixed = {mode: {**palette[mode], "ink-muted": suggested}}
    assert opacities(fixed)[mode].percent < STEPS[-1]
    assert least(fixed[mode], mode, STEPS[-2]) >= LEGIBLE
    assert list(warnings({"material": "glass"}, fixed)) == []
    # Darker on a light ground, lighter on a dark one.
    before, after = oklch(ink_muted)[0], oklch(suggested)[0]
    assert after < before if mode == "light" else after > before
    # Solid, or unset, says nothing: the glass is not drawn.
    assert list(warnings({}, palette)) == []
    assert list(warnings({"material": "solid"}, palette)) == []


@pytest.mark.parametrize("name", PALETTES)
def test_a_palette_whose_glass_stays_translucent_says_nothing(name: str) -> None:
    assert list(warnings({"material": "glass"}, resolve(name))) == []


def test_the_ground_mixes_the_role_and_never_names_a_colour() -> None:
    found = tokens(resolve("graphite"))

    assert found["material-ground"] == (
        "light-dark(color-mix(in srgb, var(--mb-surface) 88%, transparent), "
        "color-mix(in srgb, var(--mb-surface-raised) 88%, transparent))"
    )
    assert "#" not in found["material-ground"]
    assert found["material-blur"] == "blur(20px) saturate(1.6)"
    assert "var(--mb-border)" in found["material-edge"]


def test_a_project_with_one_mode_gets_that_modes_ground_alone() -> None:
    palette = resolve("graphite")

    found = tokens({"dark": palette["dark"]})

    assert found["material-ground"] == (
        "color-mix(in srgb, var(--mb-surface-raised) 88%, transparent)"
    )


def test_look_css_carries_the_glass_and_no_report_or_frame_does() -> None:
    settings = {"material": "glass"}
    palette = resolve("harbor")

    css = stylesheet(settings, {}, palette)
    block = kit.block("harbor", settings, ("light", "dark"))
    frame = kit.frame(settings, palette, {})

    assert re.search(r"^  --mb-material-ground: light-dark\(", css, re.M)
    assert "--mb-material-blur: blur(20px) saturate(1.6);" in css
    assert "--mb-material-edge: " in css
    # look.css stays :root and font faces only (threat model, brand files).
    preludes = [found.strip() for found in re.findall(r"([^{};]+)\{", css)]
    assert set(preludes) == {":root", "@font-face"}
    # Glass is never content (K10): neither a report nor a custom block carries it.
    assert "material" not in block
    assert "material" not in json.dumps(frame)


@pytest.mark.parametrize("value", ["glass", "solid"])
def test_both_values_pass(value: str) -> None:
    assert all(check.passed for check in check_look({"material": value}, {}))
    assert material({"material": value}) == value


def test_unset_is_solid() -> None:
    assert material({}) == "solid"


def test_a_null_setting_is_unset() -> None:
    # A null that never passed load_project, such as settings built by hand, takes
    # the default, so brand.json never carries a null the SPA cannot load.
    assert with_defaults({"material": None})["material"] == "solid"
    assert material({"material": None}) == "solid"
    assert with_defaults({"density": None})["density"] == "comfortable"


@pytest.mark.parametrize("value", ["frosted", "Glass", 1, True, ["glass"], {}])
def test_any_other_value_is_refused_with_the_values_that_pass(value: object) -> None:
    failed = [c for c in check_look({"material": value}, {}) if not c.passed]

    assert [(c.code, c.field) for c in failed] == [
        (codes.BRAND_MATERIAL, "brand.material")
    ]
    assert failed[0].rule == "one of: solid, glass"
    assert failed[0].suggestion in ("solid", "glass")
    assert material({"material": value}) == "solid"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = testkit.project(tmp_path / "acme")
    monkeypatch.chdir(root)
    return root


def test_brand_show_and_check_name_the_material_and_its_opacity(
    project: Path,
) -> None:
    (project / "look.yml").write_text("material: glass\n")
    code, output = run("brand", "apply", "look.yml", "--json")
    assert code == 0, output

    _, shown = run("brand", "show", "--json")
    details = json.loads(shown)
    assert details["settings"]["material"] == {"value": "glass", "source": "project"}
    assert set(details["material"]) == {"light", "dark"}
    for found in details["material"].values():
        assert found["percent"] in STEPS
        assert found["contrast"] >= LEGIBLE

    code, checked = run("brand", "check", "--json")
    assert code == 0, checked
    warned = json.loads(checked)["warnings"]
    opaque = [w for w in warned if w["code"] == codes.BRAND_MATERIAL_OPAQUE]
    dark = details["material"]["dark"]["percent"] == STEPS[-1]
    assert bool(opaque) == dark


def test_a_value_the_check_refuses_never_reaches_stack_yml(project: Path) -> None:
    before = (project / "stack.yml").read_text()
    (project / "look.yml").write_text("material: frosted\n")

    code, output = run("brand", "apply", "look.yml", "--json")

    refusal = json.loads(output)["refusals"][0]
    assert code == 1
    assert (refusal["code"], refusal["value"]) == ("brand.material", "frosted")
    assert refusal["suggestion"] in ("solid", "glass")
    assert (project / "stack.yml").read_text() == before


def test_the_opaque_warning_names_the_palette_file_where_ink_muted_lives(
    project: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from metrics_book.brand import __main__ as brand_check
    from metrics_book.palettes.resolve import resolve_project

    found = list(warnings({"material": "glass"}, made_up("dark", "#8a8a8a")))
    monkeypatch.setattr(brand_check, "material_warnings", lambda *_: iter(found))

    assert brand_check.main([str(project / "stack.yml")]) == 0
    (line,) = [json.loads(x) for x in capsys.readouterr().out.splitlines()]
    assert line["code"] == codes.BRAND_MATERIAL_OPAQUE
    assert line["field"] == "dark.ink-muted"
    name = resolve_project(project)[0]
    # The project's own palette file, or the one it writes that extends the core's.
    assert line["file"] == f"palettes/{name}.yml"
