import copy
import re

import pytest
from brand_support import png, svg

from metrics_book.assets import ASSETS
from metrics_book.brand import FONTS
from metrics_book.brand.assets import effective, read_folder
from metrics_book.brand.check import check_brand
from metrics_book.output import codes
from metrics_book.output.result import Check
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.resolve import CORE, resolve


def failed(settings: dict[str, str], files: dict[str, bytes]) -> dict[str, Check]:
    return {c.code: c for c in check_brand(settings, files) if not c.passed}


def test_the_core_defaults_pass_every_check() -> None:
    defaults = read_folder(ASSETS / "brand")

    assert not failed({}, defaults)
    assert set(effective({})) == {
        "logo.svg",
        "logo-dark.svg",
        "mark.svg",
        "mark-dark.svg",
    }


@pytest.mark.parametrize(
    ("settings", "code", "suggestion"),
    [
        ({"name": ""}, codes.NAME_LENGTH, "write at least one character"),
        ({"name": "A" * 41}, codes.NAME_LENGTH, "A" * 40),
        ({"name": "Acme\x07"}, codes.NAME_CONTROL, "Acme"),
        ({"font": "inter-tight"}, codes.FONT_UNKNOWN, "inter"),
        ({"locale": "da_DK"}, codes.LOCALE_INVALID, "da-DK"),
        ({"locale": "Danish"}, codes.LOCALE_INVALID, "en-GB"),
        ({"locale": "xx"}, codes.LOCALE_INVALID, "en-GB"),
        ({"locale": "da-XX"}, codes.LOCALE_INVALID, "da-DK"),
        ({"locale": "da-DKK"}, codes.LOCALE_INVALID, "da-DK"),
        ({"font": "plex"}, codes.FONT_UNKNOWN, "ibm-plex-sans"),
        ({"font": "zzz"}, codes.FONT_UNKNOWN, "inter"),
        ({"currency": "dkk"}, codes.CURRENCY_UNKNOWN, "DKK"),
        ({"currency": "DKR"}, codes.CURRENCY_UNKNOWN, "DKK"),
        ({"week_starts": "mon"}, codes.WEEK_STARTS_UNKNOWN, "monday"),
        ({"time_zone": "Asia/Tokio"}, codes.TIME_ZONE_UNKNOWN, "Asia/Tokyo"),
        ({"time_zone": "CEST"}, codes.TIME_ZONE_UNKNOWN, "UTC"),
        ({"time_zone": "tokyo"}, codes.TIME_ZONE_UNKNOWN, "Asia/Tokyo"),
        (
            {"support": "intranet.acme.example"},
            codes.SUPPORT_INVALID,
            "https://intranet.acme.example",
        ),
        (
            {"support": "http://intranet.acme.example/help"},
            codes.SUPPORT_INVALID,
            "https://intranet.acme.example/help",
        ),
        ({"support": "ftp://intranet.acme.example"}, codes.SUPPORT_INVALID, None),
        ({"support": "javascript:alert(1)"}, codes.SUPPORT_INVALID, None),
        # A mail header or a host the reader does not see.
        (
            {"support": "help@acme.example?bcc=spy%40evil.example"},
            codes.SUPPORT_INVALID,
            None,
        ),
        ({"support": "a%0D%0ABcc%3Ax@evil.example"}, codes.SUPPORT_INVALID, None),
        ({"support": "https://good\\evil.example/"}, codes.SUPPORT_INVALID, None),
        ({"support": "help@acme.example#x"}, codes.SUPPORT_INVALID, None),
        ({"support": "a&b=c@acme.example"}, codes.SUPPORT_INVALID, None),
        (
            {"support": "https://metrics.acme.example@evil.example/help"},
            codes.SUPPORT_INVALID,
            None,
        ),
        ({"support": "https://user:pw@acme.example/help"}, codes.SUPPORT_INVALID, None),
    ],
)
def test_a_bad_setting_is_refused_with_a_fix(
    settings: dict[str, str], code: str, suggestion: str | None
) -> None:
    refusal = failed(settings, {})[code]

    assert refusal.field == f"brand.{next(iter(settings))}"
    assert refusal.suggestion == suggestion


def test_good_settings_pass_and_report_what_they_measured() -> None:
    settings = {"name": "Acme Metrics", "font": "ibm-plex-sans", "locale": "da-DK"}
    settings |= {
        "currency": "DKK",
        "week_starts": "monday",
        "time_zone": "Asia/Tokyo",
        "support": "help@acme.example",
    }
    checks = check_brand(settings, {})

    assert all(check.passed for check in checks)
    assert any(
        c.value == "12 characters" and c.rule == "1 to 40 characters" for c in checks
    )


@pytest.mark.parametrize(
    "tag", ["da", "da-DK", "en-GB", "pt-BR", "zh-Hant-TW", "es-419"]
)
def test_a_locale_that_cldr_knows_passes(tag: str) -> None:
    assert not failed({"locale": tag}, {})


