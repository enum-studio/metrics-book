"""The brand preview draws files and numbers: the icons, the logo and the mark,
the social image and a swatch sheet of every role with its measured contrast.
Components are shot by `mb kit preview --specimen` instead (design kit, K7)."""

import xml.etree.ElementTree as ET

from brand_support import HARBOR

from metrics_book.brand.assets import effective
from metrics_book.brand.icons import render_icons
from metrics_book.brand.preview import scene, swatches
from metrics_book.palettes import ROLES
from metrics_book.palettes.colour import contrast, over

SVG = "{http://www.w3.org/2000/svg}"


def drawn(settings: dict[str, object], mode: str = "light") -> str:
    files = effective({}, HARBOR)
    return scene(settings, files, render_icons(files, HARBOR), HARBOR, mode)


def test_every_role_is_drawn_with_its_contrast_on_page_and_surface() -> None:
    found = swatches(HARBOR)
    for mode, colours in HARBOR.items():
        shown = {each["role"]: each for each in found if each["mode"] == mode}
        assert set(ROLES) <= set(shown)
        ink = shown["ink"]
        surface = colours["surface"]
        measured = contrast(over(colours["ink"], surface), surface)
        assert ink["contrast_on_surface"] == int(measured * 100) / 100
        assert ink["contrast_on_surface"] >= 4.5
        # A colour with alpha is measured over surface, as the palette rules do.
        assert 1 <= shown["border"]["contrast_on_page"] < 4.5
        svg = drawn({}, mode)
        texts = [node.text for node in ET.fromstring(svg).iter(f"{SVG}text")]
        for role in ROLES:
            assert role in texts, (mode, role)
        assert f"page {shown['ink']['contrast_on_page']:.2f}  surface " in svg


def test_components_have_left_the_brand_preview() -> None:
    svg = drawn({"name": "Acme", "sign_in_line": "Use your Acme login."})
    # The sign-in card and the report header are shot by mb kit preview --specimen.
    assert "Sign in to Acme" not in svg
    assert "Use your Acme login." not in svg
    assert "Net sales" not in svg and "Overview" not in svg


def test_the_preview_labels_are_in_the_projects_text_font() -> None:
    for settings, family in (
        ({"font": "ibm-plex-sans"}, "IBM Plex Sans Variable"),
        (
            {"fonts": {"text": "public-sans", "display": "source-sans-3"}},
            "Public Sans Variable",
        ),
        (
            {
                "fonts": {
                    "text": {"family": "Acme Sans", "files": "brand/fonts/acme-*.ttf"}
                }
            },
            "Acme Sans",
        ),
    ):
        nodes = list(ET.fromstring(drawn(settings)).iter(f"{SVG}text"))
        assert nodes
        assert {node.attrib["font-family"] for node in nodes} == {
            f"'{family}', sans-serif"
        }
