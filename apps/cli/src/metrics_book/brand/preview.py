"""The preview: every icon at its size, the logo and mark in each mode, the social
image and a swatch sheet of every colour role with its measured contrast, drawn
from the same brand `mb build` will ship.

These are files and numbers, so they need no stack. Components are not drawn
here: `mb kit preview --specimen` shoots them in the running app, the kit sheet
and the sign-in page, so a component is drawn once (design kit, K7).

One scene is drawn for each mode as an SVG. The page shows the scenes, and the
screenshots an agent reads are the same scenes as PNG, so there is no browser to
install and no second layout to keep in step. Text names the project's text font;
both outputs use installed fonts and may fall back. Neither loads the project's
font files or downloads pinned fonts (docs/decisions/brand.md)."""

import base64
import math
from collections.abc import Mapping
from html import escape
from pathlib import Path
from typing import cast

from metrics_book.brand import DEFAULTS, PREVIEW, BrandError, Settings, support_link
from metrics_book.brand.assets import effective, ensure_inside, pick, safe_write
from metrics_book.brand.check import check_brand
from metrics_book.brand.icons import render_icons
from metrics_book.brand.look import family_name, with_defaults
from metrics_book.brand.raster import rasterise
from metrics_book.palettes import GRADIENT_ROLES, TONE_ROLES, Palette
from metrics_book.palettes.colour import contrast, over

WIDTH = 1280
# The icons in one row: the favicons at true size, then the large ones drawn at one
# display size, each labelled with its real size.
SMALL = (("favicon.svg", 16), ("favicon.svg", 32), ("favicon.svg", 48))
LARGE = (
    ("apple-touch-icon.png", 180),
    ("icon-192.png", 192),
    ("icon-512.png", 512),
    ("icon-maskable-512.png", 512),
)
ICON_CELL = 120
SOCIAL_SIZE = (1200, 630)
SOCIAL_SHOWN = (600, 315)
# The swatch sheet: four columns of 300 under a heading per group.
SWATCH_COLUMNS, SWATCH_WIDTH, SWATCH_ROW = 4, 300, 64
GENERIC = ("serif", "sans-serif", "monospace", "system-ui")
TEXT, GRAPHIC = 4.5, 3.0
# Pairs palettes/rules.py holds as a warning that never fails a check.
WARNINGS = {("input", "surface")}
# Every role, grouped by what it is (docs/design/palettes.md).
GROUPS = (
    (
        "Grounds",
        ("page", "surface", "surface-raised", "sunken", "border", "input"),
    ),
    ("Lines", ("chart-grid", "chart-axis")),
    ("Ink", ("ink", "ink-secondary", "ink-muted", "chart-text")),
    (
        "Accent",
        (
            *("accent", "accent-ink", "accent-soft", "nav-highlight", "badge"),
            *("badge-ink", "current", "previous", "plan"),
        ),
    ),
    ("Categories", tuple(f"cat-{n}" for n in range(1, 9))),
    ("Sequential", tuple(f"seq-{n}" for n in range(1, 8))),
    (
        "Outcomes",
        ("better", "better-soft", "worse", "worse-soft", "warning", "warning-soft"),
    ),
    ("Meanings", TONE_ROLES),
    ("Gradient", GRADIENT_ROLES),
)


