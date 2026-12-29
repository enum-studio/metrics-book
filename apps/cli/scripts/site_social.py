"""Writes the preview image a link to metricsbook.io or its docs shows when it is
shared (og.png, 1200 by 630), and the copy for GitHub's repository social preview
(og-github.png, 1280 by 640), into apps/site/public.

The tile from packages/tokens/tile.svg and the name, the front page's headline
and the address on the left; a crop of the overview screenshot the front page
shows, on the accent's soft green, on the right. Colours come from
packages/tokens/tokens.css and the text is Inter, the variable file the site
serves. resvg reads no WOFF2, so Pillow, whose wheels bundle FreeType, draws the
text and resvg draws the rest, as it draws every icon (site_icons.py). A person
uploads og-github.png in the repository's settings; nothing here does.

Each blog post, glossary term and comparison has a picture of its own too, in
public/og/ under the page's path: its kind and headline, and a post's cover. A
page without one shows og.png, so a new page breaks nothing; run this after you
add or rename one.

With --check it changes nothing, lists what differs, and exits 1 if anything
does.

    uv run python apps/cli/scripts/site_social.py [--check]
"""

import argparse
import io
import re
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import yaml
from PIL import Image, ImageDraw, ImageFont

from metrics_book.brand.raster import image, picture, rasterise

ROOT = Path(__file__).resolve().parents[3]
TILE = ROOT / "packages/tokens/tile.svg"
TOKENS = ROOT / "packages/tokens/tokens.css"
FONT = (
    ROOT
    / "packages/tokens/node_modules/@fontsource-variable/inter/files"
    / "inter-latin-opsz-normal.woff2"
)
SHOT = ROOT / "apps/site/public/shots/overview-2560.webp"
PUBLIC = ROOT / "apps/site/public"
CONTENT = ROOT / "apps/site/src/content"
SIZES = {"og.png": (1200, 630), "og-github.png": (1280, 640)}

NAME = "Metrics Book"
# The front page's h1, in the three lines its balanced wrap gives.
HEADLINE = ("The open-source", "BI platform", "built for agents")
ADDRESS = "metricsbook.io"
# The overview's main column, sidebar left out, in the 2560 capture's pixels.
CROP = (560, 0, 2560, 1600)


# One run of text: x, baseline, words, face and tracking.
Run = tuple[float, float, str, ImageFont.FreeTypeFont, float]


def colours() -> dict[str, str]:
    """The light theme's values: the first declaration of each name in tokens.css."""
    css = TOKENS.read_text()
    found: dict[str, str] = {}
    for name, value in re.findall(r"--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;", css):
        found.setdefault(name, value)
    return found


def font(size: int, weight: int) -> ImageFont.FreeTypeFont:
    """Inter at a size in pixels and a weight, its optical size following the size
    as a browser's does. The basic layout, so a machine with raqm draws the same."""
    loaded = ImageFont.truetype(str(FONT), size, layout_engine=ImageFont.Layout.BASIC)
    loaded.set_variation_by_axes([min(max(size, 14), 32), weight])
    return loaded


def width(text: str, face: ImageFont.FreeTypeFont, tracking: float) -> float:
    return sum(face.getlength(c) + tracking for c in text) - tracking


def layer(size: tuple[int, int], colour: str, runs: Sequence[Run]) -> str:
    """One colour's text as an <image> over the whole picture: each run is
    (x, baseline, text, face, tracking), drawn glyph by glyph for the tracking."""
    mask = Image.new("L", size, 0)
    draw = ImageDraw.Draw(mask)
    for start, baseline, text, face, tracking in runs:
        x = start
        for c in text:
            draw.text((x, baseline), c, fill=255, font=face, anchor="ls")
            x += face.getlength(c) + tracking
    ink = Image.new("RGBA", size, colour)
    ink.putalpha(mask)
    return image("text.png", png(ink), 0, 0, *size)


def png(picture_: Image.Image) -> bytes:
    out = io.BytesIO()
    picture_.save(out, "PNG")
    return out.getvalue()


