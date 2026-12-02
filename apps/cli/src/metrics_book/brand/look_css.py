"""The checked look as token values and font faces, never project CSS."""

import fnmatch
from collections.abc import Mapping
from pathlib import PurePosixPath

from metrics_book.brand import DEFAULTS, BrandError, Settings
from metrics_book.brand.look import (
    FAMILY_NAME,
    FILE_NAME,
    check_look,
    family_name,
    with_defaults,
)
from metrics_book.brand.rules import verdict
from metrics_book.output import codes

SHADOWS = {
    "none": "none",
    "soft": "0 1px 3px rgb(0 0 0 / 0.08)",
    "raised": "0 4px 12px rgb(0 0 0 / 0.16)",
}
DENSITY = {
    "comfortable": {"row": "auto", "pad": "16px", "gap": "28px"},
    "compact": {"row": "32px", "pad": "12px", "gap": "16px"},
}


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


def stylesheet(settings: Settings, files: Mapping[str, bytes]) -> str:
    refusals = [c.refusal() for c in check_look(settings, files) if not c.passed]
    if refusals:
        raise BrandError(refusals)
    look = with_defaults(settings)
    radius = settings.get("radius")
    own_radii = set(radius) if isinstance(radius, dict) else set()
    fonts = look["fonts"]
    text = (
        fonts["text"]
        if "fonts" in settings
        and isinstance(settings["fonts"], dict)
        and "text" in settings["fonts"]
        else settings.get("font", DEFAULTS["font"])
    )
    display = text if fonts["display"] == "text" else fonts["display"]

    def family(entry: object) -> str:
        name = family_name(entry)
        safe = FAMILY_NAME.fullmatch(name) is not None
        if not safe:
            raise BrandError(
                [
                    verdict(
                        codes.BRAND_FONT_FAMILY,
                        "brand.fonts.family",
                        name,
                        "letters, digits, spaces, hyphens and underscores, "
                        "at most 64 characters",
                        False,
                        "Acme Sans",
                    ).refusal()
                ]
            )
        return f'"{name}", system-ui, sans-serif'

    numbers = {"text": text, "display": display}.get(fonts["numbers"], fonts["numbers"])
    labels = fonts["labels"]
    tokens = {
        "font-text": family(text),
        "font-display": family(display),
        "font-numbers": family(numbers),
        "font-labels": family(display if labels["font"] == "display" else text),
        "label-case": {"none": "none", "upper": "uppercase"}[labels["case"]],
        "label-tracking": f"{labels['tracking']:g}em",
        "shadow-card": SHADOWS[look["shadow"]["card"]],
        **{
            f"radius-{key.replace('_', '-')}": "9999px"
            if value == "pill"
            else f"{value}px"
            for key, value in look["radius"].items()
            # Only the radii a project sets: the rest are the app's own corners,
            # round in the SPA and square in reports (packages/tokens).
            if key in own_radii
        },
        **{f"density-{key}": value for key, value in DENSITY[look["density"]].items()},
    }
    lines = [":root {", *(f"  --{key}: {value};" for key, value in tokens.items()), "}"]
    for role in ("text", "display"):
        entry = fonts[role]
        if not isinstance(entry, dict):
            continue
        name = family(entry).split(",", 1)[0]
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
