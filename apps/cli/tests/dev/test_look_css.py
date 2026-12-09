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
    # Every role draws the project's own face, so no pinned file is shipped.
    assert "pinned-" not in css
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
    assert light["--mb-font"] == '"Acme Sans", system-ui, sans-serif'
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


# sha256 of each file as its pinned npm package holds it (fonts.PINS). A changed
# pin or file changes this table in the same review.
VENDORED = {
    "atkinson-hyperlegible-latin-400": "d64ba838ef5472bb",
    "atkinson-hyperlegible-latin-700": "140e2bd25a7315c8",
    "atkinson-hyperlegible-latin-ext-400": "61eeb0eb8b881a84",
    "atkinson-hyperlegible-latin-ext-700": "840ced16f975d8ab",
    "ibm-plex-sans-latin-ext-regular": "d160e20920ae4d65",
    "ibm-plex-sans-latin-regular": "e2291e842cf5af16",
    "inter-latin-ext-regular": "48f540fb71166bf6",
    "inter-latin-regular": "f052ee44c3728dfd",
    "public-sans-latin-ext-regular": "3a00a32f0242b723",
    "public-sans-latin-regular": "5ed4d31c988e73b2",
    "source-sans-3-latin-ext-regular": "a85a7459bdb3cdc1",
    "source-sans-3-latin-regular": "19143dca075972bc",
}


def test_every_pinned_face_has_its_vendored_files_and_licence() -> None:
    import hashlib

    from metrics_book.brand.fonts import PINS, vendored
    from metrics_book.brand.fonts import VENDORED as FOLDER
    from metrics_book.brand.look import FILE_NAME

    shipped = {file.name: file for font in PINS for file in vendored(font)}
    assert {
        name.removeprefix("pinned-").removesuffix(".woff2") for name in shipped
    } == (set(VENDORED))
    assert {path.name for path in FOLDER.glob("*.woff2")} == set(shipped)
    for name, file in shipped.items():
        data = file.read()
        digest = hashlib.sha256(data).hexdigest()
        assert digest.startswith(VENDORED[name[len("pinned-") : -len(".woff2")]])
        assert data.startswith(b"wOF2") and FILE_NAME.fullmatch(name)
    assert all((FOLDER / f"{font}.LICENSE").is_file() for font in PINS)


def test_build_ships_the_pinned_faces_the_look_draws(acme: Path) -> None:
    import json

    brand = {"fonts": {"display": "atkinson-hyperlegible"}}
    with (acme / "stack.yml").open("a") as stack:
        stack.write(yaml.safe_dump({"brand": brand}))
    folder = stage_brand(acme)
    names = sorted(path.name for path in (folder / "fonts").iterdir())
    assert names == [
        "pinned-atkinson-hyperlegible-latin-400.woff2",
        "pinned-atkinson-hyperlegible-latin-700.woff2",
        "pinned-atkinson-hyperlegible-latin-ext-400.woff2",
        "pinned-atkinson-hyperlegible-latin-ext-700.woff2",
        "pinned-inter-latin-ext-regular.woff2",
        "pinned-inter-latin-regular.woff2",
    ]
    baked = json.loads((folder / "brand.json").read_text())
    assert sorted(baked["font_files"]) == names
    css = (folder / "look.css").read_text()
    assert css.count("@font-face {") == len(names)
    assert all(f'url("/brand/fonts/{name}")' in css for name in names)
    assert 'font-family: "Inter Variable";' in css
    assert "font-weight: 100 900;" in css and "unicode-range: U+0000-00FF," in css
    # A report and a custom block link the pins; only the app and access pages
    # read these files.
    assert baked["kit"]["faces"] == []


def test_a_file_two_families_match_counts_once_for_each() -> None:
    from metrics_book.brand.look_css import stylesheet

    files = {
        f"fonts/acme-{weight}00.woff2": b"wOF2" + bytes(60) for weight in range(1, 10)
    }
    files["fonts/acme-regular.woff2"] = b"wOF2" + bytes(60)
    entry = {"family": "Acme", "files": "brand/fonts/acme-*.woff2"}
    with pytest.raises(BrandError) as refused:
        stylesheet(
            {"fonts": {"text": entry, "display": {**entry, "family": "ACME"}}},
            files,
            resolve("harbor"),
        )
    [refusal] = refused.value.refusals
    assert (refusal.code, refusal.value) == ("brand.font_too_many", "20 faces")