def measures(role: str) -> tuple[tuple[str, str, float | None], ...]:
    """The pairs a role's swatch shows, as (colour role, ground, minimum ratio).
    A minimum is given only where palettes/rules.py holds the pair, so the sheet
    never contradicts `mb check`: text on the grounds it sits on at 4.5:1, the
    comparison marks on surface at 3:1 and input on surface at 3:1 (a warning,
    WARNINGS). Every other pair is a bare ratio, None. A ground, a line or a
    soft fill has none: its contrast with the page tells nobody anything."""
    if role in ("ink", "ink-secondary", "ink-muted"):
        return ((role, "page", TEXT), (role, "surface", TEXT))
    if role == "chart-text":
        return ((role, "surface", TEXT),)
    if role == "accent-ink":
        return ((role, "accent", TEXT),)
    if role == "badge-ink":
        return ((role, "badge", TEXT),)
    if role == "nav-highlight":
        return (("ink", role, TEXT),)
    if role in ("better", "worse", "warning"):
        return ((role, "surface", TEXT), (role, f"{role}-soft", TEXT))
    if role in ("current", "previous", "plan"):
        return ((role, "surface", GRAPHIC),)
    if role == "input":
        return ((role, "page", None), (role, "surface", GRAPHIC))
    if role == "accent" or role.startswith(("cat-", "seq-")):
        return ((role, "page", None), (role, "surface", None))
    return ()


def _uri(name: str, data: bytes) -> str:
    kind = {"svg": "svg+xml", "png": "png", "ico": "x-icon"}[name.rsplit(".", 1)[1]]
    return f"data:image/{kind};base64,{base64.b64encode(data).decode()}"


def _text(
    x: float,
    y: float,
    size: int,
    fill: str,
    text: str,
    weight: int = 400,
    *,
    family: str,
) -> str:
    # A font the machine lacks falls back to a sans-serif, as the app's stacks do,
    # not to the renderer's serif default.
    families = family if family in GENERIC else f"'{family}', sans-serif"
    return (
        f'<text x="{x}" y="{y}" font-family="{escape(families)}" font-size="{size}" '
        f'font-weight="{weight}" fill="{fill}">{escape(text)}</text>'
    )


def swatches(palette: Palette) -> list[dict[str, object]]:
    """Every colour role in each mode, in its group, with the contrast of each pair
    it is measured in (measures) as the palette rules measure it: a colour with
    alpha is drawn over surface first, and a ratio is rounded down to two places.
    A pair a rule holds carries its minimum and whether it passed, and a rule that
    is only a warning says so; any other pair is its ratio alone."""
    found: list[dict[str, object]] = []
    for mode, colours in palette.items():
        surface = colours["surface"]
        for group, roles in GROUPS:
            for role in roles:
                if role not in colours:
                    continue
                pairs = []
                for of, on, minimum in measures(role):
                    ratio = contrast(
                        over(colours[of], surface), over(colours[on], surface)
                    )
                    shown = math.floor(ratio * 100) / 100
                    pair: dict[str, object] = {"role": of, "on": on, "ratio": shown}
                    if minimum is not None:
                        pair["minimum"] = minimum
                        pair["passed"] = shown >= minimum
                        if (of, on) in WARNINGS:
                            pair["warning"] = True
                    pairs.append(pair)
                found.append(
                    {
                        "mode": mode,
                        "group": group,
                        "role": role,
                        "colour": colours[role],
                        "contrast": pairs,
                    }
                )
    return found


def _ratio(pair: Mapping[str, object]) -> str:
    """One measured pair as the sheet writes it: "4.32:1 on surface, needs 4.5:1"
    where a rule holds it, "2.39:1 on page" where none does, or "ink 12.30:1 on
    it" for the nav highlight, whose ink is what it measures."""
    on = "it" if pair["on"] == "nav-highlight" else str(pair["on"])
    lead = "ink " if pair["on"] == "nav-highlight" else ""
    words = f"{lead}{pair['ratio']:.2f}:1 on {on}"
    if "minimum" not in pair:
        return words
    return f"{words}, needs {pair['minimum']:g}:1"


def _mark(pair: Mapping[str, object]) -> str | None:
    """The sheet's mark for a pair: pass, fail, warn for a warning rule's miss, or
    none where no rule holds the pair."""
    if "passed" not in pair:
        return None
    if pair["passed"]:
        return "pass"
    return "warn" if pair.get("warning") else "fail"


def scene(
    brand: Settings,
    files: Mapping[str, bytes],
    icons: Mapping[str, bytes],
    palette: Palette,
    mode: str,
) -> str:
    """One mode of the preview as an SVG WIDTH wide, as tall as what it draws."""
    return _scene(brand, files, icons, palette, mode)[0]


