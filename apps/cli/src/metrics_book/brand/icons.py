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
from metrics_book.brand.assets import effective, pick
from metrics_book.brand.check import check_brand
from metrics_book.brand.png import read as read_png
from metrics_book.brand.raster import image, picture, rasterise
from metrics_book.brand.svg import size_of
from metrics_book.output import codes
from metrics_book.output.result import Check
from metrics_book.palettes import Palette
from metrics_book.palettes.colour import contrast

ICO_SIZES = (16, 32, 48)
PNG_ICONS = {"icon-192.png": 192, "icon-512.png": 512}
APPLE_TOUCH = ("apple-touch-icon.png", 180)
MASKABLE = ("icon-maskable-512.png", 512)
SOCIAL_SIZE = (1200, 630)
# The icons come from the project's own mark, else its own logo, else the
# core's mark. The icons' core mark is the tile: its line shape in the palette's
# `accent-ink` on a square of its `accent`, one drawing for light and dark tabs
# alike. A tab's colour follows
# the browser's theme or the site's tint, never the page's colour scheme, so a
# bare mark that swaps on prefers-color-scheme can vanish into it; the tile
# brings its own ground. The corner and the mark's share are those of
# packages/tokens/tile.svg, metricsbook.io's favicon: the core's mark, drawn at
# TILE_SHARE, lands its frame where the tile's sits (7 to 25 of 32).
TILE_RADIUS = 6 / 32
# The line shape of the mark (packages/tokens/mark.svg), the one the icons mask
# with: only its alpha is used, so its colour does not matter. The core's own
# mark file is the tile itself, which a mask would turn into a solid square.
CORE_LINES = (
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 52 52">'
    b'<rect x="7.579" y="7.579" width="36.842" height="36.842" fill="none" '
    b'stroke="#000000" stroke-width="3.158" />'
    b'<rect x="12.316" y="15.474" width="18.947" height="3.158" fill="#000000" />'
    b'<rect x="12.316" y="27.053" width="10.526" height="3.158" fill="#000000" />'
    b"</svg>"
)
TILE_SHARE = 0.73
# At 16px the frame's lines would blur over two pixels, so that size draws the
# mark larger: the core's frame then runs from pixel 2 to 14, its lines nearly a
# whole pixel wide, with the tile two pixels round it.
SMALL_SHARE = 0.975
# The maskable mark sits inside a circle of 80% of the icon (Android's safe
# zone), so its square is 80% / sqrt(2) = 0.565. Android and iOS cut their own
# corners, so those two are square; their ground still runs to the edge.
MASKABLE_SHARE = 0.56
# A project's own mark or logo keeps its own colours, contained in the square on
# the palette's light `surface`, a little larger than the core's mark because it
# brings no frame of its own; at 16px larger still.
OWN_SHARE = 0.8
OWN_SMALL_SHARE = 0.94
# A logo wider than this, drawn into a 16px square, is a smear: the check warns.
WIDE_LOGO = 2.0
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
    """The tile as SVG markup. With an ink, the mark is drawn as its shape
    alone, filled with the ink through an alpha mask, so the core's mark reads on
    the accent. Without one, the art is drawn as it is, in its own colours,
    contained in the square: a wide logo fits its width."""
    ground, ink = colours
    side = size * share
    offset = (size - side) / 2
    radius = f' rx="{size * TILE_RADIUS:g}"' if rounded else ""
    art = image(*mark, offset, offset, side, side)
    body = f'<rect width="{size}" height="{size}"{radius} fill="{ground}"/>'
    if ink:
        body = (
            f'<mask id="mark" mask-type="alpha" maskUnits="userSpaceOnUse" '
            f'x="0" y="0" width="{size}" height="{size}">{art}</mask>{body}'
            f'<rect width="{size}" height="{size}" fill="{ink}" mask="url(#mark)"/>'
        )
    else:
        body += art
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


