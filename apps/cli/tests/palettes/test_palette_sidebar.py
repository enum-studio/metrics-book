"""The sidebar's own colours: set in both modes or in neither, held to their own pairs,
and served so neither mode borrows from the other."""

import re
from pathlib import Path

import pytest

from metrics_book.palettes import SIDEBAR_ROLES, panel, rules
from metrics_book.palettes.render import block, stylesheet
from metrics_book.palettes.resolve import PaletteError, resolve, with_modes

NIGHT = {
    "surface": "#022634",
    "surface-raised": "#0d3242",
    "sunken": "#0d3242",
    "ink": "#f5f0ea",
    "ink-secondary": "#c4baae",
    "ink-muted": "#a99f93",
    "border": "#ffffff1f",
    "input": "#627e88",
    "accent": "#7ec5c5",
    "accent-ink": "#012533",
    "accent-soft": "#113b3b",
    "nav-highlight": "#113b3b",
    "badge": "#ffae93",
    "badge-ink": "#012533",
}
SLATE = NIGHT | {
    "surface": "#13232a",
    "selected": "#253a43",
    "selected-ink": "#f0eeea",
}
PAPER = {role: "" for role in SIDEBAR_ROLES} | {
    "surface": "#ffffff",
    "surface-raised": "#ffffff",
    "sunken": "#eeeeee",
    "ink": "#111111",
    "ink-secondary": "#333333",
    "ink-muted": "#555555",
    "border": "#dddddd",
    "input": "#777777",
    "accent": "#256abf",
    "accent-ink": "#ffffff",
    "accent-soft": "#eaf2fc",
    "nav-highlight": "#eaf2fc",
    "badge": "#256abf",
    "badge-ink": "#ffffff",
}


def written(
    root: Path,
    light: dict[str, str] | None,
    dark: dict[str, str] | None,
    dark_roles: str = "",
) -> Path:
    def mode(name: str, own: dict[str, str] | None, roles: str = "") -> str:
        lines = [f"{name}:", roles] if roles else [f"{name}:"]
        if own is not None:
            lines += ["  sidebar:", *(f'    {k}: "{v}"' for k, v in own.items())]
        return "\n".join(lines) + "\n" if len(lines) > 1 else ""

    (root / "palettes").mkdir(exist_ok=True)
    (root / "palettes/acme.yml").write_text(
        "extends: harbor\n" + mode("light", light) + mode("dark", dark, dark_roles)
    )
    return root


def rule(css: str, selector: str) -> dict[str, str]:
    found = re.search(rf"^{re.escape(selector)} \{{\n(.*?)^\}}", css, re.M | re.S)
    assert found, selector
    return dict(re.findall(r"--mb-([a-z-]+): ([^;]+);", found[1]))


def test_a_palette_without_a_sidebar_is_served_as_before() -> None:
    css = stylesheet(resolve("harbor"))
    assert "navigation-sidebar" not in css and ".look-rail" not in css
    assert ".night" not in css and "--mb-sidebar" not in css


def test_a_change_to_dark_leaves_lights_sidebar_and_sign_in_panel(
    tmp_path: Path,
) -> None:
    before = stylesheet(resolve("acme", written(tmp_path, NIGHT, SLATE)))
    after = stylesheet(
        resolve("acme", written(tmp_path, NIGHT, SLATE, '  surface: "#1b2022"'))
    )
    assert before != after
    for selector in (".look-rail", ".night"):
        for css in (before, after):
            served = rule(css, selector)
            assert {role: served[role] for role in SIDEBAR_ROLES} == NIGHT


def test_dark_mode_draws_its_own_sidebar_and_gives_the_phone_bar_back(
    tmp_path: Path,
) -> None:
    palette = resolve("acme", written(tmp_path, NIGHT, SLATE))
    css = stylesheet(palette)
    # The bar takes dark mode's own roles, after light's and before the sidebar's.
    assert rule(css, ":root.dark .look-rail")["surface"] == palette["dark"]["surface"]
    served = rule(css, ":root.dark .navigation-sidebar")
    assert served["surface"] == "#13232a"
    assert served["sidebar-selected"] == "#253a43"
    assert served["sidebar-selected-icon"] == "var(--mb-accent)"
    assert "--mb-selected:" not in css and "--mb-selected-ink:" not in css
    # Light names no ground for its current item, so the look's nav_item draws it.
    assert rule(css, ".look-rail")["sidebar-selected"] == "initial"
    order = [
        ".look-rail {",
        ":root.dark .look-rail {",
        ":root.dark .navigation-sidebar {",
    ]
    places = [css.index(f"\n{selector}") for selector in order]
    assert places == sorted(places)