@pytest.mark.parametrize(
    "tag", ["xx", "xx-YY", "da-XX", "en-ZZ", "d", "da_DK", "DA-dk"]
)
def test_a_locale_that_cldr_does_not_know_is_refused_with_one_it_does(
    tag: str,
) -> None:
    refusal = failed({"locale": tag}, {})[codes.LOCALE_INVALID]

    assert refusal.suggestion is not None
    assert not failed({"locale": refusal.suggestion}, {})


def test_an_unknown_font_lists_the_five_and_suggests_one() -> None:
    refusal = failed({"font": "comic-sans"}, {})[codes.FONT_UNKNOWN]

    assert all(name in refusal.rule for name in FONTS) and len(FONTS) == 5
    assert refusal.suggestion in FONTS


def test_a_mark_that_is_not_square_is_refused() -> None:
    refusal = failed({}, {"mark.svg": svg(100, 60)})[codes.MARK_NOT_SQUARE]

    assert (refusal.value, refusal.suggestion) == ("100 x 60", "crop to 60 x 60")
    assert not failed({}, {"mark.svg": svg(100, 101)})


def test_a_png_mark_is_square_and_at_least_512_pixels() -> None:
    assert codes.PNG_TOO_SMALL in failed({}, {"mark.png": png(256, 256)})
    assert codes.MARK_NOT_SQUARE in failed({}, {"mark.png": png(512, 600)})
    assert not failed({}, {"mark.png": png(512, 512)})


def test_a_png_logo_is_at_least_200_pixels_tall() -> None:
    refusal = failed({}, {"logo.png": png(600, 100)})[codes.PNG_TOO_SMALL]

    assert refusal.value == "100 px height"
    assert not failed({}, {"logo.png": png(600, 200)})


def test_a_social_image_is_1200_by_630() -> None:
    assert (
        failed({}, {"social.png": png(800, 400)})[codes.SOCIAL_SIZE].value
        == "800 x 400"
    )
    assert not failed({}, {"social.png": png(1200, 630)})


def test_a_png_over_a_megabyte_is_refused_before_it_is_read() -> None:
    assert codes.PNG_TOO_LARGE in failed(
        {}, {"logo.png": png(10, 10) + bytes(1_000_000)}
    )


def test_a_file_that_is_not_a_png_is_refused() -> None:
    assert failed({}, {"logo.png": b"GIF89a"})[codes.PNG_INVALID].suggestion


def test_both_formats_of_one_role_are_refused() -> None:
    refusal = failed({}, {"mark.svg": svg(), "mark.png": png(512, 512)})[
        codes.ASSET_CONFLICT
    ]

    assert refusal.value == "mark.png and mark.svg"


def test_an_svg_without_a_size_is_refused() -> None:
    data = b'<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'

    assert codes.SVG_SIZE_UNKNOWN in failed({}, {"mark.svg": data})


@pytest.mark.parametrize("name", sorted(path.stem for path in CORE.glob("*.yml")))
def test_the_core_mark_and_logo_pass_contrast_on_every_core_palette(
    name: str,
) -> None:
    palette = resolve(name)
    # What the product shows with no brand folder, drawn in this palette.
    shown = effective({}, palette)
    files = {
        file: shown[file]
        for file in ("logo.svg", "logo-dark.svg", "mark.svg", "mark-dark.svg")
    }

    checks = [c for c in check_brand({}, files, palette) if c.code == codes.CONTRAST]

    assert {c.field for c in checks} == {
        "brand/logo.svg (light)",
        "brand/logo-dark.svg (dark)",
        "brand/mark.svg (light)",
        "brand/mark-dark.svg (dark)",
    }
    assert [(c.field, c.value) for c in checks if not c.passed] == []

    # The tile itself, not only the median pixel, reaches 3:1 on the dark
    # surface, and its lines reach 3:1 on the tile.
    surface = palette["dark"]["surface"]
    for file in ("mark-dark.svg", "logo-dark.svg"):
        tile, lines = re.findall(rb'(?:fill|stroke)="(#[0-9a-f]{6})"', files[file])[:2]
        assert contrast(tile.decode(), surface) >= 3, file
        assert contrast(lines.decode(), tile.decode()) >= 3, file


def test_a_dark_accent_under_3_to_1_on_the_dark_surface_gives_an_ink_tile() -> None:
    palette = copy.deepcopy(resolve("harbor"))
    palette["dark"]["accent"] = palette["dark"]["surface"]

    shown = effective({}, palette)

    for file in ("mark-dark.svg", "logo-dark.svg"):
        tile, lines = re.findall(rb'(?:fill|stroke)="(#[0-9a-f]{6})"', shown[file])[:2]
        assert tile.decode() == palette["dark"]["ink"]
        assert lines.decode() == palette["dark"]["surface"]
