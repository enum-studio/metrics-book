"""The preview: every icon at its size, the logo and mark in both modes, a report
header and the sign-in card, drawn from the same brand `mb build` will ship.

One scene is drawn for each mode as an SVG. The page shows the two scenes, and
the screenshots an agent reads are the same scenes as PNG, so there is no browser
to install and no second layout to keep in step. Text names the configured font
families; both outputs use installed fonts and may fall back. Neither loads the
project's font files or downloads pinned fonts (docs/decisions/brand.md)."""

import base64
from collections.abc import Callable, Mapping
from decimal import Decimal
from functools import partial
from html import escape
from pathlib import Path

from babel.numbers import format_currency, format_decimal, format_percent

from metrics_book.brand import DEFAULTS, PREVIEW, BrandError, Settings, support_link
from metrics_book.brand.assets import effective, ensure_inside, pick, safe_write
from metrics_book.brand.check import check_brand
from metrics_book.brand.icons import render_icons
from metrics_book.brand.look import PILL, Look, family_name, with_defaults
from metrics_book.brand.raster import rasterise
from metrics_book.palettes import Palette

WIDTH = 1280
SHADOWS = {"none": None, "soft": (2, 0.08), "raised": (6, 0.18)}
ROW_HEIGHT = {"compact": 24, "comfortable": 36}
# The app's round corners, drawn for a radius the project leaves out, as the SPA
# draws them: packages/tokens under data-corners="round", and styles.css's chip
# pill and nav item at the control radius.
ROUND: dict[str, int | str] = {"control": 10, "card": 14, "chip": PILL, "nav_item": 10}
# The icons drawn small in a row, then the two 512 px ones, then the social image.
SMALL = (
    ("favicon.svg", 16),
    ("favicon.svg", 32),
    ("favicon.svg", 48),
    ("apple-touch-icon.png", 180),
    ("icon-192.png", 192),
)
LARGE = ("icon-512.png", "icon-maskable-512.png")
SOCIAL_SIZE = (1200, 630)
SMALL_Y, LARGE_Y, SOCIAL_Y = 560, 860, 1450
HEIGHT = SOCIAL_Y + SOCIAL_SIZE[1] + 80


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
    spacing: float = 0,
    *,
    family: str,
) -> str:
    return (
        f'<text x="{x}" y="{y}" font-family="{escape(family)}" font-size="{size}" '
        f'font-weight="{weight}" letter-spacing="{spacing:g}" fill="{fill}">'
        f"{escape(text)}</text>"
    )


def _look_panel(
    look: Look,
    colours: Mapping[str, str],
    corner: Callable[..., float],
    families: Mapping[str, str],
) -> list[str]:
    """What the look sets that the sign-in card does not show: the rail in its style,
    a nav item, a label in its case, and table rows at the density."""
    fonts = look["fonts"]
    labels = fonts["labels"]
    rail_dark = look["components"]["rail"]["style"] == "dark"
    rail = colours["ink"] if rail_dark else colours["sunken"]
    ink = colours["page"] if rail_dark else colours["ink"]
    text = partial(_text, family=families["text"])
    label = "NET SALES" if labels["case"] == "upper" else "Net sales"
    spacing = float(labels["tracking"]) * 12
    row = ROW_HEIGHT[str(look["density"])]
    parts = [
        f'<rect x="950" y="256" width="96" height="204" rx="{corner("card", 204)}" '
        f'fill="{rail}"/>',
        f'<rect x="958" y="268" width="80" height="28" rx="{corner("nav_item", 28)}" '
        f'fill="{colours["nav-highlight"]}"/>',
        text(968, 287, 12, colours["ink"], "Overview"),
        text(968, 322, 12, ink, "Pages"),
        text(
            1066,
            272,
            12,
            colours["ink-muted"],
            label,
            spacing=spacing,
            family=families["labels"],
        ),
    ]
    for n in range(3):
        y = 286 + n * row
        parts += [
            f'<rect x="1066" y="{y}" width="150" height="{row - 6}" '
            f'rx="{corner("control", row - 6)}" fill="{colours["sunken"]}"/>',
        ]
    return parts


