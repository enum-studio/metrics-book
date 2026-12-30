"""components.rail.style: brand by default, resolved to the light or dark the app knows,
and light again where the brand's own files or palette cannot carry it."""

import json
from pathlib import Path
from typing import Any

import pytest
from brand_support import STACK, make_project, run, svg

from metrics_book.brand import check
from metrics_book.brand.__main__ import main as brand_main
from metrics_book.brand.contrast import opaque_pixels
from metrics_book.brand.edit import Brand, load, rail
from metrics_book.dev.brand_image import stage_brand
from metrics_book.output import codes
from metrics_book.palettes.colour import oklch
from metrics_book.palettes.resolve import CORE

WHITE_LOGO = svg(30, 10, '<rect width="30" height="10" fill="#ffffff"/>')
DARK_LOGO = svg(30, 10, '<rect width="30" height="10" fill="#1a1d21"/>')
SIDEBAR = """\
  sidebar:
    surface: "{surface}"
    surface-raised: "{surface}"
    sunken: "{surface}"
    ink: "{ink}"
    ink-secondary: "{ink}"
    ink-muted: "{ink}"
    border: "{ink}"
    input: "{ink}"
    accent: "{ink}"
    accent-ink: "{surface}"
    accent-soft: "{surface}"
    nav-highlight: "{surface}"
    badge: "{ink}"
    badge-ink: "{surface}"
"""
NAVY = SIDEBAR.format(surface="#022634", ink="#f5f0ea")
PAPER = SIDEBAR.format(surface="#ffffff", ink="#111111")


def brand_of(
    tmp_path: Path,
    look: str = "",
    files: dict[str, bytes] | None = None,
    palette: str = "",
) -> Brand:
    root = make_project(tmp_path, files or {})
    text = STACK + ("palette: acme\n" if palette else "")
    (root / "stack.yml").write_text(text + (f"brand:\n{look}" if look else ""))
    if palette:
        (root / "palettes").mkdir()
        (root / "palettes/acme.yml").write_text(palette)
    return load(root)


def document(*arguments: str) -> dict[str, Any]:
    details = json.loads(run(*arguments, "--json")[1])
    return {**details, **details.get("details", {})}


def style(name: str) -> str:
    return f"  components: {{rail: {{style: {name}}}}}\n"


def test_a_project_that_sets_nothing_gets_the_brands_sidebar(tmp_path: Path) -> None:
    found = rail(brand_of(tmp_path))
    assert (found.asked, found.own, found.style) == ("brand", False, "dark")
    assert set(found.derived) == {"light", "dark"}
    assert found.tint is not None and found.problem is None


@pytest.mark.parametrize("name", ["light", "dark"])
def test_a_style_the_project_sets_means_what_it_did(tmp_path: Path, name: str) -> None:
    found = rail(brand_of(tmp_path, style(name)))
    assert (found.style, found.derived, found.tint) == (name, {}, None)


@pytest.mark.parametrize(("own", "drawn"), [(NAVY, "dark"), (PAPER, "light")])
def test_a_palettes_own_sidebar_is_kept(tmp_path: Path, own: str, drawn: str) -> None:
    palette = f"extends: bottle\nlight:\n{own}dark:\n{NAVY}"
    found = rail(brand_of(tmp_path, palette=palette))
    assert (found.style, found.derived) == (drawn, {})
    assert (found.tint is not None) == (drawn == "dark")


@pytest.mark.parametrize("modes", ["[light, dark]", "[light]", "[dark]"])
def test_every_choice_of_modes_can_have_it(tmp_path: Path, modes: str) -> None:
    found = rail(brand_of(tmp_path, f"  modes: {modes}\n"))
    assert found.style == "dark"
    assert (found.tint is None) == (modes == "[dark]")


UNREADABLE = {"logo.svg": DARK_LOGO}


