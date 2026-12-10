import math
import re
from pathlib import Path
from xml.etree import ElementTree

import pytest
import yaml

from metrics_book.assets import ASSETS
from metrics_book.palettes import Finding, Palette
from metrics_book.palettes.colour import contrast, oklch, over
from metrics_book.palettes.resolve import resolve
from metrics_book.palettes.rules import check, warnings, worst_adjacent
from metrics_book.palettes.status import ANCHOR, STATUSES, TRIO_ROLES, trio
from metrics_book.palettes.suggest import nearest_passing

# The reference validator's own example: Harbor's categorical colours.
LIGHT = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300"]
LIGHT += ["#6250d6", "#e34948"]
DARK = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300"]
DARK += ["#9085e9", "#e66767"]
CORE = ["bottle", "harbor", "fjord", "graphite", "iris"]


def changed(mode: str, **roles: str) -> dict[str, dict[str, str]]:
    palette = {name: dict(colours) for name, colours in resolve("harbor").items()}
    palette[mode].update({role.replace("_", "-"): hex for role, hex in roles.items()})
    return palette


@pytest.mark.parametrize(
    ("colours", "colour_blind", "normal"), [(LIGHT, 9.1, 19.6), (DARK, 8.4, 19.3)]
)
def test_the_port_gives_the_reference_validators_separations(
    colours: list[str], colour_blind: float, normal: float
) -> None:
    worst = min(worst_adjacent(colours, "protan"), worst_adjacent(colours, "deutan"))

    assert round(worst, 1) == colour_blind
    assert round(worst_adjacent(colours, None), 1) == normal


def test_contrast_is_the_wcag_ratio_and_alpha_is_mixed_over_what_is_behind() -> None:
    assert contrast("#000000", "#ffffff") == 21
    assert over("#00000080", "#ffffff") == "#7f7f7f"
    assert over("#123456", "#ffffff") == "#123456"


@pytest.mark.parametrize("name", ["bottle", "harbor", "fjord", "graphite", "iris"])
def test_the_core_palettes_pass_every_rule(name: str) -> None:
    assert check(resolve(name)) == []


@pytest.mark.parametrize("name", ["bottle", "harbor", "fjord", "graphite", "iris"])
def test_the_map_basemap_reads_in_every_core_palette(name: str) -> None:
    """The map takes water from `surface`, land `chart-axis`, borders `chart-text`."""
    for mode, colours in resolve(name).items():
        water = colours["surface"]
        land = over(colours["chart-axis"], water)
        border = over(colours["chart-text"], land)

        assert contrast(land, water) >= 1.3, (mode, contrast(land, water))
        assert contrast(border, land) >= 3, (mode, contrast(border, land))


def test_bottles_dark_comparison_uses_the_visible_control_grey() -> None:
    dark = resolve("bottle")["dark"]

    assert dark["previous"] == dark["input"]
    assert contrast(dark["previous"], dark["surface"]) >= 3


@pytest.mark.parametrize("name", ["bottle", "harbor", "fjord", "graphite", "iris"])
@pytest.mark.parametrize("mode", ["light", "dark"])
def test_every_core_warning_is_an_amber_that_reads_as_a_chip(
    name: str, mode: str
) -> None:
    colours = resolve(name)[mode]
    warning, soft = colours["warning"], colours["warning-soft"]
    chroma, hue = oklch(warning)[1], math.degrees(oklch(warning)[2])

    assert 55 <= hue <= 85
    assert chroma >= 0.06
    assert contrast(warning, soft) >= 4.5
    assert contrast(warning, colours["surface"]) >= 4.5
    assert contrast(warning, colours["page"]) >= 4.5


