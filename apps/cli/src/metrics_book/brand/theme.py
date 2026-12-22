"""A whole light and dark theme from one or two brand colours (mb brand theme).

The method is Material Design 3's tonal palettes (material-color-utilities,
"scheme generation"): every role is a fixed tone, CIELAB L* from 0 (black) to 100
(white), of one of two palettes. The accent palette keeps the brand colour's hue
and chroma; the neutral palette keeps a hue and almost no chroma, so the grounds
and the text are greys with a hint of the brand. Because contrast follows tone,
the same tone table gives every brand the same contrast: a tone 40 accent carries
white text at 4.5:1, a tone 80 one carries the dark page's ink. Colours are
placed in OKLCH and brought into sRGB by lowering chroma only, so a hue never
shifts (docs/design/palettes.md, A theme from brand colours).

The theme sets the grounds, the text greys, the accent and its text, the nav
highlight, the current, previous and plan series and the sequential ramp, and
checks the status colours the resolver derives on the theme's own surface by the
core's one rule (metrics_book.palettes.status) and reports their contrast, but
does not write them: the project file leaves them to the resolver. The breakdown
(categorical) colours stay the base palette's, already checked for colour-blind
separation; the result is checked by the palette rules like every other.
"""

import math
import tempfile
from dataclasses import replace
from pathlib import Path
from typing import Any

import yaml

from metrics_book.brand.accent import HEX, to_yaml
from metrics_book.brand.edit import Brand, Change
from metrics_book.brand.look import drawn_modes
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import GRADIENT_ROLES, MODES, SIDEBAR, Palette
from metrics_book.palettes.colour import (
    contrast,
    fit,
    luminance,
    oklch,
    over,
    to_hex,
)
from metrics_book.palettes.resolve import PALETTES_FOLDER, PaletteError, resolve
from metrics_book.palettes.rules import TEXT_CONTRAST, check, warnings
from metrics_book.palettes.status import trio
from metrics_book.palettes.suggest import nearest
from metrics_book.project import DEFAULT_PALETTE

METHOD = "material-3-tonal"
# The most chroma a ground or a text grey may take from a colour: past this the
# greys read as a colour of their own, the navy page a dark theme should avoid.
NEUTRAL_CHROMA = {"neutral": 0.006, "variant": 0.014}
NEUTRAL_CHROMA_MAX = 0.02
# The tones each role takes, by mode: (palette, tone). "accent" is the brand
# colour's palette; "neutral" and "variant" are greys at the neutral hue.
TONES: dict[str, dict[str, tuple[str, float]]] = {
    "light": {
        "page": ("neutral", 98),
        "surface": ("neutral", 100),
        "surface-raised": ("neutral", 100),
        "sunken": ("neutral", 95),
        "ink": ("neutral", 10),
        "ink-secondary": ("variant", 32),
        "ink-muted": ("variant", 42),
        "border": ("neutral", 91),
        "input": ("variant", 55),
        "chart-text": ("variant", 42),
        "chart-grid": ("neutral", 91),
        "chart-axis": ("neutral", 84),
        "previous": ("variant", 60),
        "plan": ("variant", 32),
    },
    "dark": {
        "page": ("neutral", 6),
        "surface": ("neutral", 10),
        "surface-raised": ("neutral", 15),
        "sunken": ("neutral", 15),
        "ink": ("neutral", 95),
        "ink-secondary": ("variant", 76),
        "ink-muted": ("variant", 66),
        "border": ("neutral", 22),
        "input": ("variant", 52),
        "chart-text": ("variant", 66),
        "chart-grid": ("neutral", 22),
        "chart-axis": ("neutral", 29),
        "previous": ("variant", 50),
        "plan": ("variant", 76),
    },
}
# Material's primary and primary-container tones, and the soft ground's chroma cap.
ACCENT_TONE = {"light": 40.0, "dark": 80.0}
# A brand colour is used as it is when its text reads on it at 4.5:1: white in
# light mode, the page in dark mode. These tones bound it as well, so a near-black
# or a near-white colour never becomes the accent.
EXACT_TONES = {"light": (10.0, 100.0), "dark": (0.0, 88.0)}
# The roles that take the accent and its text, so a refusal on one of them is a
# refusal of the colour the person gave.
ACCENT_ROLES = ("accent", "accent-ink", "badge", "badge-ink", "current")
SOFT = {"light": (93.0, 0.03), "dark": (22.0, 0.045)}
SEQUENTIAL = {
    "light": (92, 82, 70, 58, 46, 35, 25),
    "dark": (22, 32, 44, 56, 68, 80, 90),
}
# The roles the resolver derives on the surface; the theme checks, never writes, them.
STATUS_ROLES = frozenset(
    role for name in ("better", "warning", "worse") for role in (name, f"{name}-soft")
)
# The pairs the result reports in each mode: what is read on what.
REPORTED = (
    ("ink", "page"),
    ("ink", "surface"),
    ("ink-secondary", "surface"),
    ("ink-muted", "surface"),
    ("ink-muted", "page"),
    ("accent-ink", "accent"),
    ("accent", "surface"),
    ("ink", "nav-highlight"),
    ("better", "surface"),
    ("warning", "surface"),
    ("worse", "surface"),
)


