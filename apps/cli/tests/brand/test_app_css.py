"""/brand/app.css holds exactly what packages/kit/promise.yml promises an app."""

import re
from pathlib import Path

import yaml

from metrics_book.brand.app_css import stylesheet
from metrics_book.dev.brand_image import checked_brand

CORE = Path(__file__).resolve().parents[4]
PROMISE = yaml.safe_load((CORE / "packages/kit/promise.yml").read_text())


def built(root: Path = CORE / "examples/ecommerce") -> str:
    brand = checked_brand(root)
    css = stylesheet(brand.settings, brand.files, brand.colours)
    return re.sub(r"/\*.*?\*/", "", css, flags=re.S)


def layer(css: str, name: str) -> str:
    start = css.index(f"@layer {name} {{")
    end = css.find("\n@layer ", start + 1)
    return css[start:] if end < 0 else css[start:end]


def classes(css: str) -> set[str]:
    named = re.sub(r'url\([^)]*\)|"[^"]*"', "", css)
    return set(re.findall(r"(?<![0-9A-Za-z_])\.([A-Za-z][\w-]*)", named))


def test_app_css_holds_the_promised_names_and_no_other() -> None:
    css = built()
    kit = layer(css, "mb.kit")
    promised = {*PROMISE["classes"], *PROMISE["modifiers"], *PROMISE["trend"]}
    # `.dark` stills a menu's shadow in a drawn block's frame; it is no name of
    # an app's.
    assert classes(kit) - {"dark"} == promised
    assert set(re.findall(r"\[(data-[a-z-]+)", kit)) == set(PROMISE["attributes"])
    declared = re.findall(r"(--mb-[a-z0-9-]+):", layer(css, "mb.tokens"))
    assert set(declared) == set(PROMISE["tokens"])


def test_the_tokens_touch_the_root_alone_and_follow_the_theme() -> None:
    tokens = layer(built(), "mb.tokens")
    selectors = {
        each.strip() for each in re.findall(r"^\s*([^@\s][^{]*)\{", tokens, flags=re.M)
    }
    assert selectors == {
        ":root",
        ':root[data-theme="dark"]',
        ":root:not([data-theme])",
    }
    assert "@media (prefers-color-scheme: dark)" in tokens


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
