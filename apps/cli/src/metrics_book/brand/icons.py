"""Every icon, made from the mark (docs/design/brand.md, "Icons, made from the
mark"). `mb build` calls generate_icons; nobody draws sixteen sizes by hand.

resvg draws the SVG, so the output is the same on every machine that has the
pinned wheel. The mark and the logo are embedded as images, which also lets a
PNG mark take the same path as an SVG one."""

import re
import struct
from collections.abc import Mapping
from pathlib import Path

from metrics_book.brand import SOCIAL, BrandError
from metrics_book.brand.assets import pick
from metrics_book.brand.check import check_brand
from metrics_book.brand.raster import image, picture, rasterise
from metrics_book.palettes import Palette
from metrics_book.palettes.colour import contrast

ICO_SIZES = (16, 32, 48)
PNG_ICONS = {"icon-192.png": 192, "icon-512.png": 512}
APPLE_TOUCH = ("apple-touch-icon.png", 180)
MASKABLE = ("icon-maskable-512.png", 512)
SOCIAL_SIZE = (1200, 630)
# Every icon is the tile: the mark in the palette's `accent-ink` on a square of
# its `accent`, one drawing for light and dark tabs alike. A tab's colour follows
# the browser's theme or the site's tint, never the page's colour scheme, so a
# bare mark that swaps on prefers-color-scheme can vanish into it; the tile
# brings its own ground. The corner and the mark's share are those of
# packages/tokens/tile.svg, metricsbook.io's favicon: the core's mark, drawn at
# TILE_SHARE, lands its frame where the tile's sits (7 to 25 of 32).
TILE_RADIUS = 6 / 32
TILE_SHARE = 0.73
# At 16px the frame's lines would blur over two pixels, so that size draws the
# mark larger: the core's frame then runs from pixel 2 to 14, its lines nearly a
# whole pixel wide, with the tile two pixels round it.
SMALL_SHARE = 0.975
# The maskable mark sits inside a circle of 80% of the icon (Android's safe
# zone), so its square is 80% / sqrt(2) = 0.565. Android and iOS cut their own
# corners, so those two are square; their ground still runs to the edge.
MASKABLE_SHARE = 0.56
LOGO_SHARE = (0.6, 0.5)
# Mark and tile are at least this far apart. A palette's accent-ink already
# passes 4.5:1 on its accent; this keeps an unchecked palette from drawing a
# mark nobody can see.
TILE_CONTRAST = 3.0


def tile_colours(colours: Mapping[str, str]) -> tuple[str, str]:
    """The tile's ground and the mark's colour: the accent and its ink, or white
    or black on the accent when its ink falls under TILE_CONTRAST."""
    accent, ink = colours["accent"][:7], colours["accent-ink"][:7]
    if contrast(ink, accent) < TILE_CONTRAST:
        ink = max(("#ffffff", "#000000"), key=lambda c: contrast(c, accent))
    return accent, ink


def tile(
    mark: tuple[str, bytes],
    size: int,
    colours: tuple[str, str],
    *,
    share: float = TILE_SHARE,
    rounded: bool = True,
) -> str:
    """The tile as SVG markup. The mark is drawn as its shape alone, filled with
    the ink through an alpha mask, so a mark in any colour, SVG or PNG, reads on
    the accent; a detail meant to show must be cut out of the mark, not painted
    over it."""
    ground, ink = colours
    side = size * share
    offset = (size - side) / 2
    radius = f' rx="{size * TILE_RADIUS:g}"' if rounded else ""
    body = (
        f'<mask id="mark" mask-type="alpha" maskUnits="userSpaceOnUse" '
        f'x="0" y="0" width="{size}" height="{size}">'
        f"{image(*mark, offset, offset, side, side)}</mask>"
        f'<rect width="{size}" height="{size}"{radius} fill="{ground}"/>'
        f'<rect width="{size}" height="{size}" fill="{ink}" mask="url(#mark)"/>'
    )
    return picture(size, size, body)