def tone_of(colour: str) -> float:
    """CIELAB L* of a solid colour: Material's tone."""
    y = luminance(colour)
    return 116 * (y ** (1 / 3) if y > 216 / 24389 else (24389 / 27 * y + 16) / 116) - 16


def at_tone(tone: float, chroma: float, hue: float) -> str:
    """The colour of a tone at a hue, with as much of chroma as sRGB holds there."""
    if tone >= 100:
        return "#ffffff"
    if tone <= 0:
        return "#000000"
    low, high = 0.0, 1.0
    for _ in range(40):
        middle = (low + high) / 2
        found = to_hex(middle, fit(middle, chroma, hue), hue)
        low, high = (middle, high) if tone_of(found) < tone else (low, middle)
    return to_hex(high, fit(high, chroma, hue), hue)


def derive(
    primary: str, neutral: str | None, dark: str | None
) -> tuple[dict[str, dict[str, str]], dict[str, Any]]:
    """The roles a theme sets in each mode, and what was worked out on the way."""
    _, chroma, hue = oklch(primary)
    neutral_chroma, neutral_hue = (
        (chroma, hue) if neutral is None else oklch(neutral)[1:]
    )
    tint = min(neutral_chroma, NEUTRAL_CHROMA_MAX)

    def grey(palette: str) -> float:
        # A grey brand stays grey; a coloured one tints at most this much.
        return (
            min(NEUTRAL_CHROMA[palette], tint)
            if neutral is None
            else (tint if palette == "variant" else tint / 2)
        )

    roles: dict[str, dict[str, str]] = {}
    accents: dict[str, dict[str, object]] = {}
    for mode in MODES:
        colours = {
            role: at_tone(tone, grey(palette), neutral_hue)
            for role, (palette, tone) in TONES[mode].items()
        }
        if mode == "dark" and dark is not None:
            # A colour the person chose for dark mode is theirs; the rules judge it.
            accent, exact = dark, True
        elif _readable(primary, mode, colours):
            accent, exact = primary, True
        else:
            accent, exact = at_tone(ACCENT_TONE[mode], chroma, hue), False
        soft_tone, soft_chroma = SOFT[mode]
        soft = at_tone(soft_tone, min(chroma, soft_chroma), hue)
        colours |= accent_roles(accent, mode, colours)
        colours |= {"accent-soft": soft, "nav-highlight": soft}
        ramp = (at_tone(t, chroma, hue) for t in SEQUENTIAL[mode])
        colours |= {f"seq-{n}": colour for n, colour in enumerate(ramp, 1)}
        colours |= trio(mode, colours["surface"])
        roles[mode] = colours
        accents[mode] = {
            "colour": accent,
            "tone": round(tone_of(accent), 1),
            "as_given": exact,
        }
    return roles, {
        "method": METHOD,
        "primary": primary,
        "neutral": {
            "from": neutral or primary,
            "hue_degrees": round(math.degrees(neutral_hue) % 360, 1),
            "chroma": round(grey("variant"), 4),
            "capped": neutral_chroma > NEUTRAL_CHROMA_MAX,
        },
        "accent": accents,
    }


