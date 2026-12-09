"""mb brand theme: a light and dark theme from one or two brand colours, by Material
3's tone table in OKLCH, checked by the palette rules in both modes."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from brand_support import make_project, run

from metrics_book.brand.theme import TONES, derive, tone_of
from metrics_book.palettes.colour import contrast, oklch
from metrics_book.palettes.resolve import resolve
from metrics_book.palettes.rules import check
from metrics_book.palettes.status import trio


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = make_project(tmp_path / "acme")
    monkeypatch.chdir(root)
    return root


def document(*arguments: str) -> tuple[int, dict[str, Any]]:
    code, output = run(*arguments, "--json")
    return code, json.loads(output)


# The screenshot's case: a pale brand colour that cannot carry white text, a
# navy, a saturated orange, a red, a yellow, and a grey.
BRANDS = ("#7bbfba", "#0b2545", "#ff6a00", "#e11d48", "#facc15", "#777777")


@pytest.mark.parametrize("primary", BRANDS)
def test_every_brand_colour_gives_a_theme_that_passes_every_rule(
    primary: str,
) -> None:
    roles, _ = derive(primary, None, None)
    base = resolve("bottle")

    assert check({mode: {**base[mode], **roles[mode]} for mode in roles}) == []


def test_a_theme_is_written_whole_and_named_in_stack_yml(project: Path) -> None:
    code, result = document("brand", "theme", "#7bbfba")

    palette = yaml.safe_load((project / "palettes/acme.yml").read_text())
    resolved = resolve("acme", project)
    theme = result["theme"]
    assert code == 0
    assert result["changed"] == ["stack.yml", "palettes/acme.yml"]
    assert "palette: acme\n" in (project / "stack.yml").read_text()
    assert palette["extends"] == "bottle"
    assert len(palette["light"]["seq"]) == len(palette["dark"]["seq"]) == 7
    assert check(resolved) == []
    assert theme["method"] == "material-3-tonal"
    # Too pale for white text in light mode: its tone 40 there, itself in dark.
    assert theme["accent"]["light"]["as_given"] is False
    assert theme["accent"]["light"]["tone"] == pytest.approx(40, abs=1)
    assert theme["accent"]["dark"] == {
        "colour": "#7bbfba",
        "tone": pytest.approx(72.9, abs=0.1),
        "as_given": True,
    }
    assert theme["contrast"]["dark"]["accent-ink on accent"] >= 4.5
    assert theme["contrast"]["light"]["ink-muted on page"] >= 4.5


def test_a_dark_brand_colour_is_the_light_accent_as_it_is(project: Path) -> None:
    code, result = document("brand", "theme", "#0b2545")

    assert code == 0
    assert result["theme"]["accent"]["light"]["colour"] == "#0b2545"
    assert resolve("acme", project)["light"]["accent-ink"] == "#ffffff"


def test_a_navy_neutral_tints_the_greys_but_never_paints_the_dark_page(
    project: Path,
) -> None:
    code, result = document("brand", "theme", "#7bbfba", "--neutral", "#0b2545")

    page = resolve("acme", project)["dark"]["page"]
    _, chroma, _ = oklch(page)
    assert code == 0
    assert result["theme"]["neutral"]["capped"] is True
    assert chroma <= 0.02
    assert tone_of(page) == pytest.approx(6, abs=0.5)


def test_dry_run_shows_the_diff_and_writes_nothing(project: Path) -> None:
    before = (project / "stack.yml").read_text()
    code, result = document("brand", "theme", "#0b6e4f", "--dry-run")

    assert code == 0
    assert "palettes/acme.yml" in result["diff"]
    assert not (project / "palettes/acme.yml").exists()
    assert (project / "stack.yml").read_text() == before


def test_a_given_dark_accent_that_fails_is_refused_with_one_that_passes(
    project: Path,
) -> None:
    code, result = document("brand", "theme", "#0b6e4f", "--dark", "#1b3a2f")

    refusal = result["refusals"][0]
    assert code == 1
    assert refusal["field"] == "--dark"
    assert refusal["value"] == "#1b3a2f"
    assert not (project / "palettes/acme.yml").exists()
    again, _ = document("brand", "theme", "#0b6e4f", "--dark", refusal["suggestion"])
    assert again == 0


def test_a_colour_that_is_not_hex_is_refused_with_the_format(project: Path) -> None:
    code, result = document("brand", "theme", "teal")

    assert code == 1
    assert result["refusals"][0]["code"] == "accent_format"
    assert result["refusals"][0]["field"] == "primary"


def test_a_theme_whose_input_is_under_3_to_1_refuses_with_a_passing_colour(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A dark input this faint breaks the kit's 3:1 for a control's edge.
    monkeypatch.setitem(TONES["dark"], "input", ("variant", 22))
    before = (project / "stack.yml").read_text()

    code, result = document("brand", "theme", "#0b2545")

    assert code == 1
    assert result["changed"] == []
    [refusal] = result["refusals"]
    assert (refusal["code"], refusal["field"], refusal["rule"]) == (
        "palette.contrast.input",
        "dark.input",
        ">= 3:1 on surface",
    )
    assert refusal["value"] < 3
    assert refusal["suggestion"].startswith("#")
    assert (project / "stack.yml").read_text() == before
    assert not (project / "palettes/acme.yml").exists()


def test_a_theme_keeps_the_gradient_ends_the_project_named(project: Path) -> None:
    # The gradient is brand decoration (the strip, the sign-in panel's glows):
    # the theme derives no gradient, so writing the file again keeps it.
    assert document("brand", "theme", "#7bbfba")[0] == 0
    path = project / "palettes/acme.yml"
    palette = yaml.safe_load(path.read_text())
    palette["light"]["gradient-start"] = "#a3609a"
    palette["dark"]["gradient-end"] = "#a8cf45"
    path.write_text(yaml.safe_dump(palette))

    code, _ = document("brand", "theme", "#0b2545")

    again = yaml.safe_load(path.read_text())
    assert code == 0
    assert again["light"]["gradient-start"] == "#a3609a"
    assert again["dark"]["gradient-end"] == "#a8cf45"
    assert "gradient-end" not in again["light"]
    assert resolve("acme", project)["light"]["gradient-end"] == again["light"]["accent"]


@pytest.mark.parametrize(
    "component",
    # A dark rail, or the sign-in brand panel, which is drawn in the dark roles.
    ["rail:\n      style: dark\n", "sign_in:\n      headline: Numbers you trust.\n"],
)
def test_a_theme_under_light_only_with_a_dark_rail_derives_and_checks_dark_too(
    project: Path, monkeypatch: pytest.MonkeyPatch, component: str
) -> None:
    (project / "stack.yml").write_text(
        (project / "stack.yml").read_text()
        + "brand:\n  modes: [light]\n  components:\n    "
        + component
    )
    tone = TONES["dark"]["input"]
    monkeypatch.setitem(TONES["dark"], "input", ("variant", 22))

    code, result = document("brand", "theme", "#0b2545", "--dry-run")

    assert code == 1
    assert "dark.input" in {r["field"] for r in result["refusals"]}
    monkeypatch.setitem(TONES["dark"], "input", tone)
    code, result = document("brand", "theme", "#0b2545", "--dry-run")
    assert code == 0
    assert set(result["theme"]["contrast"]) >= {"light", "dark"}
    code, _ = document("brand", "theme", "#0b2545")
    assert code == 0
    assert "dark" in yaml.safe_load((project / "palettes/acme.yml").read_text())


# Two invented warm brands: a terracotta on a cream neutral, and a rust on sand.
WARM = (("#c0583a", "#f3e9d8"), ("#a8501e", "#e9dcc3"))
STATUS = ("better", "warning", "worse")


@pytest.mark.parametrize(("primary", "neutral"), WARM)
def test_a_warm_brand_derives_its_own_status_trio_as_one_family(
    primary: str, neutral: str
) -> None:
    roles, _ = derive(primary, neutral, None)

    for mode, colours in roles.items():
        surface = colours["surface"]
        assert {role: colours[role] for role in trio(mode, surface)} == trio(
            mode, surface
        )
        for roles_of in (STATUS, tuple(f"{role}-soft" for role in STATUS)):
            points = [oklch(colours[role]) for role in roles_of]
            assert max(p[0] for p in points) - min(p[0] for p in points) <= 0.02
            assert max(p[1] for p in points) - min(p[1] for p in points) <= 0.02
        for role in STATUS:
            assert contrast(colours[role], colours[f"{role}-soft"]) >= 4.5
            assert contrast(colours[role], surface) >= 4.5
    base = resolve("bottle")
    assert check({mode: {**base[mode], **roles[mode]} for mode in roles}) == []


def test_a_theme_leaves_the_status_roles_to_the_resolver(project: Path) -> None:
    code, result = document("brand", "theme", "#c0583a", "--neutral", "#f3e9d8")
    assert code == 0

    written = yaml.safe_load((project / "palettes/acme.yml").read_text())
    resolved = resolve("acme", project)
    for mode in ("light", "dark"):
        assert not set(written[mode]) & {
            *STATUS,
            *(f"{role}-soft" for role in STATUS),
        }
        surface = resolved[mode]["surface"]
        assert {role: resolved[mode][role] for role in trio(mode, surface)} == trio(
            mode, surface
        )
        reported = result["theme"]["contrast"][mode]
        for role in STATUS:
            assert reported[f"{role} on surface"] >= 4.5


def test_a_theme_reports_the_status_colour_a_base_palette_sets(project: Path) -> None:
    (project / "palettes").mkdir(exist_ok=True)
    (project / "palettes/house.yml").write_text(
        yaml.safe_dump(
            {
                "extends": "bottle",
                "light": {"worse": "#8a1c1c"},
                "dark": {"worse": "#f08a8a"},
            }
        )
    )
    stack = project / "stack.yml"
    stack.write_text(stack.read_text() + "palette: house\n")

    code, result = document("brand", "theme", "#c0583a", "--neutral", "#f3e9d8")

    assert code == 0, result
    resolved = resolve("acme", project)
    for mode, worse in (("light", "#8a1c1c"), ("dark", "#f08a8a")):
        assert resolved[mode]["worse"] == worse
        reported = result["theme"]["contrast"][mode]["worse on surface"]
        assert reported == int(contrast(worse, resolved[mode]["surface"]) * 100) / 100