def icon_source(
    files: Mapping[str, bytes], palette: Palette
) -> tuple[str, tuple[str, bytes]]:
    """What the icons are drawn from, and whose it is: the project's own mark
    ("mark"), else its own logo ("logo"), else the core's mark ("core"). files
    is what brand.assets.effective returned, so a file equal to one of the
    core's, plain or coloured for this palette, is the core's."""
    first = next(iter(palette))
    dark = ("light" if "light" in palette else first) == "dark"
    core = {*effective({}).items(), *effective({}, palette).items()}
    for role in ("mark", "logo"):
        found = pick(files, role, dark=dark)
        if found not in core:
            return role, found
    return "core", ("mark.svg", CORE_LINES)


def ratio(name: str, data: bytes) -> float | None:
    if name.endswith(".svg"):
        size = size_of(data)
        return size[0] / size[1] if size else None
    picture = read_png(data)
    return picture.width / picture.height


def icon_warnings(files: Mapping[str, bytes]) -> list[Check]:
    """A warning, never a refusal, when the icons come from a logo wider than
    WIDE_LOGO: files is the project's own, as brand.assets.project_files reads
    them. A broken file is left to check_brand, which refuses it."""
    if any(Path(name).stem in ("mark", "mark-dark") for name in files):
        return []
    logos = [name for name in files if Path(name).stem == "logo"]
    if not logos:
        return []
    try:
        shape = ratio(logos[0], files[logos[0]])
    except (ValueError, SyntaxError, ZeroDivisionError):
        return []
    if shape is None or shape <= WIDE_LOGO:
        return []
    return [
        Check(
            codes.BRAND_ICON_WIDE_LOGO,
            f"brand/{logos[0]}",
            f"{shape:.1f}:1",
            f"icons drawn from a logo at most {WIDE_LOGO:g}:1, or from a square mark",
            False,
            "add a square mark, which every icon is then drawn from: "
            "mb brand mark <file>",
        )
    ]


def render_icons(files: Mapping[str, bytes], palette: Palette) -> dict[str, bytes]:
    """Every icon of the spec's table by file name.

    files is what brand.assets.effective returned and palette the resolved one.
    Every icon comes from icon_source, in the light mode (the dark one for a
    project of dark mode only): the core's mark as the accent tile, a project's
    own mark or logo in its own colours on the `surface`. The social image sits
    on the `page`.
    Raises BrandError if any file fails its checks: resvg reads what an <image>
    names, so it is never given a file the checks have not passed.
    """
    # The core's tile brings its own ground, so it is not held to the surface.
    core = {*effective({}).items(), *effective({}, palette).items()}
    own = {name: data for name, data in files.items() if (name, data) not in core}
    if refusals := [c.refusal() for c in check_brand({}, own, palette) if not c.passed]:
        raise BrandError(refusals)
    first = next(iter(palette))
    mode = "light" if "light" in palette else first
    source, mark = icon_source(files, palette)
    if source == "core":
        colours = tile_colours(palette[mode])
        share, small_share = TILE_SHARE, SMALL_SHARE
    else:
        colours = (palette[mode]["surface"][:7], "")
        share, small_share = OWN_SHARE, OWN_SMALL_SHARE
    page = palette[first]["page"]

    def drawn(size: int, at: float = share, *, rounded: bool = True) -> bytes:
        return _tile_png(mark, size, colours, share=at, rounded=rounded)

    icons: dict[str, bytes] = {
        "favicon.svg": tile(mark, 64, colours, share=share).encode(),
        "favicon.ico": ico(
            [drawn(ICO_SIZES[0], small_share)] + [drawn(size) for size in ICO_SIZES[1:]]
        ),
        APPLE_TOUCH[0]: drawn(APPLE_TOUCH[1], rounded=False),
        MASKABLE[0]: drawn(MASKABLE[1], MASKABLE_SHARE, rounded=False),
    }
    icons |= {name: drawn(size) for name, size in PNG_ICONS.items()}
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
