import json
import struct
from pathlib import Path

import pytest
from brand_support import HARBOR, make_project, png, svg

from metrics_book.brand.__main__ import main as brand_main
from metrics_book.brand.assets import effective, project_files
from metrics_book.brand.icons import (
    TILE_CONTRAST,
    TILE_RADIUS,
    generate_icons,
    icon_source,
    icon_warnings,
    render_icons,
    tile_colours,
    tile_files,
)
from metrics_book.brand.png import read
from metrics_book.output import codes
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


def pixel(data: bytes, x: int, y: int) -> bytes:
    icon = read(data)
    n = 4 * (y * icon.width + x)
    return icon.rgba()[n : n + 4]


BLUE = bytes((42, 120, 214, 255))
WHITE = bytes((255, 255, 255, 255))


def logo(width: int, colour: str = "#2a78d6") -> bytes:
    return svg(width, 10, f'<rect width="{width}" height="10" fill="{colour}"/>')


def test_no_files_give_the_core_tile() -> None:
    assert icon_source(effective({}, HARBOR), HARBOR)[0] == "core"


def test_a_project_mark_keeps_its_own_colours_on_the_surface() -> None:
    files = effective({"mark.svg": svg(), "logo.svg": logo(40)}, HARBOR)
    icon = render_icons(files, HARBOR)["icon-192.png"]

    assert icon_source(files, HARBOR) == ("mark", ("mark.svg", svg()))
    # The blue square stays blue, on the white surface, not an ink silhouette.
    assert pixel(icon, 96, 96) == BLUE
    assert pixel(icon, 10, 96) == WHITE
    assert "mask" not in render_icons(files, HARBOR)["favicon.svg"].decode()


def test_a_project_with_only_a_logo_gets_icons_drawn_from_it() -> None:
    files = effective({"logo.svg": logo(20)}, HARBOR)
    icons = render_icons(files, HARBOR)
    other = render_icons(effective({"logo.svg": logo(20, "#1f9e6e")}, HARBOR), HARBOR)

    assert icon_source(files, HARBOR)[0] == "logo"
    assert pixel(icons["icon-192.png"], 96, 96) == BLUE
    # A changed logo changes every tab.
    assert icons["favicon.svg"] != other["favicon.svg"]
    assert icons["favicon.ico"] != other["favicon.ico"]


def test_a_logo_wider_than_2_to_1_warns_and_a_mark_silences_it() -> None:
    (warning,) = icon_warnings({"logo.svg": logo(40)})

    assert warning.code == codes.BRAND_ICON_WIDE_LOGO
    assert warning.value == "4.0:1"
    assert "mb brand mark" in (warning.suggestion or "")
    assert icon_warnings({"logo.svg": logo(20)}) == []
    assert icon_warnings({"logo.svg": logo(40), "mark.svg": svg()}) == []
    assert icon_warnings({"logo.svg": logo(40), "mark-dark.svg": svg()}) == []
    assert icon_warnings({}) == []


def test_a_photo_named_like_a_mark_does_not_hide_the_wide_logo_warning() -> None:
    (warning,) = icon_warnings({"logo.svg": logo(40), "market.jpg": b"photo"})

    assert warning.code == codes.BRAND_ICON_WIDE_LOGO


def test_mb_check_shows_the_wide_logo_as_a_warning_that_passes(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = make_project(tmp_path, {"logo.svg": logo(40)})

    assert brand_main([str(root / "brand/logo.svg")]) == 0
    found = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    # This logo is too weak for a sidebar in the brand's colour, which says so too.
    (finding,) = [each for each in found if each["code"] != codes.BRAND_RAIL_LOGO]
    assert finding["severity"] == "warning"
    assert finding["code"] == codes.BRAND_ICON_WIDE_LOGO
    assert finding["file"] == "brand/logo.svg"
    # mb build reads the same files and reports the same warning in its details.
    assert icon_warnings(project_files(root))[0].code == codes.BRAND_ICON_WIDE_LOGO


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