def draw(size: tuple[int, int]) -> bytes:
    w, h = size
    c = colours()
    margin = round(h * 0.115)

    # The name: the tile, and the wordmark beside it, centred on it.
    tile = 60
    name_face = font(44, 600)
    name_base = margin + tile / 2 + 0.727 * 44 / 2
    # The headline in the left half, the address at the foot.
    # The largest size, up to 72, at which the longest line clears the panel.
    panel_x = round(w * 0.535)
    for head_size in range(72, 40, -2):
        head_face = font(head_size, 600)
        tracking = -0.02 * head_size
        room = panel_x - margin - 48
        if max(width(line, head_face, tracking) for line in HEADLINE) <= room:
            break
    lines = HEADLINE
    leading = round(head_size * 1.12)
    address_face = font(28, 500)
    address_base = h - margin
    first = (h - leading * (len(lines) - 1)) / 2 + 0.727 * head_size / 2 + 8

    # The product on the right: a panel of the accent's soft green running off
    # the right edge, and the screenshot on it running off the right and the foot.
    shot = Image.open(SHOT).convert("RGB").crop(CROP)
    shot_x, shot_y = panel_x + 56, margin + 10
    shot_w = round(w * 0.6)
    shot_h = round(shot_w * shot.height / shot.width)
    shot = shot.resize((shot_w, shot_h), Image.Resampling.LANCZOS)
    radius = 14
    body = (
        f'<rect x="{panel_x}" y="0" width="{w - panel_x}" height="{h}" '
        f'fill="{c["accent-soft"]}"/>'
        f'<defs><clipPath id="shot"><rect x="{shot_x}" y="{shot_y}" '
        f'width="{shot_w}" height="{shot_h}" rx="{radius}"/></clipPath>'
        f'<filter id="lift" x="-10%" y="-10%" width="120%" height="120%">'
        f'<feDropShadow dx="0" dy="8" stdDeviation="14" flood-color="{c["ink"]}" '
        f'flood-opacity="0.10"/></filter></defs>'
        f'<rect x="{shot_x}" y="{shot_y}" width="{shot_w}" height="{shot_h}" '
        f'rx="{radius}" fill="{c["surface"]}" filter="url(#lift)"/>'
        f'<g clip-path="url(#shot)">'
        f"{image('shot.png', png(shot), shot_x, shot_y, shot_w, shot_h)}</g>"
        f'<rect x="{shot_x + 0.5}" y="{shot_y + 0.5}" width="{shot_w - 1}" '
        f'height="{shot_h - 1}" rx="{radius}" fill="none" stroke="{c["line-strong"]}"/>'
        f"{image('tile.svg', TILE.read_bytes(), margin, margin, tile, tile)}"
        + layer(
            size,
            c["ink"],
            [(margin + tile + 18, name_base, NAME, name_face, -0.01 * 44)]
            + [
                (margin, first + i * leading, line, head_face, tracking)
                for i, line in enumerate(lines)
            ],
        )
        + layer(size, c["ink-3"], [(margin, address_base, ADDRESS, address_face, 0)])
    )
    return rasterise(picture(w, h, body, c["bg"]), w, h)


def wrap(
    text: str, face: ImageFont.FreeTypeFont, tracking: float, room: float
) -> list[str]:
    """The text's words in lines no wider than the room, one word at the least."""
    lines: list[str] = []
    for word in text.split():
        joined = f"{lines[-1]} {word}" if lines else word
        if lines and width(joined, face, tracking) <= room:
            lines[-1] = joined
        else:
            lines.append(word)
    return lines


def fitted(
    text: str, sizes: range, room: float, most: int
) -> tuple[int, ImageFont.FreeTypeFont, list[str]]:
    """The largest of the sizes at which the text takes at most `most` lines."""
    for size in sizes:
        face = font(size, 600)
        tracking = -0.02 * size
        lines = wrap(text, face, tracking, room)
        if len(lines) <= most and all(
            width(line, face, tracking) <= room for line in lines
        ):
            return size, face, lines
    raise SystemExit(f"{text!r} does not fit a picture")


