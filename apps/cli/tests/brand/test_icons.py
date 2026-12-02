import struct
from pathlib import Path

from brand_support import HARBOR, png, svg

from metrics_book.brand.assets import effective
from metrics_book.brand.icons import generate_icons, render_icons
from metrics_book.brand.png import read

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


def test_the_dark_favicon_has_its_media_query() -> None:
    favicon = render_icons(effective({}), HARBOR)["favicon.svg"].decode()

    assert "prefers-color-scheme:dark" in favicon
    assert favicon.count("<image") == 2


def test_a_mark_with_no_dark_variant_gives_a_favicon_without_a_media_query() -> None:
    favicon = render_icons(effective({"mark.svg": svg()}), HARBOR)["favicon.svg"]

    assert b"prefers-color-scheme" not in favicon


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


def test_the_apple_touch_icon_sits_on_the_palettes_surface() -> None:
    icon = read(render_icons(effective({}), HARBOR)["apple-touch-icon.png"])

    assert icon.rgba()[:4] == bytes((255, 255, 255, 255))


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