def _ink(mode: str, colours: dict[str, str]) -> str:
    """What is read on the accent: white in light mode, the page in dark mode."""
    return "#ffffff" if mode == "light" else colours["page"]


def _readable(colour: str, mode: str, colours: dict[str, str]) -> bool:
    """Whether a brand colour can be the accent as it is: its text reads on it at
    4.5:1 and its tone is inside the mode's bounds."""
    low, high = EXACT_TONES[mode]
    return (
        low <= tone_of(colour) <= high
        and contrast(_ink(mode, colours), colour) >= TEXT_CONTRAST
    )


def accent_roles(accent: str, mode: str, colours: dict[str, str]) -> dict[str, str]:
    """The roles an accent sets: itself, the badge and the current series, and the
    text on them, the mode's own unless another greys reads better on it."""
    ink = _ink(mode, colours)
    if contrast(ink, accent) < TEXT_CONTRAST:
        choices = ("#ffffff", colours["ink"], colours["page"])
        ink = max(choices, key=lambda c: contrast(c, accent))
    return {
        "accent": accent,
        "accent-ink": ink,
        "badge": accent,
        "badge-ink": ink,
        "current": accent,
    }


def _given_refusals(
    findings: list[Refusal],
    colours: dict[str, dict[str, str]],
    derived: dict[str, Any],
    fields: dict[str, str],
) -> list[Refusal]:
    """A refusal on an accent role, when that accent is a colour the person gave, is
    a refusal of that colour: its field is the argument, its suggestion the nearest
    colour at the same hue whose accent roles pass every rule."""
    refused = []
    for refusal in findings:
        mode, _, role = refusal.field.partition(".")
        accent = derived["accent"].get(mode, {})
        if role not in ACCENT_ROLES or not accent.get("as_given"):
            refused.append(refusal)
            continue
        given = accent["colour"]

        def passes(candidate: str, mode: str = mode) -> bool:
            trial = colours[mode] | accent_roles(candidate, mode, colours[mode])
            return not any(
                f.refusal.field.partition(".")[2] in ACCENT_ROLES
                for f in check({mode: trial})
            )

        refused.append(
            replace(
                refusal,
                field=fields[mode],
                value=given,
                rule=f"as {mode}.{role}: {refusal.rule}",
                suggestion=nearest(given, "lightness", passes),
            )
        )
    unique = {(r.field, r.code): r for r in refused}
    return list(unique.values())


def _kept(brand: Brand) -> dict[str, dict[str, Any]]:
    """What the project's own palette names and the theme does not derive, by mode:
    the gradient's two ends and the sidebar's own colours, so writing the file again
    keeps them."""
    own = brand.palette_files.get(f"{brand.project}.yml")
    document = yaml.safe_load(own) if own else None
    if brand.palette != brand.project or not isinstance(document, dict):
        return {}
    return {
        mode: {
            role: colours[role]
            for role in (*GRADIENT_ROLES, SIDEBAR)
            if role in colours
        }
        for mode in MODES
        if isinstance(colours := document.get(mode), dict)
    }


def _base(brand: Brand) -> str:
    """The palette the theme extends: the one in use, or, when that is already the
    project's own file, what that file extends."""
    if brand.palette != brand.project:
        return brand.palette
    own = brand.palette_files.get(f"{brand.project}.yml")
    extends = yaml.safe_load(own).get("extends") if own else None
    return str(extends) if isinstance(extends, str) else DEFAULT_PALETTE


