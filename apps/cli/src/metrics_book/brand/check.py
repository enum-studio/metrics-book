"""The brand's rules (docs/design/brand.md, "Rules mb check applies"): the files in
`brand/` and the values in stack.yml's `brand:` block. Each rule that measures
something returns its measurement, whether it passed or not."""

import difflib
import math
import re
from collections.abc import Mapping
from functools import cache
from pathlib import Path
from urllib.parse import urlsplit

from babel.core import get_global
from babel.localedata import locale_identifiers

from metrics_book.brand import (
    BRAND_FOLDER,
    CONTRAST_MIN,
    DEFAULTS,
    FONTS,
    ROLES,
    SOCIAL,
    WEEK_DAYS,
    Settings,
)
from metrics_book.brand.assets import EXTENSIONS, is_brand_file
from metrics_book.brand.contrast import at_share, measure, opaque_pixels
from metrics_book.brand.look import (
    check_look,
    plain_text,
    unsafe_text,
    with_defaults,
)
from metrics_book.brand.png import MAX_BYTES as PNG_MAX_BYTES
from metrics_book.brand.png import PngError, read
from metrics_book.brand.rules import choice, nearest_name, verdict
from metrics_book.brand.svg import MAX_BYTES as SVG_MAX_BYTES
from metrics_book.brand.svg import check_svg, clean_svg, size_of
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.output.result import Check
from metrics_book.palettes import Palette, panel
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.suggest import nearest_passing