def test_bottle_matches_the_shared_theme_in_both_modes() -> None:
    source = (
        Path(__file__).resolve().parents[4] / "packages/tokens/tokens.css"
    ).read_text()
    light = source.split(":root {", 1)[1].split("}", 1)[0]
    dark = source.split(':root[data-theme="dark"] {', 1)[1].split("}", 1)[0]
    roles = {
        "page": "bg",
        "surface": "surface",
        "sunken": "raised",
        "border": "line",
        "input": "line-control",
        "ink": "ink",
        "ink-secondary": "ink-2",
        "ink-muted": "ink-3",
        "accent": "accent",
        "accent-ink": "on-accent",
        "accent-soft": "accent-soft",
        "nav-highlight": "accent-soft",
        "chart-text": "ink-3",
        "chart-grid": "line",
        "chart-axis": "line-strong",
    }
    palette = resolve("bottle")
    for mode, block in (("light", light), ("dark", dark)):
        tokens = dict(re.findall(r"--([\w-]+): (#[\da-f]{6});", block))
        assert {role: palette[mode][role] for role in roles} == {
            role: tokens[token] for role, token in roles.items()
        }
        # The status trio is derived from the shared amber, not tied role by role:
        # light keeps it exactly; dark lowers its chroma to what the red holds
        # (docs/design/palettes.md, The status trio).
        assert ANCHOR[mode] == tokens["load-warning"]
    assert palette["light"]["warning"] == ANCHOR["light"]


@pytest.mark.parametrize("name", CORE)
@pytest.mark.parametrize("mode", ["light", "dark"])
def test_every_core_palette_carries_the_derived_status_trio(
    name: str, mode: str
) -> None:
    colours = resolve(name)[mode]

    assert {role: colours[role] for role in TRIO_ROLES} == trio(
        mode, colours["surface"]
    )


@pytest.mark.parametrize("name", CORE)
@pytest.mark.parametrize("mode", ["light", "dark"])
def test_each_status_trio_is_one_family_that_reads(name: str, mode: str) -> None:
    colours = resolve(name)[mode]
    surface = colours["surface"]
    for roles in (STATUSES, tuple(f"{role}-soft" for role in STATUSES)):
        solid = [over(colours[role], surface) for role in roles]
        lightness = [oklch(colour)[0] for colour in solid]
        chroma = [oklch(colour)[1] for colour in solid]
        assert max(lightness) - min(lightness) <= 0.02, (roles, lightness)
        assert max(chroma) - min(chroma) <= 0.02, (roles, chroma)
    for role in STATUSES:
        text = colours[role]
        assert contrast(text, over(colours[f"{role}-soft"], surface)) >= 4.5
        assert contrast(text, surface) >= 4.5


def test_the_dark_trio_sits_at_lightness_078_so_the_red_reads_as_red() -> None:
    dark = trio("dark", "#191e22")

    assert [dark[role] for role in STATUSES] == ["#77ce8b", "#e0af4c", "#ff968a"]
    for role in STATUSES:
        assert oklch(dark[role])[0] == pytest.approx(0.78, abs=0.005)
        assert contrast(dark[role], "#191e22") >= 4.5
        assert contrast(dark[role], dark[f"{role}-soft"]) >= 4.5
    # Light stays on the amber's own lightness and exact hex.
    assert trio("light", "#ffffff")["warning"] == ANCHOR["light"]


def project_palette(root: Path, name: str, text: str) -> None:
    (root / "palettes").mkdir(exist_ok=True)
    (root / "palettes" / f"{name}.yml").write_text(text)


def test_a_hand_edited_status_colour_breaks_the_equality_and_the_family(
    tmp_path: Path,
) -> None:
    # A copy of the core file with one status colour changed by hand, resolved
    # through the real path.
    document = yaml.safe_load((ASSETS / "palettes/bottle.yml").read_text())
    document["light"]["worse"] = "#c4382f"
    project_palette(tmp_path, "edited", yaml.safe_dump(document))

    colours = resolve("edited", tmp_path)["light"]
    chroma = [oklch(colours[role])[1] for role in STATUSES]

    assert colours["worse"] == "#c4382f"
    assert {role: colours[role] for role in TRIO_ROLES} != trio(
        "light", colours["surface"]
    )
    assert max(chroma) - min(chroma) > 0.02