def _contrasts(colours: Palette) -> dict[str, dict[str, float]]:
    return {
        mode: {
            f"{text} on {ground}": math.floor(
                contrast(
                    over(colours[mode][text], colours[mode]["surface"]),
                    over(colours[mode][ground], colours[mode]["surface"]),
                )
                * 100
            )
            / 100
            for text, ground in REPORTED
        }
        for mode in colours
    }


def set_theme(primary: str, neutral: str | None, dark: str | None) -> Change:
    """Writes palettes/<project>.yml: the grounds, text, accent and sequential ramp
    of both modes from the brand colours, over the base palette's other roles, and
    names it in stack.yml. Refuses a result that breaks a palette rule."""

    def change(brand: Brand) -> Brand | list[Refusal]:
        given = {"primary": primary, "--neutral": neutral, "--dark": dark}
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
        base = _base(brand)
        roles, derived = derive(
            primary.lower(),
            neutral.lower() if neutral else None,
            dark.lower() if dark else None,
        )
        # Every mode the screen draws: under light only, a dark rail's or the
        # sign-in brand panel's dark too.
        offered = drawn_modes(brand.settings)
        kept = _kept(brand)
        document: dict[str, Any] = {"extends": base}
        for mode in offered:
            # The status roles are the resolver's: derived on this surface at read.
            written = {r: c for r, c in roles[mode].items() if r not in STATUS_ROLES}
            document[mode] = {**written, **kept.get(mode, {})}
        file = f"{brand.project}.yml"
        # The colours the project gets are those of the document about to be
        # written, resolved: a base that sets its own status roles keeps them.
        try:
            resolved = _resolved(brand, file, _yaml(document), offered)
            colours = {m: dict(c) for m, c in resolved.items()}
        except PaletteError as error:
            return [error.refusal]
        if findings := check(colours):
            fields = {"light": "primary", "dark": "--dark" if dark else "primary"}
            refusals = [finding.refusal for finding in findings]
            return _given_refusals(refusals, colours, derived, fields)
        return replace(
            brand,
            palette=brand.project,
            colours={m: c for m, c in colours.items() if m in brand.colours},
            palette_files={**brand.palette_files, file: _yaml(document).encode()},
            derived={
                "theme": derived | {"contrast": _contrasts(colours)},
                # ink at 7:1 warns and never refuses (design kit,
                # Compatibility).
                "warnings": [finding.to_json() for finding in warnings(colours)],
            },
        )

    return change


def _resolved(brand: Brand, file: str, text: str, modes: tuple[str, ...]) -> Palette:
    """The palette file text stands for, resolved in the project's palettes folder
    with the file written beside them."""
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        palettes = root / PALETTES_FOLDER
        palettes.mkdir()
        if (own := brand.root / PALETTES_FOLDER).is_dir():
            for existing in own.glob("*.yml"):
                (palettes / existing.name).write_bytes(existing.read_bytes())
        for name, content in brand.palette_files.items():
            (palettes / name).write_bytes(content)
        (palettes / file).write_text(text)
        return resolve(file.removesuffix(".yml"), root, modes=modes)


def _yaml(document: dict[str, Any]) -> str:
    """The palette file, its first lines saying how it was made, so a person who
    edits it knows mb brand theme writes it again whole. A palette file holds the
    sequential ramp as one list, seq."""
    lines = []
    for line in to_yaml(document).splitlines():
        if not line.startswith("  seq-"):
            lines.append(line)
            continue
        colour = line.split(": ", 1)[1]
        if line.startswith("  seq-1:"):
            lines.append(f"  seq: [{colour}")
        else:
            lines[-1] += f", {colour}"
        if line.startswith("  seq-7:"):
            lines[-1] += "]"
    text = "\n".join(lines) + "\n"
    return (
        "# Written by mb brand theme (Material 3 tonal palettes in OKLCH). Run it\n"
        "# again to change the colours; mb brand check proves both modes.\n" + text
    )
