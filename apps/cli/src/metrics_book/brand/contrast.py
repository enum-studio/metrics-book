"""How a mark or a logo stands against the palette's surface, measured on what it
draws: the file is drawn small with resvg, and the contrast of each opaque pixel is
the palette core's, so the number is the one the palette checks use."""

import math

from metrics_book.brand.png import read
from metrics_book.brand.raster import image, picture, rasterise
from metrics_book.brand.svg import size_of
from metrics_book.palettes.colour import contrast

WIDTH = 128
# Alpha at least this is opaque: the anti-aliased edge of a shape is not measured.
OPAQUE = 230


def measure(name: str, data: bytes, surface: str) -> tuple[float, str] | None:
    """The median contrast on surface of the opaque pixels of the file, and the
    colour of a pixel at that median; None when it draws nothing opaque."""
    if name.endswith(".svg"):
        width, height = size_of(data) or (1, 1)
    else:
        found = read(data)
        width, height = found.width, found.height
    rows = max(1, round(WIDTH * height / width))
    body = image(name, data, 0, 0, WIDTH, rows)
    flat = read(rasterise(picture(WIDTH, rows, body), WIDTH, rows)).rgba()
    opaque = [
        f"#{flat[at]:02x}{flat[at + 1]:02x}{flat[at + 2]:02x}"
        for at in range(0, len(flat), 4)
        if flat[at + 3] >= OPAQUE
    ]
    if not opaque:
        return None
    ratios = {colour: contrast(colour, surface) for colour in set(opaque)}
    ordered = sorted(opaque, key=ratios.__getitem__)
    middle = ordered[(len(ordered) - 1) // 2]
    return math.floor(ratios[middle] * 100) / 100, middle
