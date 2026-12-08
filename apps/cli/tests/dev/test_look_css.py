from pathlib import Path

import pytest
import yaml

from metrics_book.brand import BrandError
from metrics_book.dev.brand_image import stage_brand
from metrics_book.palettes.resolve import resolve


def test_build_stages_checked_look_and_only_configured_fonts(acme: Path) -> None:
    import json

    fonts = acme / "brand/fonts"
    fonts.mkdir(parents=True)
    data = b"wOF2" + bytes(60)
    for name in (
        "acme-sans-400.woff2",
        "acme-sans-700-italic.woff2",
        "unused-400.woff2",
    ):
        (fonts / name).write_bytes(data)
    brand = {
        "modes": ["dark"],
        "fonts": {
            "text": {"family": "Acme Sans", "files": "brand/fonts/acme-sans-*.woff2"}
        },
        "radius": {"control": 10, "chip": "pill"},
        "density": "compact",
        "components": {"rail": {"style": "dark"}},
    }
    with (acme / "stack.yml").open("a") as stack:
        stack.write(yaml.safe_dump({"brand": brand}))
    folder = stage_brand(acme)
    css = (folder / "look.css").read_text()
    assert '--font-text: "Acme Sans", system-ui, sans-serif;' in css
    assert "--radius-control: 10px;" in css
    assert "--radius-chip: 9999px;" in css
    assert "--radius-card" not in css and "--radius-nav-item" not in css
    assert "--density-pad: 12px;" in css
    assert "font-weight: 700;" in css and "font-style: italic;" in css
    assert 'url("/brand/fonts/acme-sans-400.woff2")' in css
    assert "unused" not in css
    assert sorted(p.name for p in (folder / "fonts").iterdir()) == [
        "acme-sans-400.woff2",
        "acme-sans-700-italic.woff2",
    ]
    baked = json.loads((folder / "brand.json").read_text())
    assert baked["modes"] == ["dark"]
    assert baked["default_mode"] == "dark"
    assert baked["density"] == "compact"
    assert baked["components"]["rail"] == {
        "style": "dark",
        "active": "tint",
        "items": "regular",
        "logo_height": 24,
    }


@pytest.mark.parametrize("family", ['Acme"', "Acme}", "Acme;"])
def test_css_writer_itself_refuses_unsafe_family(family: str) -> None:
    from metrics_book.brand.look import slug
    from metrics_book.brand.look_css import stylesheet

    with pytest.raises(BrandError) as refused:
        stylesheet(
            {
                "fonts": {
                    "text": {
                        "family": family,
                        "files": f"brand/fonts/{slug(family)}-*.woff2",
                    }
                }
            },
            {f"fonts/{slug(family)}-400.woff2": b"wOF2" + bytes(60)},
            resolve("harbor"),
        )
    assert refused.value.refusals[0].code == "brand.font_family"


def test_css_writer_accepts_the_family_names_the_check_accepts() -> None:
    from metrics_book.brand.look import slug
    from metrics_book.brand.look_css import stylesheet

    css = stylesheet(
        {
            "fonts": {
                "text": {
                    "family": "Acme_Name",
                    "files": f"brand/fonts/{slug('Acme_Name')}-*.woff2",
                }
            }
        },
        {f"fonts/{slug('Acme_Name')}-400.woff2": b"wOF2" + bytes(60)},
        resolve("harbor"),
    )
    assert '"Acme_Name"' in css


def test_a_project_without_radii_leaves_the_corners_to_the_app() -> None:
    from metrics_book.brand.look_css import stylesheet

    assert "--radius" not in stylesheet({}, {}, resolve("harbor"))