def draw_page(kind: str, headline: str, cover: dict[str, str] | None) -> bytes:
    """One page's picture: the name, the page's kind and headline, and beside
    them a post's cover, its one figure and what it is, as /blog/ shows it."""
    w, h = SIZES["og.png"]
    c = colours()
    margin = round(h * 0.115)
    tile = 48
    panel_x = 780 if cover else w
    room = (panel_x - margin - 56) if cover else (w - 2 * margin)
    size, face, lines = fitted(headline, range(64, 35, -2), room, 4)
    leading = round(size * 1.14)
    kind_face = font(28, 600)
    first = (h - leading * (len(lines) - 1)) / 2 + 0.727 * size / 2 + 14
    ink: list[Run] = [
        (margin + tile + 16, margin + tile / 2 + 13, NAME, font(36, 600), -0.36)
    ]
    ink += [
        (margin, first + i * leading, line, face, -0.02 * size)
        for i, line in enumerate(lines)
    ]
    accent = [(margin, first - 0.727 * size - 30, kind, kind_face, 0)]
    quiet: list[Run] = [(margin, h - margin, ADDRESS, font(28, 500), 0)]
    body = image("tile.svg", TILE.read_bytes(), margin, margin, tile, tile)
    if cover:
        card_x, card_w, pad = panel_x + 36, w - panel_x - 72, 28
        inner = card_w - 2 * pad
        big_size, big, big_lines = fitted(cover["text"], range(48, 21, -2), inner, 3)
        small = font(24, 400)
        notes = wrap(cover["note"], small, 0, inner)
        card_h = 2 * pad + round(big_size * 1.2) * len(big_lines) + 16 + 34 * len(notes)
        card_y = (h - card_h) / 2
        body += (
            f'<rect x="{panel_x}" y="0" width="{w - panel_x}" height="{h}" '
            f'fill="{c["accent-soft"]}"/>'
            f'<rect x="{card_x}" y="{card_y:g}" width="{card_w}" height="{card_h}" '
            f'rx="14" fill="{c["surface"]}" stroke="{c["line-strong"]}"/>'
        )
        baseline = card_y + pad + big_size * 0.9
        for line in big_lines:
            ink.append((card_x + pad, baseline, line, big, -0.02 * big_size))
            baseline += round(big_size * 1.2)
        for i, line in enumerate(notes):
            quiet.append((card_x + pad, baseline + 4 + i * 34, line, small, 0))
    body += (
        layer((w, h), c["ink"], ink)
        + layer((w, h), c["accent"], accent)
        + layer((w, h), c["ink-3"], quiet)
    )
    drawn = Image.open(io.BytesIO(rasterise(picture(w, h, body, c["bg"]), w, h)))
    return png(drawn.convert("RGB").quantize(128, dither=Image.Dither.NONE))


def front(path: Path, *keys: str) -> dict[str, Any]:
    """These fields from the head of a page's MDX file, each read on its own:
    the site's YAML 1.2 takes lines of other fields that PyYAML refuses."""
    head = path.read_text().split("---\n", 2)[1]
    found: dict[str, Any] = {}
    for key in keys:
        block = re.search(rf"^{key}:.*\n(?:[ \t]+.*\n)*", head, re.M)
        if block:
            found |= yaml.safe_load(block[0])
    return found


def wanted_pages() -> dict[Path, bytes]:
    """The pictures of the written pages, by path."""
    files = {}
    for path in sorted(CONTENT.glob("*/*.mdx")):
        folder = path.parent.name
        keys = ("title", "topic", "headline", "cover", "shelf", "eyebrow")
        page = front(path, *keys)
        if folder == "blog":
            drawn = draw_page(page["topic"], page["headline"], page["cover"])
        elif folder == "glossary":
            kind = f"Glossary: {page['shelf']}"
            drawn = draw_page(kind, page["title"], None)
        else:
            drawn = draw_page(page["eyebrow"], page["headline"], None)
        files[PUBLIC / "og" / folder / f"{path.stem}.png"] = drawn
    return files


def wanted() -> dict[Path, bytes]:
    """Every file this script writes, by path, with what it holds."""
    if not FONT.is_file():
        raise SystemExit(f"{FONT.relative_to(ROOT)} is missing: pnpm install")
    return {PUBLIC / name: draw(size) for name, size in SIZES.items()}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--check", action="store_true", help="change nothing")
    check = parser.parse_args().check
    files = wanted() | wanted_pages()
    stale = [
        p for p, data in files.items() if not p.is_file() or p.read_bytes() != data
    ]
    for path in stale:
        print(path.relative_to(ROOT))
        if not check:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(files[path])
    return 1 if check and stale else 0


if __name__ == "__main__":
    sys.exit(main())
