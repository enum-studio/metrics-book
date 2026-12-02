"""The colours a project chooses: an accent, written as a palette of its own, or the
name of a palette. Both are checked by the palette core's rules, and a refusal
carries the nearest colour that passes (docs/design/brand.md)."""

import json
import math
import re
from dataclasses import replace
from functools import cache
from typing import Any

import yaml

from metrics_book.brand.edit import Brand, Change
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import MODES, Finding, Palette
from metrics_book.palettes.colour import contrast, oklch, over, to_hex
from metrics_book.palettes.resolve import PaletteError, resolve
from metrics_book.palettes.rules import check
from metrics_book.palettes.suggest import LIGHTNESS_STEP, STEPS, nearest

HEX = re.compile(r"#[0-9a-fA-F]{6}")
NAME = re.compile(r"[a-z][a-z0-9_-]{0,39}")
# The roles an accent sets, and the one that is read against it.
ACCENT_ROLES = ("accent", "current", "accent-soft")
WATCHED = frozenset({*ACCENT_ROLES, "accent-ink"})
SOFT_INPUTS = ("accent-soft", "surface", "accent")


@cache
def _tint(mode: str) -> str:
    """The alpha, as two hex digits, at which Harbor's accent mixed over its own
    surface gives its accent-soft (a least-squares fit over the three channels),
    so a project's accent-soft is the same share of its accent."""
    harbor = resolve("harbor")[mode]
    channels = [
        tuple(int(harbor[role][at : at + 2], 16) for role in SOFT_INPUTS)
        for at in (1, 3, 5)
    ]
    along = sum((soft - back) * (top - back) for soft, back, top in channels)
    full = sum((top - back) ** 2 for _, back, top in channels)
    return f"{round(min(1, max(0, along / full)) * 255):02x}"


def _roles(colours: Palette, mode: str, accent: str) -> dict[str, str]:
    """What an accent sets in a mode: the accent, the current series colour, and the
    accent-soft tint of it mixed over the surface."""
    soft = over(accent + _tint(mode), colours[mode]["surface"])
    return {"accent": accent, "current": accent, "accent-soft": soft}


def set_palette(name: str) -> Change:
    """Names a palette of the core's or the project's in stack.yml, and refuses one
    that breaks a rule."""

    def change(brand: Brand) -> Brand | list[Refusal]:
        if not NAME.fullmatch(name):
            return [
                Refusal(
                    codes.PALETTE_UNKNOWN,
                    "palette",
                    name,
                    "a palette name is lowercase letters, digits, - and _",
                    brand.palette,
                )
            ]
        try:
            colours = resolve(name, brand.root)
        except PaletteError as error:
            return [error.refusal]
        if findings := check(colours):
            return [finding.refusal for finding in findings]
        return replace(brand, palette=name, colours=colours)

    return change


def set_accent(accent: str, dark: str | None) -> Change:
    """Writes palettes/<project>.yml: the palette in use with this accent in light
    mode, and in dark mode the given colour or the accent stepped lighter until the
    dark checks pass. The palette is then the project's."""

    def change(brand: Brand) -> Brand | list[Refusal]:
        given = {"accent": accent, "--dark": dark}
        if bad := [
            Refusal(
                codes.ACCENT_FORMAT,
                field,
                value,
                "# and six hex digits",
                "write the colour as #rrggbb, like #0b6e4f",
            )
            for field, value in given.items()
            if value is not None and not HEX.fullmatch(value)
        ]:
            return bad
        offered = tuple(mode for mode in MODES if mode in brand.colours)
        chosen: dict[str, str] = {}
        derived = dark is None
        if "light" in offered:
            light = accent.lower()
            if _failing(brand.colours, "light", light):
                return _refuse(brand.colours, "light", light)
            chosen["light"] = light
        if "dark" in offered:
            night = dark.lower() if dark else _lighter(brand.colours, accent.lower())
            if night is None or _failing(brand.colours, "dark", night):
                return _refuse(brand.colours, "dark", night or accent.lower())
            chosen["dark"] = night
        roles = {m: _roles(brand.colours, m, chosen[m]) for m in offered}
        colours = {m: {**brand.colours[m], **roles[m]} for m in offered}
        document = _document(brand)
        for mode in offered:
            document[mode] = {**document.get(mode, {}), **roles[mode]}
        file = f"{brand.project}.yml"
        return replace(
            brand,
            palette=brand.project,
            colours=colours,
            palette_files={**brand.palette_files, file: to_yaml(document).encode()},
            derived={
                "accent": {
                    **chosen,
                    "dark_derived": derived,
                    "soft": {m: roles[m]["accent-soft"] for m in offered},
                    "contrast": {m: _ratios(colours, m) for m in offered},
                }
            },
        )

    return change


def _document(brand: Brand) -> dict[str, Any]:
    """The project's palette file as it is, or a new one extending the palette used."""
    own = brand.palette_files.get(f"{brand.project}.yml")
    if own is not None and brand.palette == brand.project:
        return dict(yaml.safe_load(own))
    return {"extends": brand.palette}


def _failing(colours: Palette, mode: str, accent: str) -> list[Finding]:
    """What the palette rules say about an accent in a mode: the accent and current
    against the surface, and the accent's ink against it."""
    painted = {**colours[mode], **_roles(colours, mode, accent)}
    return [
        finding
        for finding in check({mode: painted})
        if finding.refusal.field.split(".")[1] in WATCHED
    ]


def _refuse(colours: Palette, mode: str, accent: str) -> list[Refusal]:
    fix = nearest(accent, "lightness", lambda c: not _failing(colours, mode, c))
    return [
        replace(finding.refusal, suggestion=fix)
        for finding in _failing(colours, mode, accent)
    ]


def _lighter(colours: Palette, accent: str) -> str | None:
    """The accent, or the first colour above it in OKLCH lightness at its own hue and
    chroma, that passes the dark checks; None when none does."""
    lightness, chroma, hue = oklch(accent)
    for step in range(STEPS + 1):
        raised = lightness + step * LIGHTNESS_STEP
        if raised > 1:
            return None
        found = to_hex(raised, chroma, hue) if step else accent
        if not _failing(colours, "dark", found):
            return found
    return None


def _ratios(colours: Palette, mode: str) -> dict[str, float]:
    """The numbers behind the accent in a mode, each rounded down."""
    c = colours[mode]
    return {
        "on_surface": _floor(contrast(c["accent"], c["surface"])),
        "ink_on_accent": _floor(contrast(c["accent-ink"], c["accent"])),
    }


def _floor(ratio: float) -> float:
    return math.floor(ratio * 100) / 100


def to_yaml(document: dict[str, Any]) -> str:
    """A palette file: extends, then the modes, colours in double quotes like the
    core's own."""
    lines: list[str] = []
    for key, value in document.items():
        if isinstance(value, dict):
            lines.append(f"{key}:")
            lines += [f"  {role}: {json.dumps(item)}" for role, item in value.items()]
        else:
            lines.append(f"{key}: {value}")
    return "\n".join(lines) + "\n"
