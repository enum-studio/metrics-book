"""The look's `material` (design kit, K10): the setting, the glass ground's opacity
computed per palette and mode, the warning when a palette draws solid glass, and the
tokens that reach the app through look.css alone."""

import json
import math
import re
from pathlib import Path

import pytest
from brand_support import STACK, make_project, run

from metrics_book.brand import tokens as kit
from metrics_book.brand.look import check_look
from metrics_book.brand.look_css import stylesheet
from metrics_book.brand.material import (
    BEHIND,
    GROUND,
    LEGIBLE,
    STEPS,
    material,
    opacities,
    tokens,
    warnings,
)
from metrics_book.output import codes
from metrics_book.palettes.colour import contrast, over
from metrics_book.palettes.resolve import CORE, resolve

PALETTES = sorted(path.stem for path in CORE.glob("*.yml"))
# The opacity each core palette's glass keeps, light and dark: the lowest step at
# which ink-muted holds 4.5:1 over every role behind it. A palette change that moves
# one is seen here, and in the pull request that makes it.
CHOSEN = {
    "bottle": {"light": 88, "dark": 100},
    "fjord": {"light": 88, "dark": 100},
    "graphite": {"light": 88, "dark": 88},
    "harbor": {"light": 88, "dark": 100},
    "iris": {"light": 88, "dark": 88},
}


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

    assert chosen.percent in STEPS
    if chosen.percent < STEPS[-1]:
        assert least(colours, mode, chosen.percent) >= LEGIBLE
    # Every step below it fails, over the role it names.
    for step in STEPS[: STEPS.index(chosen.percent)]:
        assert least(colours, mode, step) < LEGIBLE
    if chosen.percent > STEPS[0]:
        assert chosen.forced_by in BEHIND


def test_a_palette_that_needs_full_opacity_warns_with_the_role_that_forced_it() -> None:
    palette = resolve("harbor")

    found = list(warnings({"material": "glass"}, palette))

    assert [f.refusal.code for f in found] == [codes.BRAND_MATERIAL_OPAQUE]
    refusal = found[0].refusal
    assert found[0].warning
    assert refusal.field == "dark.ink"
    assert refusal.value == 100
    assert "4.5:1" in refusal.rule
    assert refusal.suggestion
    # Solid, or unset, says nothing: the glass is not drawn.
    assert list(warnings({}, palette)) == []
    assert list(warnings({"material": "solid"}, palette)) == []


def test_a_palette_whose_glass_stays_translucent_says_nothing() -> None:
    assert list(warnings({"material": "glass"}, resolve("iris"))) == []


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
    frame = kit.frame(settings, palette)

    assert re.search(r"^  --mb-material-ground: light-dark\(", css, re.M)
    assert "--mb-material-blur: blur(20px) saturate(1.6);" in css
    assert "--mb-material-edge: " in css
    # look.css stays :root only (threat model, brand files).
    assert re.findall(r"^\S[^{]*\{", css, re.M) == [":root {"]
    # Glass is never content (K10): neither a report nor a custom block carries it.
    assert "material" not in block
    assert "material" not in json.dumps(frame)


@pytest.mark.parametrize("value", ["glass", "solid"])
def test_both_values_pass(value: str) -> None:
    assert all(check.passed for check in check_look({"material": value}, {}))
    assert material({"material": value}) == value


def test_unset_is_solid() -> None:
    assert material({}) == "solid"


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
    root = make_project(tmp_path / "acme", stack=STACK)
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