def test_the_core_palette_files_set_no_status_colour() -> None:
    for file in (ASSETS / "palettes").glob("*.yml"):
        document = yaml.safe_load(file.read_text())
        for mode in ("light", "dark"):
            assert not set(TRIO_ROLES) & set(document.get(mode, {})), file.name


@pytest.mark.parametrize(
    ("base", "surface", "dark_surface"),
    [
        ("bottle", "#f4f0e6", "#1a1b1f"),
        ("harbor", "#f0ebdf", "#15181d"),
        ("iris", "#eeeae0", "#161722"),
    ],
)
def test_a_project_palette_with_its_own_surface_gets_a_trio_that_passes(
    tmp_path: Path, base: str, surface: str, dark_surface: str
) -> None:
    project_palette(
        tmp_path,
        "paper",
        f'extends: {base}\nlight:\n  surface: "{surface}"\n'
        f'dark:\n  surface: "{dark_surface}"\n',
    )

    palette = resolve("paper", tmp_path)

    for mode, own in (("light", surface), ("dark", dark_surface)):
        assert {role: palette[mode][role] for role in TRIO_ROLES} == trio(mode, own)
    assert [
        f.what for f in check(palette) if f.refusal.field.split(".")[-1] in STATUSES
    ] == []


def test_a_palette_that_sets_a_status_colour_keeps_it(tmp_path: Path) -> None:
    project_palette(
        tmp_path,
        "own",
        'extends: harbor\nlight:\n  surface: "#f4f0e6"\n  better: "#0e7743"\n',
    )

    light = resolve("own", tmp_path)["light"]

    assert light["better"] == "#0e7743"
    assert light["worse"] == trio("light", "#f4f0e6")["worse"]


def test_a_status_suggestion_keeps_the_family() -> None:
    palette = changed("light", worse="#e0807a")
    finding = next(f for f in check(palette) if "worse is" in f.what)

    assert (
        finding.refusal.suggestion
        == trio("light", palette["light"]["surface"])["worse"]
    )


def test_the_dark_core_mark_is_a_tile_that_reads_on_a_dark_surface() -> None:
    mark = ElementTree.fromstring((ASSETS / "brand/mark-dark.svg").read_bytes())
    # The tile is a filled square; on it the frame is a stroke and the two
    # rules are fills.
    tile, *lines = [
        shape.attrib.get("stroke") or shape.attrib["fill"]
        for shape in mark
        if "rect" in shape.tag
    ]

    assert len(lines) == 3
    # A graphic needs 3:1 against what it sits on; its marks need 4.5:1.
    assert contrast(tile, resolve("bottle")["dark"]["surface"]) >= 3
    assert all(contrast(colour, tile) >= 4.5 for colour in lines)