def test_brand_json_gives_the_custom_block_frame_the_report_values(
    acme: Path,
) -> None:
    import json

    from metrics_book.brand.fonts import PINS

    fonts = acme / "brand/fonts"
    fonts.mkdir(parents=True)
    (fonts / "acme-sans-400.woff2").write_bytes(b"wOF2" + bytes(60))
    brand = {
        "fonts": {
            "text": {"family": "Acme Sans", "files": "brand/fonts/acme-sans-*.woff2"},
            "display": "public-sans",
        },
        "radius": {"card": 6},
        "shadow": {"card": "soft"},
    }
    with (acme / "stack.yml").open("a") as stack:
        stack.write(yaml.safe_dump({"brand": brand}))
    kit = json.loads((stage_brand(acme) / "brand.json").read_text())["kit"]
    light, dark = kit["tokens"]["light"], kit["tokens"]["dark"]
    assert list(kit["tokens"]) == ["light", "dark"]
    assert light["--mb-radius-card"] == dark["--mb-radius-card"] == "6px"
    assert light["--mb-type-ui"] == "13px"
    assert light["--mb-surface"] != dark["--mb-surface"]
    assert light["--mb-shadow-card"] != dark["--mb-shadow-card"]
    # The project's own face reaches the frame by role, with its file as an
    # @font-face at the api's /brand/fonts/, as a report's font block loads it.
    assert light["--mb-font"] == '"Inter Variable", system-ui, sans-serif'
    assert light["--mb-font-text"].startswith('"Acme Sans", ')
    assert kit["faces"] == [
        {
            "family": '"Acme Sans"',
            "src": "/brand/fonts/acme-sans-400.woff2",
            "weight": "400",
            "style": "normal",
        }
    ]
    assert light["--mb-font-display"].startswith('"Public Sans Variable"')
    assert [link["integrity"] for link in kit["fonts"]] == [
        PINS["inter"].integrity,
        PINS["public-sans"].integrity,
    ]
    assert all(
        link["href"].startswith("https://cdn.jsdelivr.net/npm/@fontsource")
        for link in kit["fonts"]
    )


def test_build_writes_the_house_style_tokens(acme: Path) -> None:
    import json

    fonts = acme / "brand/fonts"
    fonts.mkdir(parents=True)
    (fonts / "acme-serif-regular.woff2").write_bytes(b"wOF2" + bytes(60))
    brand = {
        "fonts": {
            "display": {
                "family": "Acme Serif",
                "files": "brand/fonts/acme-serif-*.woff2",
                "fallback": "serif",
            }
        },
        "radius": {"button": "pill", "field": 20},
        "shadow": {"card": "tinted"},
        "components": {
            "rail": {"logo_height": 14},
            "sign_in": {"headline": "One.\nTwo."},
        },
    }
    with (acme / "stack.yml").open("a") as stack:
        stack.write(yaml.safe_dump({"brand": brand}))
    folder = stage_brand(acme)
    css = (folder / "look.css").read_text()
    assert '--font-display: "Acme Serif", ui-serif, Georgia, serif;' in css
    assert "--radius-button: 9999px;" in css and "--radius-field: 20px;" in css
    assert "color-mix(in srgb, var(--mb-ink) 6%, transparent)" in css
    assert ".dark {\n  --shadow-card: 0 2px 8px rgb(0 0 0 / 0.3);" in css
    assert "--logo-height: 14px;" in css
    palette = (folder / "palette.css").read_text()
    assert "--mb-gradient-start:" in palette and "--mb-gradient-end:" in palette
    baked = json.loads((folder / "brand.json").read_text())
    assert baked["components"]["sign_in"] == {"headline": "One.\nTwo."}
    assert baked["components"]["strip"] == {"style": "none"}


def test_a_project_without_the_new_keys_writes_no_new_tokens(acme: Path) -> None:
    import json

    folder = stage_brand(acme)
    css = (folder / "look.css").read_text()
    assert "--logo-height" not in css and "--radius-button" not in css
    assert ".dark" not in css
    # No panel text: the api keeps the core's picture beside sign-in.
    baked = json.loads((folder / "brand.json").read_text())
    assert baked["components"]["sign_in"] == {}