def scene(
    brand: Settings,
    files: Mapping[str, bytes],
    icons: Mapping[str, bytes],
    palette: Palette,
    mode: str,
) -> str:
    """One mode of the preview as an SVG of WIDTH x HEIGHT."""
    colours = palette[mode]
    dark = mode == "dark"

    def setting(key: str) -> str:
        return str(brand.get(key, DEFAULTS[key]))

    look = with_defaults(brand)
    fonts = look["fonts"]
    given = brand.get("fonts")
    body = (
        fonts["text"]
        if isinstance(given, dict) and "text" in given
        else setting("font")
    )
    display = body if fonts["display"] == "text" else fonts["display"]
    roles = {"text": body, "display": display}
    families = {
        "text": family_name(body),
        "display": family_name(display),
        "numbers": family_name(roles.get(fonts["numbers"], fonts["numbers"])),
        "labels": family_name(roles[fonts["labels"]["font"]]),
    }
    text = partial(_text, family=families["text"])
    own = brand.get("radius")
    radius: dict[str, int | str] = {
        **ROUND,
        **(
            {key: look["radius"][key] for key in own if key in look["radius"]}
            if isinstance(own, dict)
            else {}
        ),
    }
    name = setting("name")
    locale = setting("locale").replace("-", "_")
    number = format_decimal(Decimal("12345.67"), locale=locale)
    money = format_currency(Decimal("12345.67"), setting("currency"), locale=locale)
    logo = pick(files, "logo", dark=dark)
    mark = pick(files, "mark", dark=dark)
    muted = colours["ink-muted"]

    def image(file: tuple[str, bytes], x: float, y: float, w: float, h: float) -> str:
        return f'<image href="{_uri(*file)}" x="{x}" y="{y}" width="{w}" height="{h}"/>'

    def corner(key: str, height: float) -> float:
        value = radius[key]
        return height / 2 if value == PILL else float(value)

    shadow = SHADOWS[look["shadow"]["card"]]

    def card(x: int, y: int, w: int, h: int) -> str:
        rx = corner("card", h)
        lift = (
            f'<rect x="{x}" y="{y + shadow[0]}" width="{w}" height="{h}" rx="{rx}" '
            f'fill="#000000" fill-opacity="{shadow[1]}"/>'
            if shadow
            else ""
        )
        return lift + (
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" '
            f'fill="{colours["surface"]}" stroke="{colours["border"]}"/>'
        )

    def shown(file: str, size: int, x: int, y: int) -> str:
        # favicon.svg switches on the reader's colour scheme, which resvg does not
        # read, so the scene draws the mark that scheme would show.
        picture = (file, icons[file]) if file != "favicon.svg" else mark
        return (
            image(picture, x, y, size, size)
            + text(x, y + size + 22, 12, colours["ink"], file)
            + text(x, y + size + 40, 12, muted, f"{size} px")
        )

    parts = [
        f'<rect width="{WIDTH}" height="{HEIGHT}" fill="{colours["page"]}"/>',
        text(40, 52, 14, muted, f"{mode} mode"),
        card(40, 76, 440, 400),
        image(logo, 80, 116, 360, 60),
        text(
            80,
            236,
            24,
            colours["ink"],
            f"Sign in to {name}",
            600,
            family=families["display"],
        ),
    ]
    line = brand.get("sign_in_line")
    if isinstance(line, str) and line:
        parts.append(text(80, 268, 15, muted, line))
    parts += [
        f'<rect x="80" y="300" width="360" height="44" rx="{corner("control", 44)}" '
        f'fill="{colours["accent"]}"/>',
        text(228, 328, 15, colours["accent-ink"], "Continue", 600),
    ]
    if isinstance(support := brand.get("support"), str) and support:
        parts.append(text(80, 440, 13, muted, f"Help: {support_link(support)}"))
    # The badge matches the retained executive report fixtures:
    # an arrow and the signed value, `better` on `better-soft`, 12 px at weight 500.
    parts += [
        card(520, 76, 720, 140),
        image(mark, 548, 100, 44, 44),
        text(608, 132, 20, colours["ink"], name, 600, family=families["display"]),
        text(548, 170, 14, muted, f"Number: {number}", family=families["numbers"]),
        text(
            548,
            198,
            18,
            colours["ink"],
            f"Net sales: {money}",
            family=families["numbers"],
        ),
        f'<rect x="1140" y="102" width="72" height="20" rx="{corner("chip", 20)}" '
        f'fill="{colours["better-soft"]}"/>',
        f'<path d="M1152 108L1156 116H1148Z" fill="{colours["better"]}"/>',
        text(
            1162,
            117,
            12,
            colours["better"],
            format_percent(Decimal("0.042"), "+0.0%", locale=locale),
            500,
            family=families["numbers"],
        ),
        card(520, 236, 720, 240),
        image(logo, 548, 260, 280, 46),
        image(mark, 548, 340, 96, 96),
        text(670, 396, 14, muted, "The logo and the mark in this mode"),
        *_look_panel(look, colours, corner, families),
        text(40, SMALL_Y - 20, 14, muted, "Icons, at their sizes"),
    ]
    x = 40
    for file, size in SMALL:
        parts.append(shown(file, size, x, SMALL_Y))
        x += max(size, 150) + 30
    for n, file in enumerate(LARGE):
        parts.append(shown(file, 512, 40 + n * 552, LARGE_Y))
    width, height = SOCIAL_SIZE
    parts += [
        image(("social.png", icons["social.png"]), 40, SOCIAL_Y, width, height),
        text(40, SOCIAL_Y + height + 22, 12, colours["ink"], "social.png"),
        text(40, SOCIAL_Y + height + 40, 12, muted, f"{width} x {height} px"),
    ]
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{HEIGHT}" '
        f'viewBox="0 0 {WIDTH} {HEIGHT}">{"".join(parts)}</svg>'
    )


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
    scenes = {mode: scene(settings, shown, icons, palette, mode) for mode in palette}
    figures = "".join(
        f'<h2>{mode}</h2><img width="{WIDTH}" src="{_uri("scene.svg", svg.encode())}">'
        for mode, svg in scenes.items()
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
            safe_write(root, target, rasterise(scenes[mode], WIDTH, HEIGHT))
            written.append(target)
    return written