@pytest.mark.parametrize(
    ("palette", "sentences"),
    [
        (
            changed("light", ink_muted="#9aa1ab"),
            [
                "light: ink-muted is 2.60:1 on surface, below 4.5:1",
                "light: ink-muted is 2.38:1 on page, below 4.5:1",
            ],
        ),
        (
            changed("light", accent_ink="#9aa1ab"),
            ["light: accent-ink is 2.07:1 on accent, below 4.5:1"],
        ),
        (
            changed("light", worse="#e0807a"),
            [
                "light: worse is 2.78:1 on surface, below 4.5:1",
                "light: worse is 2.46:1 on worse-soft, below 4.5:1",
            ],
        ),
        (
            changed("dark", previous="#2a2e35"),
            ["dark: previous is 1.27:1 on surface, below 3:1"],
        ),
        (
            changed("light", cat_4="#f2e9b0"),
            [
                "light: cat-4 has OKLCH lightness 0.927, outside 0.43 to 0.77",
                "light: cat-4 has chroma 0.074, below 0.1",
            ],
        ),
        (
            changed("light", cat_2="#2a79d6"),
            [
                "light: cat-1 and cat-2 are 0.2 apart under protan, below 8",
                "light: cat-1 and cat-2 are 0.2 apart under deutan, below 8",
                "light: cat-1 and cat-2 are 0.2 apart in normal vision, below 15",
            ],
        ),
        (
            changed("light", chart_text="#9aa1ab"),
            ["light: chart-text is 2.60:1 on surface, below 4.5:1"],
        ),
        (
            changed("light", warning="#f0b44c"),
            [
                "light: warning is 1.85:1 on surface, below 4.5:1",
                "light: warning is 1.64:1 on warning-soft, below 4.5:1",
            ],
        ),
        (
            changed("light", current="#c9cdd3"),
            ["light: current is 1.59:1 on surface, below 3:1"],
        ),
        (
            changed("light", plan="#c9cdd3"),
            ["light: plan is 1.59:1 on surface, below 3:1"],
        ),
        (
            changed("light", cat_4="#efaa44"),
            ["light: cat-4 has OKLCH lightness 0.786, outside 0.43 to 0.77"],
        ),
        (
            changed("dark", cat_4="#cf8c1b"),
            ["dark: cat-4 has OKLCH lightness 0.691, outside 0.48 to 0.67"],
        ),
        (
            changed("dark", cat_4="#864800"),
            ["dark: cat-4 has OKLCH lightness 0.468, outside 0.48 to 0.67"],
        ),
        (
            changed("dark", seq_3="#184f95"),
            ["dark: seq-3 (L 0.43) is not lighter than seq-2 (L 0.43)"],
        ),
        (
            changed("light", seq_5="#cde2fb"),
            ["light: seq-5 (L 0.91) is not darker than seq-4 (L 0.62)"],
        ),
    ],
)
def test_each_rule_names_the_mode_the_role_and_the_number_it_missed(
    palette: Palette, sentences: list[str]
) -> None:
    assert [finding.what for finding in check(palette)] == sentences


def test_a_refusal_carries_a_code_the_field_the_value_the_rule_and_a_fix() -> None:
    [on_surface, on_page] = check(changed("light", ink_muted="#9aa1ab"))

    refusal = on_surface.refusal
    assert (refusal.code, refusal.field) == ("palette.contrast.text", "light.ink-muted")
    assert (refusal.value, refusal.rule) == (2.6, ">= 4.5:1 on surface")
    assert on_page.refusal.rule == ">= 4.5:1 on page"
    assert refusal.suggestion is not None
    assert contrast(refusal.suggestion, "#ffffff") >= 4.5
    assert on_surface.to_json()["code"] == "palette.contrast.text"


def test_the_suggestion_keeps_the_hue_and_moves_lightness_the_least() -> None:
    suggestion = nearest_passing("#9aa1ab", 4.5, "#ffffff")

    assert suggestion is not None
    assert contrast(suggestion, "#ffffff") >= 4.5
    assert abs(oklch(suggestion)[2] - oklch("#9aa1ab")[2]) < 0.1
    assert oklch(suggestion)[0] < oklch("#9aa1ab")[0]
    assert nearest_passing("#ffffff", 21.5, "#ffffff") is None


MISSES = [
    changed("light", ink_muted="#9aa1ab"),
    changed("light", accent_ink="#9aa1ab"),
    changed("light", worse="#e0807a"),
    changed("light", warning="#f0b44c"),
    changed("light", chart_text="#9aa1ab"),
    changed("light", current="#c9cdd3"),
    changed("dark", previous="#2a2e35"),
    changed("light", cat_4="#f2e9b0"),
    changed("light", cat_4="#efaa44"),
    changed("dark", cat_4="#cf8c1b"),
    changed("dark", cat_4="#864800"),
]


