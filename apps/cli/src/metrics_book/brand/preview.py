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

from metrics_book.brand import DEFAULTS, PREVIEW, BrandError, Settings, support_link
from metrics_book.brand.assets import effective, ensure_inside, pick, safe_write
from metrics_book.brand.check import check_brand
from metrics_book.brand.icons import render_icons
from metrics_book.brand.look import family_name, with_defaults
from metrics_book.brand.raster import rasterise
from metrics_book.palettes import GRADIENT_ROLES, ROLES, Palette
from metrics_book.palettes.colour import contrast, over

WIDTH = 1280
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
# The swatch sheet: six columns of 200, eight rows of 52, room for every role.
SWATCH_COLUMNS, SWATCH_WIDTH, SWATCH_ROW = 6, 200, 52
SWATCH_Y = 300
SMALL_Y = SWATCH_Y + 8 * SWATCH_ROW + 80
LARGE_Y = SMALL_Y + 192 + 80
SOCIAL_Y = LARGE_Y + 512 + 80
HEIGHT = SOCIAL_Y + SOCIAL_SIZE[1] + 80
GENERIC = ("serif", "sans-serif", "monospace", "system-ui")
# Each role's contrast is measured on these two grounds, as the palette rules do.
GROUNDS = ("page", "surface")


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
    """Every colour role in each mode with its contrast on page and on surface, as
    the palette rules measure it: a colour with alpha is drawn over surface first,
    and a ratio is rounded down to two places."""
    found: list[dict[str, object]] = []
    for mode, colours in palette.items():
        surface = colours["surface"]
        for role in (*ROLES, *GRADIENT_ROLES):
            if role not in colours:
                continue
            solid = over(colours[role], surface)
            found.append(
                {
                    "mode": mode,
                    "role": role,
                    "colour": colours[role],
                    **{
                        f"contrast_on_{ground}": math.floor(
                            contrast(solid, over(colours[ground], surface)) * 100
                        )
                        / 100
                        for ground in GROUNDS
                    },
                }
            )
    return found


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
    look = with_defaults(brand)
    given = brand.get("fonts")
    body = (
        look["fonts"]["text"]
        if isinstance(given, dict) and "text" in given
        else str(brand.get("font", DEFAULTS["font"]))
    )
    family = family_name(body)
    ink, muted = colours["ink"], colours["ink-muted"]
    logo = pick(files, "logo", dark=dark)
    mark = pick(files, "mark", dark=dark)

    def text(
        x: float, y: float, size: int, fill: str, words: str, weight: int = 400
    ) -> str:
        return _text(x, y, size, fill, words, weight, family=family)

    def image(file: tuple[str, bytes], x: float, y: float, w: float, h: float) -> str:
        return f'<image href="{_uri(*file)}" x="{x}" y="{y}" width="{w}" height="{h}"/>'

    def shown(file: str, size: int, x: int, y: int) -> str:
        # favicon.svg switches on the reader's colour scheme, which resvg does not
        # read, so the scene draws the mark that scheme would show.
        picture = (file, icons[file]) if file != "favicon.svg" else mark
        return (
            image(picture, x, y, size, size)
            + text(x, y + size + 22, 12, ink, file)
            + text(x, y + size + 40, 12, muted, f"{size} px")
        )

    parts = [
        f'<rect width="{WIDTH}" height="{HEIGHT}" fill="{colours["page"]}"/>',
        text(40, 52, 14, muted, f"{mode} mode"),
        f'<rect x="40" y="76" width="1200" height="148" rx="12" '
        f'fill="{colours["surface"]}" stroke="{colours["border"]}"/>',
        image(logo, 68, 100, 280, 46),
        image(mark, 400, 100, 96, 96),
        text(528, 154, 14, muted, "The logo and the mark in this mode"),
        text(
            40,
            SWATCH_Y - 28,
            14,
            muted,
            "Every colour role, with its contrast ratio on page and on surface",
        ),
    ]
    for n, swatch in enumerate(
        each for each in swatches(palette) if each["mode"] == mode
    ):
        x = 40 + (n % SWATCH_COLUMNS) * SWATCH_WIDTH
        y = SWATCH_Y + (n // SWATCH_COLUMNS) * SWATCH_ROW
        ratios = "  ".join(
            f"{ground} {swatch[f'contrast_on_{ground}']:.2f}" for ground in GROUNDS
        )
        parts += [
            f'<rect x="{x}" y="{y}" width="36" height="36" rx="6" '
            f'fill="{swatch["colour"]}" stroke="{colours["input"]}"/>',
            text(x + 46, y + 15, 12, ink, str(swatch["role"]), 500),
            text(x + 46, y + 32, 11, muted, ratios),
        ]
    parts.append(text(40, SMALL_Y - 20, 14, muted, "Icons, at their sizes"))
    x = 40
    for file, size in SMALL:
        parts.append(shown(file, size, x, SMALL_Y))
        x += max(size, 150) + 30
    for n, file in enumerate(LARGE):
        parts.append(shown(file, 512, 40 + n * 552, LARGE_Y))
    width, height = SOCIAL_SIZE
    parts += [
        image(("social.png", icons["social.png"]), 40, SOCIAL_Y, width, height),
        text(40, SOCIAL_Y + height + 22, 12, ink, "social.png"),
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
