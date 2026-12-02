"""Every icon, made from the mark (docs/design/brand.md, "Icons, made from the
mark"). `mb build` calls generate_icons; nobody draws sixteen sizes by hand.

resvg draws the SVG, so the output is the same on every machine that has the
pinned wheel. The mark and the logo are embedded as images, which also lets a
PNG mark take the same path as an SVG one."""

import struct
from collections.abc import Mapping
from pathlib import Path

from metrics_book.brand import SOCIAL, BrandError
from metrics_book.brand.assets import pick
from metrics_book.brand.check import check_brand
from metrics_book.brand.raster import image, picture, rasterise
from metrics_book.palettes import Palette

ICO_SIZES = (16, 32, 48)
PNG_ICONS = {"icon-192.png": 192, "icon-512.png": 512}
APPLE_TOUCH = ("apple-touch-icon.png", 180)
MASKABLE = ("icon-maskable-512.png", 512)
SOCIAL_SIZE = (1200, 630)
# The mark's share of the square, by use. The maskable mark sits inside a circle of
# 80% of the icon (Android's safe zone), so its square is 80% / sqrt(2) = 0.565.
APPLE_SHARE = 0.7
MASKABLE_SHARE = 0.56
LOGO_SHARE = (0.6, 0.5)
FAVICON_DARK = (
    "<style>.d{display:none}@media (prefers-color-scheme:dark)"
    "{.l{display:none}.d{display:inline}}</style>"
)


def _on_square(
    mark: tuple[str, bytes], size: int, share: float, background: str | None
) -> bytes:
    side = size * share
    offset = (size - side) / 2
    body = image(*mark, offset, offset, side, side)
    return rasterise(picture(size, size, body, background), size, size)


def _ico(mark: tuple[str, bytes]) -> bytes:
    images = [_on_square(mark, size, 1, None) for size in ICO_SIZES]
    offset = 6 + 16 * len(images)
    header, entries = struct.pack("<HHH", 0, 1, len(images)), b""
    for size, drawn in zip(ICO_SIZES, images, strict=True):
        entries += struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(drawn), offset)
        offset += len(drawn)
    return header + entries + b"".join(images)


def render_icons(files: Mapping[str, bytes], palette: Palette) -> dict[str, bytes]:
    """Every icon of the spec's table by file name.

    files is what brand.assets.effective returned and palette the resolved one:
    the icons sit on its `surface`, and the social image on its `page`.
    Raises BrandError if any file fails its checks: resvg reads what an <image>
    names, so it is never given a file the checks have not passed.
    """
    if refusals := [
        c.refusal() for c in check_brand({}, files, palette) if not c.passed
    ]:
        raise BrandError(refusals)
    # A project that offers dark mode only draws its icons from the dark mark, on
    # the dark surface; the light variant is the one a project of both modes has.
    first = next(iter(palette))
    light = pick(files, "mark", dark=first == "dark")
    dark = pick(files, "mark", dark="dark" in palette)
    surface, page = palette[first]["surface"], palette[first]["page"]
    favicon = image(*light, 0, 0, 64, 64).replace("<image", '<image class="l"')
    if dark != light:
        favicon = (
            FAVICON_DARK
            + favicon
            + image(*dark, 0, 0, 64, 64).replace("<image", '<image class="d"')
        )
    icons: dict[str, bytes] = {
        "favicon.svg": picture(64, 64, favicon).encode(),
        "favicon.ico": _ico(light),
        APPLE_TOUCH[0]: _on_square(light, APPLE_TOUCH[1], APPLE_SHARE, surface),
        MASKABLE[0]: _on_square(light, MASKABLE[1], MASKABLE_SHARE, surface),
    }
    icons |= {
        name: _on_square(light, size, 1, None) for name, size in PNG_ICONS.items()
    }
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