def test_dark_modes_sidebar_never_reaches_a_dark_rail_in_light_mode(
    tmp_path: Path,
) -> None:
    """The phone's menu opens inside the top bar, and a dark rail's bar carries `.dark`
    in light mode too: only the root's class says the mode is dark."""
    css = stylesheet(resolve("acme", written(tmp_path, NIGHT, SLATE)))
    selectors = re.findall(r"^(.*(?:look-rail|navigation-sidebar)) \{$", css, re.M)
    assert selectors[0] == ".look-rail"
    assert all(each.startswith(":root.dark ") for each in selectors[1:])
    # The sidebar's tooltips write in its page: its own ground, not dark mode's page.
    assert rule(css, ".look-rail")["page"] == NIGHT["surface"]


def test_a_light_sidebar_leaves_the_dark_sign_in_panel_alone(tmp_path: Path) -> None:
    palette = resolve("acme", written(tmp_path, PAPER, SLATE))
    assert panel(palette) == {}
    assert ".night" not in stylesheet(palette)


def test_a_report_never_gets_the_sidebars_colours(tmp_path: Path) -> None:
    palette = resolve("acme", written(tmp_path, NIGHT, SLATE))
    assert "sidebar" not in block("acme", palette)


@pytest.mark.parametrize(
    ("light", "dark", "field"),
    [
        (NIGHT, None, "dark.sidebar.surface"),
        (
            NIGHT,
            {k: v for k, v in SLATE.items() if k != "ink-muted"},
            "dark.sidebar.ink-muted",
        ),
        (
            NIGHT,
            {k: v for k, v in SLATE.items() if k != "selected-ink"},
            "dark.sidebar.selected-ink",
        ),
    ],
)
def test_a_sidebar_that_is_not_whole_is_refused(
    tmp_path: Path, light: dict[str, str], dark: dict[str, str] | None, field: str
) -> None:
    root = written(tmp_path, light, dark)
    with pytest.raises(PaletteError) as error:
        resolve("acme", root)
    assert error.value.refusal.field == field


def test_a_light_only_project_with_a_dark_rail_is_held_to_it_too(
    tmp_path: Path,
) -> None:
    root = written(tmp_path, NIGHT, None)
    light = resolve("acme", root, modes=("light",))
    with pytest.raises(PaletteError):
        with_modes(light, "acme", root, ("light", "dark"))


def test_the_sidebars_pairs_are_measured_on_its_own_ground(tmp_path: Path) -> None:
    assert rules.check(resolve("acme", written(tmp_path, NIGHT, SLATE))) == []
    faint = SLATE | {"ink-muted": "#4a5a60", "selected-ink": "#5a6a70"}
    found = rules.check(resolve("acme", written(tmp_path, NIGHT, faint)))
    assert [f.refusal.field for f in found] == [
        "dark.sidebar.ink-muted",
        "dark.sidebar.selected-ink",
    ]
    assert all(f.refusal.suggestion for f in found)


@pytest.mark.parametrize(
    ("light", "components", "warned"),
    [
        # Left out, the rail follows the palette's own sidebar (brand.rail).
        (NIGHT, {}, False),
        (NIGHT, {"rail": {"style": "light"}}, True),
        (NIGHT, {"rail": {"style": "dark"}}, False),
        (PAPER, {}, False),
        (None, {}, False),
    ],
)
def test_a_dark_sidebar_in_light_mode_asks_for_a_dark_rail(
    tmp_path: Path,
    light: dict[str, str] | None,
    components: dict[str, object],
    warned: bool,
) -> None:
    dark = None if light is None else SLATE
    palette = resolve("acme", written(tmp_path, light, dark))
    found = rules.rail_warnings(palette, {"components": components})
    assert [(f.refusal.code, f.refusal.suggestion) for f in found] == (
        [("palette.sidebar.rail", "dark")] if warned else []
    )
    assert all(f.warning for f in found)