def _scene(
    brand: Settings,
    files: Mapping[str, bytes],
    icons: Mapping[str, bytes],
    palette: Palette,
    mode: str,
) -> tuple[str, int]:
    colours = palette[mode]
    dark = mode == "dark"
    look = with_defaults(brand)
    given = brand.get("fonts")
    body = (
        look["fonts"]["text"]
        if isinstance(given, dict) and "text" in given
        else str(brand.get("font", DEFAULTS["font"]))
    )
    family = family_name(body)
    ink, muted, secondary = (
        colours["ink"],
        colours["ink-muted"],
        colours["ink-secondary"],
    )
    logo = pick(files, "logo", dark=dark)
    mark = pick(files, "mark", dark=dark)

    def text(
        x: float, y: float, size: int, fill: str, words: str, weight: int = 400
    ) -> str:
        return _text(x, y, size, fill, words, weight, family=family)

    def image(file: tuple[str, bytes], x: float, y: float, w: float, h: float) -> str:
        return f'<image href="{_uri(*file)}" x="{x}" y="{y}" width="{w}" height="{h}"/>'

    def heading(y: float, words: str) -> str:
        return text(40, y, 16, ink, words, 600)

    # The mode, then the logo card: logo, mark and caption on one centre line, the
    # card as tall as the mark and its padding.
    parts = [text(40, 56, 28, ink, mode.capitalize(), 600)]
    card_y, mark_size, pad = 84, 64, 24
    middle = card_y + pad + mark_size / 2
    parts += [
        f'<rect x="40" y="{card_y}" width="1200" height="{mark_size + 2 * pad}" '
        f'rx="12" fill="{colours["surface"]}" stroke="{colours["border"]}"/>',
        image(logo, 68, middle - 23, 280, 46),
        image(mark, 380, middle - mark_size / 2, mark_size, mark_size),
        text(476, middle + 5, 14, secondary, "The logo and the mark in this mode"),
    ]
    y = card_y + mark_size + 2 * pad + 64
    parts += [
        heading(y, "Colour roles"),
        text(
            40,
            y + 22,
            12,
            muted,
            "Text is measured on the grounds it sits on at 4.5:1; marks and chart "
            "colours on page and surface at 3:1.",
        ),
    ]
    y += 56
    shown = [each for each in swatches(palette) if each["mode"] == mode]
    for group, _ in GROUPS:
        members = [each for each in shown if each["group"] == group]
        if not members:
            continue
        parts.append(text(40, y, 13, secondary, group, 600))
        y += 14
        for n, swatch in enumerate(members):
            x = 40 + (n % SWATCH_COLUMNS) * SWATCH_WIDTH
            top = y + (n // SWATCH_COLUMNS) * SWATCH_ROW
            parts += [
                f'<rect x="{x}" y="{top}" width="36" height="36" rx="6" '
                f'fill="{swatch["colour"]}" stroke="{colours["input"]}"/>',
                text(x + 46, top + 14, 12, ink, str(swatch["role"]), 500),
            ]
            pairs = cast(list[dict[str, object]], swatch["contrast"])
            for line, pair in enumerate(pairs):
                mark_word = _mark(pair)
                baseline = top + 30 + line * 15
                parts.append(text(x + 46, baseline, 11, muted, _ratio(pair)))
                if mark_word is not None:
                    parts.append(
                        text(
                            x + 254,
                            baseline,
                            11,
                            {
                                "pass": ink,
                                "warn": colours["warning"],
                                "fail": colours["worse"],
                            }[mark_word],
                            mark_word,
                            600,
                        )
                    )
        rows = -(-len(members) // SWATCH_COLUMNS)
        y += rows * SWATCH_ROW + 24

    # Icons: the favicons at true size, the large ones at one display size, all
    # centred in cells of one height with their captions on one line.
    y += 32
    parts.append(heading(y, "Icons"))
    top = y + 20
    caption = top + ICON_CELL + 22
    x = 40
    for file, size in SMALL:
        # favicon.svg switches on the reader's colour scheme, which resvg does not
        # read, so the scene draws the mark that scheme would show.
        offset = (ICON_CELL - size) / 2
        parts += [
            image(mark, x + offset, top + offset, size, size),
            text(x, caption, 12, ink, file),
            text(x, caption + 18, 12, muted, f"{size} px"),
        ]
        x += ICON_CELL + 40
    for file, size in LARGE:
        parts += [
            image((file, icons[file]), x, top, ICON_CELL, ICON_CELL),
            text(x, caption, 12, ink, file),
            text(x, caption + 18, 12, muted, f"{size} px, shown at {ICON_CELL}"),
        ]
        x += ICON_CELL + 60

    # The social image, scaled, with a hairline so its edge shows on the page.
    y = caption + 18 + 64
    parts.append(heading(y, "Social image"))
    top = y + 20
    (width, height), (w, h) = SOCIAL_SIZE, SOCIAL_SHOWN
    parts += [
        image(("social.png", icons["social.png"]), 40, top, w, h),
        f'<rect x="40.5" y="{top + 0.5}" width="{w - 1}" height="{h - 1}" '
        f'fill="none" stroke="{colours["input"]}"/>',
        text(40, top + h + 22, 12, ink, "social.png"),
        text(40, top + h + 40, 12, muted, f"{width} x {height} px, shown at half size"),
    ]
    total = int(top + h + 40 + 48)
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{total}" '
        f'viewBox="0 0 {WIDTH} {total}">'
        f'<rect width="{WIDTH}" height="{total}" fill="{colours["page"]}"/>'
        f"{''.join(parts)}</svg>"
    )
    return svg, total


def write_preview(
    root: Path,
    settings: Settings,
    files: Mapping[str, bytes],
    palette: Palette,
    png_directory: Path | None,
) -> list[Path]:
    """Writes the page, and the two screenshots when png_directory is given.
    Returns the paths written.

    Raises BrandError, before anything is drawn or written, when the brand fails a
    check or a place to write is outside the project or behind a link.
    """
    if refusals := [c.refusal() for c in check_brand(settings, files) if not c.passed]:
        raise BrandError(refusals)
    page = root / PREVIEW
    targets = [page]
    if png_directory is not None:
        targets += [png_directory / f"preview-{mode}.png" for mode in palette]
    for target in targets:
        ensure_inside(root, target)
    shown = effective(files, palette)
    icons = render_icons(shown, palette)
    scenes = {mode: _scene(settings, shown, icons, palette, mode) for mode in palette}
    figures = "".join(
        f'<h2>{mode}</h2><img width="{WIDTH}" src="{_uri("scene.svg", svg.encode())}">'
        for mode, (svg, _) in scenes.items()
    )
    sizes = "".join(
        f'<figure><img src="{_uri(name, data)}">'
        f"<figcaption>{name}</figcaption></figure>"
        for name, data in icons.items()
    )
    support = settings.get("support")
    link = ""
    if isinstance(support, str) and support:
        href, text = escape(support_link(support)), escape(support)
        link = f'<p>Support: <a href="{href}">{text}</a></p>'

    html = (
        "<!doctype html><meta charset=utf-8><title>Brand preview</title>"
        "<style>body{font:14px sans-serif;margin:2rem}figure{display:inline-block;"
        "margin:0 1rem 1rem 0;vertical-align:top}</style>"
        f"<h1>{escape(str(settings.get('name', DEFAULTS['name'])))}</h1>{link}{figures}"
        f"<h2>Every icon at its size, as this browser draws it</h2>{sizes}"
    )
    safe_write(root, page, html.encode())
    written = [page]
    if png_directory is not None:
        for mode, target in zip(palette, targets[1:], strict=True):
            svg, height = scenes[mode]
            safe_write(root, target, rasterise(svg, WIDTH, height))
            written.append(target)
    return written
