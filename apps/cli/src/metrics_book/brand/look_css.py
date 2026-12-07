"""The checked look as token values and font faces, never project CSS."""

import fnmatch
from collections.abc import Mapping
from pathlib import PurePosixPath

from metrics_book.brand import BrandError, Settings
from metrics_book.brand import tokens as kit
from metrics_book.brand.look import FILE_NAME, check_look, modes_of, with_defaults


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
    resolved = kit.tokens(settings)[modes_of(settings)[0]]
    # The app's own names, which its CSS reads: the radii only where the project sets
    # them, so the SPA keeps its own corners for the rest.
    tokens = {
        **{
            key: resolved[key]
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
    lines = [":root {", *(f"  --{key}: {value};" for key, value in tokens.items()), "}"]
    # The kit's names beside them (K1), the same set a report's look block holds.
    lines += kit.rules(settings, modes_of(settings), "")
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
