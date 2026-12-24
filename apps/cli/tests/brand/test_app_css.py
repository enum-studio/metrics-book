"""/brand/app.css holds exactly what packages/kit/promise.yml promises an app."""

import re
from pathlib import Path

import yaml

from metrics_book.brand import Settings
from metrics_book.brand.app_css import stylesheet
from metrics_book.brand.look import VARIANTS
from metrics_book.dev.brand_image import checked_brand

CORE = Path(__file__).resolve().parents[4]
PROMISE = yaml.safe_load((CORE / "packages/kit/promise.yml").read_text())


def built(settings: Settings | None = None) -> str:
    brand = checked_brand(CORE / "examples/ecommerce")
    css = stylesheet(settings or brand.settings, brand.files, brand.colours)
    return re.sub(r"/\*.*?\*/", "", css, flags=re.S)


def layer(css: str, name: str) -> str:
    start = css.index(f"@layer {name} {{")
    end = css.find("\n@layer ", start + 1)
    return css[start:] if end < 0 else css[start:end]


def classes(css: str) -> set[str]:
    """Every class of the layer's selectors, `.mb-button.primary` for both."""
    named = re.sub(r'url\([^)]*\)|"[^"]*"', "", css[css.index("{") :])
    return set(re.findall(r"\.([A-Za-z_][\w-]*)", named))


def declared(css: str) -> set[str]:
    return set(re.findall(r"(--mb-[a-z0-9-]+):", layer(css, "mb.tokens")))


def test_app_css_holds_the_promised_names_and_no_other() -> None:
    css = built()
    kit = layer(css, "mb.kit")
    promised = {*PROMISE["classes"], *PROMISE["modifiers"], *PROMISE["trend"]}
    # `.dark` stills a menu's shadow in a drawn block's frame; it is no name of
    # an app's.
    assert classes(kit) - {"dark"} == promised
    # data-theme is the root's switch, in the dark menu rules alone.
    attributes = set(re.findall(r"\[(data-[a-z-]+)", kit)) - {"data-theme"}
    assert attributes == set(PROMISE["attributes"])
    assert declared(css) == set(PROMISE["tokens"])


def test_a_look_with_every_choice_adds_only_the_listed_tokens() -> None:
    settings = dict(checked_brand(CORE / "examples/ecommerce").settings)
    fonts = dict(settings["fonts"])
    fonts["headings"] = "large"
    fonts["labels"] = {**fonts["labels"], "kpi_case": "upper"}
    components = {
        name: {key: options[-1] for key, options in keys.items()}
        for name, keys in VARIANTS.items()
    }
    components["section_titles"] |= {"numbered": True, "rule": False}
    every = built({**settings, "fonts": fonts, "components": components})
    assert declared(every) == {*PROMISE["tokens"], *PROMISE["tokens_when_chosen"]}


def test_the_tokens_touch_the_root_alone_and_follow_the_theme() -> None:
    tokens = layer(built(), "mb.tokens")
    selectors = {
        each.strip()
        for each in re.findall(r"^\s*([^@{};\s][^{};]*)\{", tokens, flags=re.M)
    }
    assert selectors == {
        ":root",
        ':root[data-theme="dark"]',
        ":root:not([data-theme])",
    }
    assert "@media (prefers-color-scheme: dark)" in tokens
    assert "color-scheme: light;" in tokens
    assert "color-scheme: dark;" in tokens
    menus = ':root[data-theme="dark"] :is(.mb-menu, .mb-tooltip)'
    assert menus in layer(built(), "mb.kit")


def test_it_loads_nothing_but_the_stacks_own_fonts() -> None:
    css = built()
    addresses = re.findall(r'url\("?([^")]*)', css)
    assert addresses
    assert all(each.startswith("/brand/fonts/") for each in addresses)
    assert "@import" not in css


def test_the_layers_let_an_apps_own_css_win() -> None:
    css = built()
    assert css.lstrip().startswith("@layer mb.tokens, mb.kit;")
    assert "!important" not in layer(css, "mb.tokens")


def test_a_dark_only_project_is_dark_with_no_switch() -> None:
    brand = checked_brand(CORE / "examples/ecommerce")
    dark = {"dark": brand.colours["dark"]}
    css = stylesheet(brand.settings, brand.files, dark)
    assert "color-scheme: dark;" in css
    assert "color-scheme: light;" not in css
    assert ":root :is(.mb-menu, .mb-tooltip) { box-shadow: none; }" in css
