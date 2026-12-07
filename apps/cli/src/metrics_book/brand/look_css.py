"""The checked look as token values and font faces, never project CSS."""

import fnmatch
from collections.abc import Mapping
from pathlib import PurePosixPath

from metrics_book.brand import BrandError, Settings
from metrics_book.brand import material as glass
from metrics_book.brand import tokens as kit
from metrics_book.brand.look import FILE_NAME, check_look, modes_of, with_defaults
from metrics_book.palettes import Palette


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


def stylesheet(
    settings: Settings, files: Mapping[str, bytes], palette: Palette | None = None
) -> str:
    """The app's look.css. With the palette, the glass's tokens too (K10), its
    ground's opacity computed for that palette in each mode; they are the app's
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
            f"radius-{key.replace('_', '-')}": resolved[
                f"radius-{key.replace('_', '-')}"
            ]
            for key in look["radius"]
            if key in own_radii
        },
        **{
            f"density-{key}": resolved[f"density-{key}"]
            for key in kit.DENSITY["compact"]
        },
    }
    # The kit's names beside them (K1), the same set a report's look block holds, in
    # the first mode the project offers. Only :root: the sign-in, consent and device
    # pages load this file before a session exists, so it sets tokens and changes no
    # selector's rule (docs/security/threat_model.md). The dark shadows and reduced
    # motion come with the kit's static stylesheet (design kit, step 5), not from here.
    lines = [
        ":root {",
        *(f"  --{key}: {value};" for key, value in tokens.items()),
        *(f"  --mb-{key}: {value};" for key, value in resolved.items()),
        *(
            f"  --mb-{key}: {value};"
            for key, value in (glass.tokens(palette) if palette else {}).items()
        ),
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
