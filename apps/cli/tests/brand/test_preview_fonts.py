"""Brand preview text follows the same type roles as the app."""

import xml.etree.ElementTree as ET

import pytest
from brand_support import HARBOR

from metrics_book.brand.assets import effective
from metrics_book.brand.icons import render_icons
from metrics_book.brand.preview import scene


@pytest.mark.parametrize(
    ("settings", "expected"),
    [
        (
            {"font": "ibm-plex-sans"},
            {
                "Overview": "IBM Plex Sans Variable",
                "Sign in to Metrics Book": "IBM Plex Sans Variable",
                "Number: 12,345.67": "IBM Plex Sans Variable",
                "Net sales": "IBM Plex Sans Variable",
            },
        ),
        (
            {
                "fonts": {
                    "text": "public-sans",
                    "display": "source-sans-3",
                    "numbers": "atkinson-hyperlegible",
                    "labels": {"font": "display"},
                },
            },
            {
                "Overview": "Public Sans Variable",
                "Sign in to Metrics Book": "Source Sans 3 Variable",
                "Number: 12,345.67": "Atkinson Hyperlegible",
                "Net sales": "Source Sans 3 Variable",
            },
        ),
        (
            {
                "fonts": {
                    "text": {"family": "Acme Sans", "files": "brand/fonts/acme-*.ttf"},
                    "display": {
                        "family": "Acme Serif",
                        "files": "brand/fonts/serif-*.ttf",
                    },
                    "numbers": "display",
                    "labels": {"font": "text"},
                },
            },
            {
                "Overview": "Acme Sans",
                "Sign in to Metrics Book": "Acme Serif",
                "Number: 12,345.67": "Acme Serif",
                "Net sales": "Acme Sans",
            },
        ),
    ],
)
def test_preview_uses_selected_font_roles(
    settings: dict[str, object], expected: dict[str, str]
) -> None:
    files = effective({}, HARBOR)
    icons = render_icons(files, HARBOR)
    svg = scene(settings, files, icons, HARBOR, "light")
    text = {
        node.text: node.attrib["font-family"]
        for node in ET.fromstring(svg).iter("{http://www.w3.org/2000/svg}text")
    }
    for label, family in expected.items():
        # The role's font first, then a sans-serif for a machine without it.
        assert text[label] == f"'{family}', sans-serif"