NAME_MAX = 40
# The sign-in panel's overlay is the dark surface at this opacity where its text
# sits over a photo (access-css.ts in the api, `.photo .hero::before`); keep the
# two the same.
OVERLAY_DARKEST = 0.85
SIGN_IN_LINE_MAX = 120
STATEMENT_FOOTER_MAX = 200
SQUARE_WITHIN = 0.01
MARK_MIN_SIDE = 512
LOGO_MIN_HEIGHT = 200
SOCIAL_SIZE = (1200, 630)
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
# Nothing that could end an HTML attribute or start a tag, and no whitespace.
UNSAFE = re.compile(r"[<>\"'\\\s\x00-\x1f\x7f]")
# Plain characters only, so a mailto: link carries no header (?bcc=), no fragment
# and no %0D%0A, which a mail client decodes into a header line.
EMAIL = re.compile(r"[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
# The active ISO 4217 codes.
CURRENCIES = frozenset(
    re.findall(
        r"[A-Z]{3}",
        """AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB
        BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP
        DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF
        IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK
        LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN
        NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF
        SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND
        TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER
        ZAR ZMW ZWG""",
    )
)


def check_brand(
    settings: Settings,
    files: Mapping[str, bytes],
    palette: Palette | None = None,
) -> list[Check]:
    """Every check of the settings the project gives and the files it has; with the
    resolved palette, the contrast of the mark and the logo on its surface too."""
    checks = _settings(settings) + check_look(settings, files)
    for role in ROLES:
        formats = [name for name in files if Path(name).stem == role]
        if len(formats) > 1:
            checks.append(
                verdict(
                    codes.ASSET_CONFLICT,
                    f"{BRAND_FOLDER}/{role}",
                    " and ".join(sorted(formats)),
                    "one file for each of the logo and the mark, in each mode",
                    False,
                    f"delete {formats[-1]} or {formats[0]}",
                )
            )
    for name, data in files.items():
        # The fonts and the sign-in photo and video have rules of their own (look.py).
        if is_brand_file(name):
            checks += _file(name, data)
    if palette is not None:
        broken = {check.field for check in checks if not check.passed}
        checks += _contrast(files, palette, broken)
        checks += _section_numbers(settings, palette, broken)
        checks += _eyebrow(settings, palette, broken)
        checks += _over_photo(settings, palette, broken)
    return checks


def _eyebrow(settings: Settings, palette: Palette, broken: set[str]) -> list[Check]:
    """The sign-in page's eyebrow, set in the accent on the brand panel's dark
    surface (the only mode's, for a palette of one), at text contrast."""
    field = "brand.components.sign_in.eyebrow"
    sign_in = with_defaults(settings)["components"]["sign_in"]
    if field in broken or not sign_in.get("eyebrow"):
        return []
    mode = "dark" if "dark" in palette else next(iter(palette))
    colours = {**palette[mode], **panel(palette)}
    accent, surface = colours["accent"], colours["surface"]
    ratio = contrast(accent, surface)
    return [
        verdict(
            codes.CONTRAST,
            f"{mode}.accent ({field})",
            f"{math.floor(ratio * 100) / 100:.2f}:1",
            f"at least {TEXT_CONTRAST:g}:1 on the {mode} surface {surface}, "
            "where the sign-in panel sets the eyebrow",
            ratio >= TEXT_CONTRAST,
            nearest_passing(accent, TEXT_CONTRAST, surface) or "remove the eyebrow",
        )
    ]


# A section number is text: it is held to the palette's text contrast.
TEXT_CONTRAST = 4.5
# The sign-in panel's texts over a photo, each with the role it is drawn in and
# the contrast it needs: the headline is large text (36 to 52 px), so 3:1.
PHOTO_TEXTS = {
    "eyebrow": ("accent", TEXT_CONTRAST),
    "headline": ("ink", 3.0),
    "line": ("ink-secondary", TEXT_CONTRAST),
}


def _over_photo(settings: Settings, palette: Palette, broken: set[str]) -> list[Check]:
    """The sign-in panel's texts over its photo. No rule can measure a photo, so
    each is measured on the overlay's darkest stop, where the text sits: the dark
    surface at OVERLAY_DARKEST over a white pixel and over a black one, whichever
    is worse. The photo itself is not measured."""
    sign_in = with_defaults(settings)["components"]["sign_in"]
    image = "brand.components.sign_in.image"
    if image in broken or not sign_in.get("image"):
        return []
    mode = "dark" if "dark" in palette else next(iter(palette))
    colours = {**palette[mode], **panel(palette)}
    surface = colours["surface"]
    grounds = [
        over(surface, OVERLAY_DARKEST, under) for under in ("#ffffff", "#000000")
    ]
    checks: list[Check] = []
    for key, (role, least) in PHOTO_TEXTS.items():
        if not sign_in.get(key) or f"brand.components.sign_in.{key}" in broken:
            continue
        colour = colours[role]
        ratio, ground = min((contrast(colour, g), g) for g in grounds)
        checks.append(
            verdict(
                codes.CONTRAST,
                f"{mode}.{role} (brand.components.sign_in.{key} over the image)",
                f"{math.floor(ratio * 100) / 100:.2f}:1",
                f"at least {least:g}:1 on {ground}, the overlay's darkest stop "
                f"(the {mode} surface {surface} at {OVERLAY_DARKEST:.0%}) over "
                "the photo's worst pixel; the photo itself is not measured",
                ratio >= least,
                nearest_passing(colour, least, ground) or f"a darker {mode} surface",
            )
        )
    return checks


def over(colour: str, alpha: float, under: str) -> str:
    """colour at alpha laid over under, mixed in sRGB as a browser draws it."""
    top, bottom = (
        [int(hex_[i : i + 2], 16) for i in (1, 3, 5)] for hex_ in (colour, under)
    )
    mixed = (
        round(a * alpha + b * (1 - alpha)) for a, b in zip(top, bottom, strict=True)
    )
    return "#" + "".join(f"{part:02x}" for part in mixed)


def _section_numbers(
    settings: Settings, palette: Palette, broken: set[str]
) -> list[Check]:
    """A section number set in `previous` against the page and the surface it
    sits on, in each mode, at text contrast."""
    field = "brand.components.section_titles.number_colour"
    titles = with_defaults(settings)["components"]["section_titles"]
    if field in broken or titles["number_colour"] != "previous":
        return []
    checks: list[Check] = []
    for mode in palette:
        number = palette[mode]["previous"]
        for ground in ("page", "surface"):
            ratio = contrast(number, palette[mode][ground])
            checks.append(
                verdict(
                    codes.CONTRAST,
                    f"{mode}.previous ({field})",
                    f"{math.floor(ratio * 100) / 100:.2f}:1",
                    f"at least {TEXT_CONTRAST:g}:1 on the {mode} {ground} "
                    f"{palette[mode][ground]}, as section numbers are text",
                    ratio >= TEXT_CONTRAST,
                    nearest_passing(number, TEXT_CONTRAST, palette[mode][ground])
                    or "number_colour: muted",
                )
            )
    return checks


def _contrast(
    files: Mapping[str, bytes], palette: Palette, broken: set[str]
) -> list[Check]:
    """The mark and the logo against the palette's surface, in each mode: at least
    3:1, measured on what they draw."""
    checks: list[Check] = []
    for role in ("mark", "logo"):
        for mode in palette:
            dark = mode == "dark"
            names = [f"{role}-dark{e}" for e in EXTENSIONS] if dark else []
            names += [f"{role}{e}" for e in EXTENSIONS]
            name = next((n for n in names if n in files), None)
            if name is None or f"{BRAND_FOLDER}/{name}" in broken:
                continue
            surface = palette[mode]["surface"]
            found = measure(name, files[name], surface)
            ratio, colour = found if found else (0.0, surface)
            own_dark = dark and "-dark" not in name
            checks.append(
                verdict(
                    codes.CONTRAST,
                    f"{BRAND_FOLDER}/{name} ({mode})",
                    f"{ratio:.2f}:1" if found else "draws nothing opaque",
                    f"at least {CONTRAST_MIN:g}:1 on the {mode} surface {surface}, "
                    "the median of its opaque pixels",
                    ratio >= CONTRAST_MIN,
                    f"add {BRAND_FOLDER}/{role}-dark.svg, drawn for the dark surface"
                    if own_dark
                    else _lighter(colour, surface),
                )
            )
    return checks


# A file drawn for white can be a coloured mark beside a near-black name. Its median
# pixel is then the mark's and the name vanishes unseen, so nine tenths of its pixels
# must read. The last tenth is left to the blends along its edges and to small details.
PART_UNREAD = 0.1


def on_grounds(
    files: Mapping[str, bytes], grounds: list[str], *, derived: bool
) -> Refusal | None:
    """The project's own mark or logo that does not read on a dark sidebar, held to the
    same minimum as on a surface. grounds are the colours it can lie on; a file with a
    problem of its own is left to its own check. The sidebar shows the dark file, or
    the light one where there is none, of which more must read (PART_UNREAD) where the
    core made the ground (derived)."""
    for role in ("mark", "logo"):
        names = [f"{role}{dark}{e}" for dark in ("-dark", "") for e in EXTENSIONS]
        name = next((n for n in names if n in files), None)
        if name is None or not all(check.passed for check in _file(name, files[name])):
            continue
        drawn = opaque_pixels(name, files[name])
        whole = derived and "-dark" not in name
        share = PART_UNREAD if whole else 0.5
        measured = [
            (*(at_share(drawn, ground, share) or (0.0, ground)), ground)
            for ground in grounds
        ]
        ratio, colour, ground = min(measured)
        if ratio >= CONTRAST_MIN:
            continue
        # A dark file is held to its median pixel, so a tile that stands out passes as
        # one, whatever is drawn on it.
        tile = whole and all(
            (at_share(drawn, each, 0.5) or (0.0, each))[0] >= CONTRAST_MIN
            for each in grounds
        )
        fix = (
            _lighter(colour, ground)
            if "-dark" in name
            else f"add {BRAND_FOLDER}/{role}-dark.svg, drawn for that ground"
            + (", or a copy of this file if that part lies on a tile" if tile else "")
        )
        return Refusal(
            codes.BRAND_RAIL_LOGO,
            f"{BRAND_FOLDER}/{name}",
            f"{ratio:.2f}:1",
            f"at least {CONTRAST_MIN:g}:1 on {ground}, a colour of the sidebar"
            + (", for nine tenths of its opaque pixels" if whole else ""),
            fix,
        )
    return None


def _lighter(colour: str, surface: str) -> str:
    nearest = nearest_passing(colour, CONTRAST_MIN, surface)
    return (
        f"redraw it with {nearest} where it is {colour}"
        if nearest
        else "redraw it with more contrast"
    )


def _settings(given: Settings) -> list[Check]:
    # The schema holds each flat key to text; a look key is not one of them.
    settings = {key: v for key, v in given.items() if isinstance(v, str)}
    checks: list[Check] = []
    if (name := settings.get("name")) is not None:
        checks += _text(
            "brand.name", name, NAME_MAX, codes.NAME_LENGTH, codes.NAME_CONTROL
        )
    if (line := settings.get("sign_in_line")) is not None:
        checks += _text(
            "brand.sign_in_line",
            line,
            SIGN_IN_LINE_MAX,
            codes.SIGN_IN_LINE_LENGTH,
            codes.SIGN_IN_LINE_CONTROL,
        )
    if (footer := settings.get("statement_footer")) is not None:
        checks += _footer(footer)
    if (font := settings.get("font")) is not None:
        checks.append(
            choice(codes.FONT_UNKNOWN, "brand.font", font, FONTS, "a pinned typeface")
        )
    if (day := settings.get("week_starts")) is not None:
        checks.append(
            choice(
                codes.WEEK_STARTS_UNKNOWN, "brand.week_starts", day, WEEK_DAYS, "a day"
            )
        )
    if (zone := settings.get("time_zone")) is not None:
        # A city names its zone. An abbreviation is only spelled like a wrong one.
        near = [
            name
            for name in _time_zones()
            if "/" in zone or name.lower().endswith(f"/{zone.lower()}")
        ]
        checks.append(
            verdict(
                codes.TIME_ZONE_UNKNOWN,
                "brand.time_zone",
                zone,
                "an IANA time zone like Europe/Copenhagen",
                zone in _time_zones(),
                nearest_name(zone, near) or "UTC",
            )
        )
    if (locale := settings.get("locale")) is not None:
        checks.append(
            verdict(
                codes.LOCALE_INVALID,
                "brand.locale",
                locale,
                "a locale CLDR knows, as a BCP 47 tag like da-DK",
                locale in _locales().values(),
                _locale_suggestion(locale),
            )
        )
    if (currency := settings.get("currency")) is not None:
        checks.append(
            verdict(
                codes.CURRENCY_UNKNOWN,
                "brand.currency",
                currency,
                "an ISO 4217 code like DKK",
                currency in CURRENCIES,
                nearest_name(currency.upper(), _alike(currency.upper())),
            )
        )
    if (support := settings.get("support")) is not None:
        checks.append(
            verdict(
                codes.SUPPORT_INVALID,
                "brand.support",
                support,
                "an https URL or an email address",
                _support_ok(support),
                _support_suggestion(support),
            )
        )
    return checks


@cache
def _time_zones() -> tuple[str, ...]:
    """The zones CLDR places in a territory, so no machine's own list decides."""
    return ("UTC", *sorted({*get_global("zone_territories")} - {"Etc/Unknown"}))


def _footer(footer: str) -> list[Check]:
    """The line printed on every page of an exported statement: 1 to 200 characters,
    with no control or format character, so it cannot break a line or reorder text."""
    unsafe = unsafe_text(footer)
    return [
        verdict(
            codes.STATEMENT_FOOTER_LENGTH,
            "brand.statement_footer",
            f"{len(footer)} characters",
            f"1 to {STATEMENT_FOOTER_MAX} characters",
            bool(footer.strip()) and len(footer) <= STATEMENT_FOOTER_MAX,
            footer[:STATEMENT_FOOTER_MAX].strip() or "write at least one character",
        ),
        verdict(
            codes.STATEMENT_FOOTER_CONTROL,
            "brand.statement_footer",
            repr(footer) if unsafe else "none",
            "no control or format characters",
            not unsafe,
            plain_text(footer).strip(),
        ),
    ]


def _text(
    field: str, value: str, most: int, length_code: str, control_code: str
) -> list[Check]:
    """A line of text: 1 to `most` characters, with no control characters."""
    controls = CONTROL.search(value)
    return [
        verdict(
            length_code,
            field,
            f"{len(value)} characters",
            f"1 to {most} characters",
            0 < len(value) <= most,
            value[:most].rstrip() or "write at least one character",
        ),
        verdict(
            control_code,
            field,
            repr(value) if controls else "none",
            "no control characters",
            not controls,
            CONTROL.sub(" ", value).strip(),
        ),
    ]


def _support_ok(value: str) -> bool:
    """An https URL with a host, or an email address; nothing else, so it is safe
    to put in a link. mb build writes the same rule into brand.json."""
    if UNSAFE.search(value):
        return False
    if "@" in value and ":" not in value and "/" not in value:
        return bool(EMAIL.fullmatch(value))
    try:
        parts = urlsplit(value)
        # No userinfo: in https://metrics.acme.example@evil.example the reader sees
        # one host and the link goes to another.
        return (
            parts.scheme == "https" and bool(parts.hostname) and "@" not in parts.netloc
        )
    except ValueError:
        return False


def _support_suggestion(value: str) -> str | None:
    if value.startswith("http://") and not UNSAFE.search(value):
        return f"https://{value.removeprefix('http://')}"
    bare = "." in value and "@" not in value
    return (
        f"https://{value}"
        if bare and not UNSAFE.search(value) and ":" not in value
        else None
    )


def _alike(code: str) -> list[str]:
    """The currencies that start as code does, else all: a typo rarely changes
    the first letter, so DKR means DKK and not PKR."""
    same = [known for known in sorted(CURRENCIES) if known[0] == code[:1]]
    return same or sorted(CURRENCIES)


@cache
def _locales() -> dict[str, str]:
    """The locales CLDR has data for (as babel ships them), written as BCP 47 tags
    like da-DK, by their lower-case form."""
    tags = (identifier.replace("_", "-") for identifier in locale_identifiers())
    return {tag.lower(): tag for tag in sorted(tags)}


def _locale_suggestion(locale: str) -> str:
    """A known tag for the locale: it with its case or separator mended; else the
    closest of its language's, or the language's main one (da-DK for da-XX); else, when
    not even the language is known, the default."""
    known = _locales()
    tidy = locale.replace("_", "-").lower()
    if tidy in known:
        return known[tidy]
    languages = sorted(key for key in known if "-" not in key)
    language = tidy.split("-")[0]
    if language not in languages:
        close = difflib.get_close_matches(language, languages, n=1, cutoff=0.6)
        if not close:
            return DEFAULTS["locale"]
        language = close[0]
    of_language = [key for key in known if key.startswith(f"{language}-")]
    close = difflib.get_close_matches(tidy, of_language, n=1, cutoff=0.85)
    if close:
        return known[close[0]]
    likely = get_global("likely_subtags").get(language, "").split("_")
    main = f"{language}-{likely[-1]}".lower()
    return known.get(main, known[language])


def _file(name: str, data: bytes) -> list[Check]:
    field = f"{BRAND_FOLDER}/{name}"
    stem = Path(name).stem
    if name.endswith(".svg"):
        refusals = check_svg(field, data)
        if refusals:
            return [
                verdict(r.code, r.field, r.value, r.rule, False, r.suggestion)
                for r in refusals
            ]
        checks = [
            verdict(
                codes.SVG_TOO_LARGE,
                field,
                f"{len(data)} bytes",
                f"at most {SVG_MAX_BYTES} bytes",
                True,
            )
        ]
        clean = clean_svg(data) == data
        checks.append(
            verdict(
                codes.SVG_NOT_CLEAN,
                field,
                "as stored" if clean else "differs from its checked form",
                "stored as the checked tree, with no comment or declaration",
                clean,
                "run mb fmt",
            )
        )
        size = size_of(data)
        if size is None:
            return [
                *checks,
                verdict(
                    codes.SVG_SIZE_UNKNOWN,
                    field,
                    "no usable viewBox, width or height",
                    "a viewBox, or a width and a height, finite and above zero",
                    False,
                    'add viewBox="0 0 <width> <height>" to the <svg> element',
                ),
            ]
        return [*checks, *_shape(field, stem, *size)]
    return _png(field, stem, data)


def _png(field: str, stem: str, data: bytes) -> list[Check]:
    if len(data) > PNG_MAX_BYTES:
        return [
            verdict(
                codes.PNG_TOO_LARGE,
                field,
                f"{len(data)} bytes",
                f"at most {PNG_MAX_BYTES} bytes",
                False,
                "export a smaller PNG or use an SVG",
            )
        ]
    try:
        image = read(data)
    except PngError as error:
        return [
            verdict(
                codes.PNG_INVALID,
                field,
                str(error),
                "a PNG that decodes",
                False,
                "export it again as an 8-bit RGBA PNG",
            )
        ]
    if stem == Path(SOCIAL).stem:
        ok = (image.width, image.height) == SOCIAL_SIZE
        return [
            verdict(
                codes.SOCIAL_SIZE,
                field,
                f"{image.width} x {image.height}",
                "1200 x 630",
                ok,
                "resize to 1200 x 630",
            )
        ]
    return _shape(field, stem, image.width, image.height, png=True)


def _shape(
    field: str, stem: str, width: float, height: float, *, png: bool = False
) -> list[Check]:
    checks: list[Check] = []
    if stem.startswith("mark"):
        ratio = abs(width - height) / max(width, height)
        checks.append(
            verdict(
                codes.MARK_NOT_SQUARE,
                field,
                f"{width:g} x {height:g}",
                f"square, within {SQUARE_WITHIN:.0%}",
                ratio <= SQUARE_WITHIN,
                f"crop to {min(width, height):g} x {min(width, height):g}",
            )
        )
        if png:
            checks.append(_minimum(field, "width", int(width), MARK_MIN_SIDE, "a mark"))
    elif png:
        checks.append(_minimum(field, "height", int(height), LOGO_MIN_HEIGHT, "a logo"))
    return checks


def _minimum(field: str, side: str, found: int, least: int, what: str) -> Check:
    return verdict(
        codes.PNG_TOO_SMALL,
        field,
        f"{found} px {side}",
        f"{what} is at least {least} px {side}",
        found >= least,
        f"export at {least} px or more, or use an SVG",
    )
