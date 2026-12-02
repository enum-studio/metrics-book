import struct
from pathlib import Path

from brand_support import HARBOR, png, svg

from metrics_book.brand.assets import effective
from metrics_book.brand.icons import (
    TILE_CONTRAST,
    TILE_RADIUS,
    generate_icons,
    render_icons,
    tile_colours,
    tile_files,
)
from metrics_book.brand.png import read
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.resolve import resolve

SIZES = {
    "apple-touch-icon.png": (180, 180),
    "icon-192.png": (192, 192),
    "icon-512.png": (512, 512),
    "icon-maskable-512.png": (512, 512),
    "social.png": (1200, 630),
}


def test_every_icon_of_the_spec_is_written_at_its_exact_size(tmp_path: Path) -> None:
    written = generate_icons(effective({}), HARBOR, tmp_path)

    assert written == sorted([*SIZES, "favicon.ico", "favicon.svg"])
    for name, (width, height) in SIZES.items():
        image = read((tmp_path / name).read_bytes())
        assert (image.width, image.height) == (width, height), name


def test_the_ico_holds_a_png_at_16_32_and_48() -> None:
    data = render_icons(effective({}), HARBOR)["favicon.ico"]
    reserved, kind, count = struct.unpack("<HHH", data[:6])
    entries = [
        struct.unpack("<BBBBHHII", data[6 + 16 * n : 22 + 16 * n]) for n in range(count)
    ]

    assert (reserved, kind, count) == (0, 1, 3)
    assert [entry[0] for entry in entries] == [16, 32, 48]
    for entry in entries:
        size, offset = entry[6], entry[7]
        assert read(data[offset : offset + size]).width == entry[0]


def test_the_favicon_is_one_tile_for_light_and_dark_tabs() -> None:
    favicon = render_icons(effective({}), HARBOR)["favicon.svg"].decode()
    accent, ink = HARBOR["light"]["accent"], HARBOR["light"]["accent-ink"]

    # A tab's colour follows the browser, not the page's scheme: no swap.
    assert "prefers-color-scheme" not in favicon
    assert favicon.count("<image") == 1
    assert f'rx="12" fill="{accent}"' in favicon
    assert f'fill="{ink}" mask="url(#mark)"' in favicon


def test_a_project_mark_in_any_colour_is_drawn_in_the_accent_ink() -> None:
    icon = read(render_icons(effective({"mark.svg": svg()}), HARBOR)["icon-192.png"])
    middle = 4 * (96 * 192 + 96)

    # The mark is a blue square; the tile draws its shape in the white ink.
    assert icon.rgba()[middle : middle + 4] == bytes((255, 255, 255, 255))


def test_the_tile_keeps_the_mark_3_to_1_from_its_ground() -> None:
    for name in ("harbor", "bottle", "graphite", "fjord", "iris"):
        for colours in resolve(name).values():
            assert contrast(*tile_colours(colours)) >= TILE_CONTRAST, name
    pale = {"accent": "#256abf", "accent-ink": "#2a6fc4"}

    assert tile_colours(pale) == ("#256abf", "#ffffff")


def solid(rgba: bytes, n: int) -> str:
    return "#" + rgba[4 * n : 4 * n + 3].hex()


def test_the_16px_icon_shows_the_mark_at_full_contrast() -> None:
    data = render_icons(effective({}), HARBOR)["favicon.ico"]
    size, offset = struct.unpack("<II", data[14:22])
    icon = read(data[offset : offset + size])
    rgba = icon.rgba()
    accent = HARBOR["light"]["accent"]
    strong = [
        n
        for n in range(16 * 16)
        if rgba[4 * n + 3] == 255 and contrast(solid(rgba, n), accent) >= TILE_CONTRAST
    ]

    # The frame's four sides and both rules: dozens of pixels, not a blur.
    assert icon.width == 16
    assert len(strong) >= 30, len(strong)


def test_the_site_and_docs_icons_are_drawn_from_the_tokens_tile() -> None:
    root = Path(__file__).resolve().parents[4]
    drawn = tile_files((root / "packages/tokens/tile.svg").read_bytes())

    for folder in ("apps/site/public", "apps/docs/public"):
        for name, data in drawn.items():
            path = root / folder / name
            assert path.read_bytes() == data, (
                f"{path} is stale: uv run python apps/cli/scripts/site_icons.py"
            )


def test_the_projects_tile_has_the_tokens_tiles_corner_and_green() -> None:
    root = Path(__file__).resolve().parents[4]
    tokens = (root / "packages/tokens/tile.svg").read_text()
    bottle = resolve("bottle")["light"]["accent"]

    assert TILE_RADIUS * 32 == 6
    assert f'<rect width="32" height="32" rx="6" fill="{bottle}" />' in tokens


def marked_pixels(data: bytes) -> list[tuple[int, int]]:
    """The coordinates of every pixel that is not the corner's background."""
    image = read(data)
    flat = image.rgba()
    corner = flat[:4]

    return [
        (n % image.width, n // image.width)
        for n in range(image.width * image.height)
        if flat[4 * n : 4 * n + 4] != corner
    ]


def test_the_maskable_mark_sits_inside_the_80_percent_safe_zone() -> None:
    icon = render_icons(effective({}), HARBOR)["icon-maskable-512.png"]
    marked = marked_pixels(icon)

    # Android keeps a circle of 80% of the icon; every mark pixel is inside it.
    assert marked
    assert all(((x - 256) ** 2 + (y - 256) ** 2) ** 0.5 <= 0.4 * 512 for x, y in marked)


def test_the_apple_touch_icon_fills_its_square_with_the_accent() -> None:
    icon = read(render_icons(effective({}), HARBOR)["apple-touch-icon.png"])

    # iOS cuts its own corners, so the corner is the accent, never transparent.
    assert solid(icon.rgba(), 0) == HARBOR["light"]["accent"]
    assert icon.rgba()[3] == 255


def test_a_png_mark_makes_the_same_icons() -> None:
    icons = render_icons(effective({"mark.png": png(512, 512)}), HARBOR)

    assert read(icons["icon-512.png"]).width == 512


def test_a_project_social_image_is_kept_as_it_is() -> None:
    given = png(1200, 630)

    assert render_icons(effective({"social.png": given}), HARBOR)["social.png"] == given


def test_the_social_image_is_drawn_on_the_palettes_page_colour() -> None:
    light = render_icons(effective({}), HARBOR)["social.png"]
    other = {**HARBOR, "light": {**HARBOR["light"], "page": "#fafafa"}}

    assert render_icons(effective({}), other)["social.png"] != light