def _tile_png(
    mark: tuple[str, bytes],
    size: int,
    colours: tuple[str, str],
    *,
    share: float = TILE_SHARE,
    rounded: bool = True,
) -> bytes:
    drawn = tile(mark, size, colours, share=share, rounded=rounded)
    return rasterise(drawn, size, size)


def ico(images: list[bytes]) -> bytes:
    """An ICO of PNGs at ICO_SIZES, in that order."""
    offset = 6 + 16 * len(images)
    header, entries = struct.pack("<HHH", 0, 1, len(images)), b""
    for size, drawn in zip(ICO_SIZES, images, strict=True):
        entries += struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(drawn), offset)
        offset += len(drawn)
    return header + entries + b"".join(images)


def tile_files(svg: bytes) -> dict[str, bytes]:
    """The ICO and the Apple touch icon of a finished tile drawing, such as
    packages/tokens/tile.svg: what metricsbook.io and the docs serve beside it
    (apps/cli/scripts/site_icons.py writes them)."""
    text = svg.decode()
    images = [rasterise(text, size, size) for size in ICO_SIZES]
    # iOS cuts its own corners and paints a transparent one black, so the touch
    # icon is the tile on a square of its own ground: its first fill.
    found = re.search(r'fill="(#[0-9a-fA-F]{6})"', text)
    ground = found.group(1) if found else None
    name, size = APPLE_TOUCH
    square = picture(size, size, image("tile.svg", svg, 0, 0, size, size), ground)
    return {"favicon.ico": ico(images), name: rasterise(square, size, size)}


def render_icons(files: Mapping[str, bytes], palette: Palette) -> dict[str, bytes]:
    """Every icon of the spec's table by file name.

    files is what brand.assets.effective returned and palette the resolved one:
    every icon is the light mark on the light `accent` (the dark ones for a
    project of dark mode only), and the social image sits on the `page`.
    Raises BrandError if any file fails its checks: resvg reads what an <image>
    names, so it is never given a file the checks have not passed.
    """
    if refusals := [
        c.refusal() for c in check_brand({}, files, palette) if not c.passed
    ]:
        raise BrandError(refusals)
    first = next(iter(palette))
    mode = "light" if "light" in palette else first
    mark = pick(files, "mark", dark=mode == "dark")
    colours = tile_colours(palette[mode])
    page = palette[first]["page"]
    small = _tile_png(mark, ICO_SIZES[0], colours, share=SMALL_SHARE)
    icons: dict[str, bytes] = {
        "favicon.svg": tile(mark, 64, colours).encode(),
        "favicon.ico": ico(
            [small, *(_tile_png(mark, size, colours) for size in ICO_SIZES[1:])]
        ),
        APPLE_TOUCH[0]: _tile_png(mark, APPLE_TOUCH[1], colours, rounded=False),
        MASKABLE[0]: _tile_png(
            mark, MASKABLE[1], colours, share=MASKABLE_SHARE, rounded=False
        ),
    }
    icons |= {name: _tile_png(mark, size, colours) for name, size in PNG_ICONS.items()}
    if SOCIAL in files:
        icons[SOCIAL] = files[SOCIAL]
    else:
        width, height = SOCIAL_SIZE
        box_w, box_h = width * LOGO_SHARE[0], height * LOGO_SHARE[1]
        logo = image(
            *pick(files, "logo", dark=first == "dark"),
            (width - box_w) / 2,
            (height - box_h) / 2,
            box_w,
            box_h,
        )
        icons[SOCIAL] = rasterise(picture(width, height, logo, page), width, height)
    return icons


def generate_icons(
    files: Mapping[str, bytes], palette: Palette, directory: Path
) -> list[str]:
    """Writes every icon into directory; returns the names written."""
    directory.mkdir(parents=True, exist_ok=True)
    icons = render_icons(files, palette)
    for name, data in icons.items():
        (directory / name).write_bytes(data)
    return sorted(icons)