@pytest.mark.parametrize("palette", MISSES)
def test_every_suggestion_passes_the_rule_it_answers(palette: Palette) -> None:
    findings = check(palette)

    assert findings
    for finding in findings:
        refusal = finding.refusal
        assert refusal.suggestion is not None, finding.what
        mode, role = refusal.field.split(".")
        fixed = {name: dict(colours) for name, colours in palette.items()}
        fixed[mode][role] = refusal.suggestion
        again = [
            (f.refusal.code, f.refusal.field, f.refusal.rule) for f in check(fixed)
        ]
        assert (refusal.code, refusal.field, refusal.rule) not in again, finding.what


@pytest.mark.parametrize("name", ["bottle", "harbor", "fjord", "graphite", "iris"])
def test_the_core_palettes_pass_the_kits_rules_too(name: str) -> None:
    assert kit_findings(resolve(name)) == []


@pytest.mark.parametrize(
    ("name", "light", "dark"),
    [
        ("harbor", "#949595", "#63676b"),
        ("fjord", "#949595", "#626867"),
        ("graphite", "#949595", "#666666"),
    ],
)
def test_the_moved_input_is_the_nearest_grey_at_3_to_1(
    name: str, light: str, dark: str
) -> None:
    palette = resolve(name)

    for mode, colour in (("light", light), ("dark", dark)):
        surface = palette[mode]["surface"]
        assert palette[mode]["input"] == colour
        assert 3.0 <= contrast(colour, surface) < 3.1


@pytest.mark.parametrize(
    ("mode", "roles", "code", "field", "rule"),
    [
        (
            "light",
            {"input": "#15171a33"},
            "palette.contrast.input",
            "light.input",
            ">= 3:1 on surface",
        ),
        (
            "dark",
            {"ink": "#a0a0a0"},
            "palette.contrast.ink",
            "dark.ink",
            ">= 7:1 on surface",
        ),
        (
            "dark",
            {"surface-raised": "#121417"},
            "palette.grounds.order",
            "dark.surface-raised",
            "OKLCH L strictly lighter than surface",
        ),
        (
            "dark",
            {"page": "#202428"},
            "palette.grounds.order",
            "dark.surface",
            "OKLCH L strictly lighter than page",
        ),
    ],
)
def test_input_and_dark_grounds_refuse_and_ink_only_warns(
    mode: str, roles: dict[str, str], code: str, field: str, rule: str
) -> None:
    palette = changed(mode, **{role.replace("-", "_"): c for role, c in roles.items()})
    warns = code == "palette.contrast.ink"

    found = [f for f in [*check(palette), *warnings(palette)] if f.refusal.code == code]

    assert [(f.refusal.field, f.refusal.rule, f.warning) for f in found] == [
        (field, rule, warns)
    ]
    assert (found[0].to_json().get("severity") == "warning") is warns
    refused = any(f.refusal.code == code for f in check(palette))
    assert refused is not warns


def kit_findings(palette: Palette) -> list[Finding]:
    kit = {"palette.contrast.input", "palette.contrast.ink", "palette.grounds.order"}
    found = [*check(palette), *warnings(palette)]
    return [f for f in found if f.refusal.code in kit]


def test_each_kit_rule_suggests_a_colour_that_passes() -> None:
    palette = changed("light", input="#15171a33", ink="#5c5c5c")
    palette["dark"]["surface-raised"] = "#121417"

    found = kit_findings(palette)
    assert {f.refusal.code for f in found} == {
        "palette.contrast.input",
        "palette.contrast.ink",
        "palette.grounds.order",
    }
    for finding in found:
        mode, role = finding.refusal.field.split(".")
        fixed = {m: dict(colours) for m, colours in palette.items()}
        assert finding.refusal.suggestion is not None
        fixed[mode][role] = finding.refusal.suggestion
        assert not [
            f for f in kit_findings(fixed) if f.refusal.field == finding.refusal.field
        ]
