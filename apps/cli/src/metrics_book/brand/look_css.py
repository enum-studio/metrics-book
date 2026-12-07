"""The checked look as token values and font faces, never project CSS."""

import fnmatch
from collections.abc import Mapping
from pathlib import PurePosixPath

from metrics_book.brand import BrandError, Settings
from metrics_book.brand import material as glass
from metrics_book.brand import tokens as kit
from metrics_book.brand.look import FILE_NAME, check_look, modes_of, with_defaults
from metrics_book.brand.media import position_of
from metrics_book.palettes import Palette

# A tinted card's shadow in the app: the light ink at 6%, so the shadow takes the
# ink's hue. Dark mode has its own, below, as a light ink would glow. A report and a
# custom block draw the kit's grey of the same shape (brand.tokens.SHADOWS).
TINTED = "0 2px 8px color-mix(in srgb, var(--mb-ink) 6%, transparent)"
DARK_SHADOWS = {"tinted": "0 2px 8px rgb(0 0 0 / 0.3)"}


def font_files(settings: Settings, files: Mapping[str, bytes]) -> dict[str, bytes]:
    look = with_defaults(settings)
    patterns = [
        str(entry["files"]).removeprefix("brand/")
        for role in ("text", "display")
        if isinstance(entry := look["fonts"][role], dict)
    ]
    return {
        name: data
        for name, data in sorted(files.items())
        if any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns)
    }


def stylesheet(settings: Settings, files: Mapping[str, bytes], palette: Palette) -> str:
    """The app's look.css, the glass's tokens too (K10): its ground's opacity
    computed for the palette in each mode it offers. They are the app's
    alone, so no report's look block or custom block's frame carries them."""
    refusals = [c.refusal() for c in check_look(settings, files) if not c.passed]
    if refusals:
        raise BrandError(refusals)
    look = with_defaults(settings)
    radius = settings.get("radius")
    own_radii = set(radius) if isinstance(radius, dict) else set()
    fonts = look["fonts"]
    by_mode = kit.tokens(settings)
    resolved = by_mode[modes_of(settings)[0]]
    # The app's own names keep the light values they always had; its CSS switches
    # them for dark itself.
    light = by_mode["light"]
    card = look["shadow"]["card"]
    rail = look["components"]["rail"]
    own = settings.get("components")
    own_rail = own.get("rail") if isinstance(own, dict) else None
    # The app's own names, which its CSS reads: the radii only where the project sets
    # them, so the SPA keeps its own corners for the rest.
    tokens = {
        **{
            key: light[key]
            for key in (
                "font-text",
                "font-display",
                "font-numbers",
                "font-labels",
                "label-case",
                "label-tracking",
                "shadow-card",
            )
        },
        **{
            f"radius-{key.replace('_', '-')}": kit.radius_css(value)
            for key, value in look["radius"].items()
            if key in own_radii
        },
        **{
            f"density-{key}": resolved[f"density-{key}"]
            for key in kit.DENSITY["compact"]
        },
        # Only a logo height the project sets: left out, the rail keeps its own.
        **(
            {"logo-height": f"{rail['logo_height']}px"}
            if isinstance(own_rail, dict) and "logo_height" in own_rail
            else {}
        ),
        # Only a focal point the project sets: left out, the photo is centred.
        **(
            {"sign-in-position": position}
            if (position := position_of(look["components"]["sign_in"].get("position")))
            else {}
        ),
    }
    if card == "tinted":
        tokens["shadow-card"] = TINTED
    # The kit's names beside them (K1), the same set a report's look block holds, in
    # the first mode the project offers. The sign-in, consent and device pages load
    # this file before a session exists, so it sets tokens and changes no selector's
    # rule (docs/security/threat_model.md); the one rule beyond :root is a tinted
    # card's dark shadow, a token too. The kit's dark shadows and reduced motion come
    # with the kit's static stylesheet (design kit, step 5), not from here.
    lines = [
        ":root {",
        *(f"  --{key}: {value};" for key, value in tokens.items()),
        *(f"  --mb-{key}: {value};" for key, value in resolved.items()),
        *(f"  --mb-{key}: {value};" for key, value in glass.tokens(palette).items()),
        "}",
    ]
    if (dark := DARK_SHADOWS.get(card)) is not None:
        # Where palette.css sets its dark roles: the dark class, and the system's
        # dark mode while no theme is chosen.
        lines += [
            ".dark {",
            f"  --shadow-card: {dark};",
            "}",
            "@media (prefers-color-scheme: dark) {",
            "  :root:not([data-theme]) {",
            f"    --shadow-card: {dark};",
            "  }",
            "}",
        ]
    for role in ("text", "display"):
        entry = fonts[role]
        if not isinstance(entry, dict):
            continue
        name = kit.family(entry).split(",", 1)[0]
        for path in font_files({"fonts": {"text": entry}}, files):
            found = FILE_NAME.fullmatch(PurePosixPath(path).name)
            if found is None:
                raise ValueError("checked font has an invalid name")
            weight = {"regular": "400", "bold": "700"}.get(
                found["weight"], found["weight"]
            )
            style = "italic" if found["italic"] else "normal"
            lines += [
                "@font-face {",
                f"  font-family: {name};",
                f'  src: url("/brand/{path}");',
                f"  font-weight: {weight};",
                f"  font-style: {style};",
                "  font-display: swap;",
                "}",
            ]
    return "\n".join(lines) + "\n"