def test_a_logo_that_would_vanish_keeps_the_sidebar_light_and_says_so(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # Light only, as with dark mode this logo is refused on dark cards already.
    brand = brand_of(tmp_path, "  modes: [light]\n", UNREADABLE)
    assert (rail(brand).style, rail(brand).tint) == ("light", None)

    assert brand_main([str(brand.root / "stack.yml")]) == 0
    found = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    (line,) = [each for each in found if each["code"].startswith("brand.rail")]
    assert line["severity"] == "warning"
    assert line["code"] == codes.BRAND_RAIL_LOGO
    assert line["file"] == "brand/logo.svg"
    assert "keeps the palette's own colours" in line["what"]
    assert "logo-dark.svg" in line["suggestion"]
    assert "style: light" in line["suggestion"]


def two_tone(mark: int) -> bytes:
    """An orange mark this wide of 100, and a near-black name beside it."""
    return svg(
        100,
        20,
        f'<rect width="{mark}" height="20" fill="#f28c28"/>'
        f'<rect x="{mark}" width="{100 - mark}" height="20" fill="#1a1d21"/>',
    )


def test_a_name_that_would_vanish_beside_a_mark_that_reads_is_seen(
    tmp_path: Path,
) -> None:
    """The median pixel of this logo is its orange, which reads."""
    found = rail(brand_of(tmp_path / "a", files={"logo.svg": two_tone(60)}))
    assert found.style == "light" and found.problem is not None
    assert found.problem.field == "brand/logo.svg"
    assert "nine tenths" in found.problem.rule
    # A detail of a twentieth is no name, and a dark file is drawn for a dark ground.
    detail = rail(brand_of(tmp_path / "b", files={"logo.svg": two_tone(95)}))
    assert detail.style == "dark"
    files = {"logo.svg": two_tone(60), "logo-dark.svg": two_tone(60)}
    assert rail(brand_of(tmp_path / "c", files=files)).style == "dark"


def test_a_file_is_drawn_once_for_every_ground(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    drawn: list[str] = []

    def counted(name: str, data: bytes) -> list[str]:
        drawn.append(name)
        return opaque_pixels(name, data)

    monkeypatch.setattr(check, "opaque_pixels", counted)
    rail(brand_of(tmp_path, files={"logo.svg": WHITE_LOGO}))
    assert drawn == ["logo.svg"]


def test_a_dark_variant_brings_the_brands_colour_back(tmp_path: Path) -> None:
    files = {**UNREADABLE, "logo-dark.svg": WHITE_LOGO}
    assert rail(brand_of(tmp_path, "  modes: [light]\n", files)).style == "dark"


def test_a_logo_is_measured_on_the_glow_too(tmp_path: Path) -> None:
    """It stands where the glow is strongest: 3.4:1 on the ground, 2.3:1 there."""
    grey = svg(30, 10, '<rect width="30" height="10" fill="#7e7e7e"/>')
    found = rail(brand_of(tmp_path, files={"logo.svg": grey}))
    assert found.style == "light" and found.problem is not None
    assert found.problem.field == "brand/logo.svg"


def test_a_palette_with_no_dark_roles_keeps_the_sidebar_light(tmp_path: Path) -> None:
    light = (CORE / "bottle.yml").read_text().split("\ndark:")[0] + "\n"
    brand = brand_of(tmp_path, "  modes: [light]\n", palette=light)
    found = rail(brand)
    assert found.style == "light"
    (warned,) = found.warnings()
    assert warned.code == codes.BRAND_RAIL_PALETTE
    assert found.refusals() == []


def test_a_palette_that_names_its_sidebar_is_not_told_to_draw_it_light(
    tmp_path: Path,
) -> None:
    """Under light it would have the same colours, and the logo would still vanish."""
    palette = f"extends: bottle\nlight:\n{NAVY}dark:\n{NAVY}"
    files = {"logo-dark.svg": DARK_LOGO}
    (warned,) = rail(brand_of(tmp_path, "", files, palette)).warnings()
    assert warned.code == codes.BRAND_RAIL_LOGO
    assert "keeps the palette's own colours" in warned.rule
    assert "light" not in str(warned.suggestion)


@pytest.mark.parametrize("modes", ["[light]", "[light, dark]"])
@pytest.mark.parametrize("base", ["bottle", "graphite", "iris"])
def test_the_current_item_never_takes_another_brands_colour(
    tmp_path: Path, modes: str, base: str
) -> None:
    """The palette sets light's accent alone, so dark's is the base palette's."""
    palette = f'extends: {base}\nlight:\n  accent: "#b45309"\n'
    found = rail(brand_of(tmp_path, f"  modes: {modes}\n", palette=palette))
    assert oklch(found.derived["light"]["selected"])[2] == pytest.approx(
        oklch("#b45309")[2], abs=0.05
    )


def test_a_dark_role_that_fails_a_rule_brings_that_rules_advice(tmp_path: Path) -> None:
    palette = 'extends: bottle\ndark:\n  ink-muted: "#303030"\n'
    (warned,) = rail(
        brand_of(tmp_path, "  modes: [light]\n", palette=palette)
    ).warnings()
    assert warned.code == codes.BRAND_RAIL_PALETTE
    assert "ink-muted" in str(warned.value)
    assert str(warned.suggestion).startswith("for dark.ink-muted: ")


@pytest.mark.parametrize(
    ("tile", "glyph", "copies"),
    [("#ffffff", "#1a1d21", True), ("#1f4a3a", "#ffffff", False)],
)
def test_a_copy_is_advised_only_where_it_would_pass(
    tmp_path: Path, tile: str, glyph: str, copies: bool
) -> None:
    mark = svg(
        20,
        20,
        f'<rect width="20" height="20" fill="{tile}"/>'
        f'<rect x="5" width="6" height="20" fill="{glyph}"/>',
    )
    light = "  modes: [light]\n"
    found = rail(brand_of(tmp_path / "a", light, {"mark.svg": mark}))
    assert found.problem is not None
    assert ("copy of this file" in str(found.problem.suggestion)) == copies
    copied = {"mark.svg": mark, "mark-dark.svg": mark}
    assert (rail(brand_of(tmp_path / "b", light, copied)).problem is None) == copies


def test_a_very_tall_logo_is_measured(tmp_path: Path) -> None:
    tall = svg(10, 400, '<rect width="10" height="400" fill="#ffffff"/>')
    assert rail(brand_of(tmp_path, files={"logo.svg": tall})).style == "dark"


def test_the_same_problem_is_refused_where_the_project_asks_for_brand(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    look = "  modes: [light]\n" + style("brand")
    brand = brand_of(tmp_path, look, UNREADABLE)
    assert rail(brand).warnings() == []
    assert brand_main([str(brand.root / "stack.yml")]) == 1
    assert codes.BRAND_RAIL_LOGO in capsys.readouterr().out


def test_the_commands_refuse_warn_and_show(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = brand_of(tmp_path, "  modes: [light]\n").root
    monkeypatch.chdir(root)
    shown = document("brand", "show")["rail"]
    assert (shown["value"], shown["source"], shown["drawn"], shown["why"]) == (
        "brand",
        "default",
        "dark",
        [],
    )
    assert set(shown["colours"]) == {"light", "dark"} and shown["ground"]

    (root / "own.svg").write_bytes(DARK_LOGO)
    (root / "look.yml").write_text("components: {rail: {style: brand}}\n")
    warned = document("brand", "logo", "own.svg")
    assert [w["code"] for w in warned["warnings"]] == [codes.BRAND_RAIL_LOGO]
    assert document("brand", "show")["rail"]["drawn"] == "light"
    checked = document("brand", "check")
    assert codes.BRAND_RAIL_LOGO in [w["code"] for w in checked["warnings"]]
    assert checked["refusals"] == []
    before = (root / "stack.yml").read_text()
    refused = document("brand", "apply", "look.yml")
    assert [r["code"] for r in refused["refusals"]] == [codes.BRAND_RAIL_LOGO]
    assert (root / "stack.yml").read_text() == before
    assert "drawn light" in run("brand", "show")[1]


@pytest.mark.parametrize(
    ("components", "codes_of"),
    [("{rail: {style: null}}", []), ("{rail: x}", [codes.STACK_INVALID])],
)
def test_a_rail_of_another_shape_is_the_default_or_refused(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    components: str,
    codes_of: list[str],
) -> None:
    root = brand_of(tmp_path).root
    monkeypatch.chdir(root)
    (root / "look.yml").write_text(f"components: {components}\n")
    found = document("brand", "apply", "look.yml")
    assert [refusal["code"] for refusal in found["refusals"]] == codes_of
    assert document("brand", "show")["rail"]["value"] == "brand"


@pytest.mark.parametrize(
    ("components", "asked", "drawn"),
    [
        ("rail: {style: dark}", "dark", "dark"),
        ("sign_in: {headline: Hello}", "brand", "light"),
    ],
)
def test_show_explains_a_dark_part_the_palette_has_no_roles_for(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    components: str,
    asked: str,
    drawn: str,
) -> None:
    light = (CORE / "bottle.yml").read_text().split("\ndark:")[0] + "\n"
    look = f"  modes: [light]\n  components: {{{components}}}\n"
    monkeypatch.chdir(brand_of(tmp_path, look, palette=light).root)
    status, _ = run("brand", "show")
    assert status == 0
    found = document("brand", "show")["rail"]
    assert (found["value"], found["drawn"]) == (asked, drawn)
    assert len(found["why"]) == 1 and "dark." in found["why"][0]


def test_the_build_writes_light_or_dark_and_the_logo_in_the_sidebars_white(
    tmp_path: Path,
) -> None:
    brand = brand_of(tmp_path)
    folder = stage_brand(brand.root)
    baked = json.loads((folder / "brand.json").read_text())
    assert baked["components"]["rail"]["style"] == "dark"
    css = (folder / "palette.css").read_text()
    ground = rail(brand).derived["light"]["surface"]
    assert f"--mb-surface: {ground};" in css
    logo = (folder / "logo-dark.svg").read_text()
    assert "#ffffff" in logo and ground in logo

    (brand.root / "stack.yml").write_text(STACK + "brand:\n" + style("light"))
    folder = stage_brand(brand.root)
    baked = json.loads((folder / "brand.json").read_text())
    assert baked["components"]["rail"]["style"] == "light"
    assert "sidebar" not in (folder / "palette.css").read_text()
    # A browser's tab shows the brand's tile, whatever the sidebar.
    icons = {name: (folder / name).read_bytes() for name in ("favicon.svg",)}
    (brand.root / "stack.yml").write_text(STACK)
    folder = stage_brand(brand.root)
    assert (folder / "favicon.svg").read_bytes() == icons["favicon.svg"]
