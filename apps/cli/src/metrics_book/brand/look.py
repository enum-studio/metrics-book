"""The look: the nested `brand:` keys for modes, fonts, radius, shadow, density and
component variants (docs/design/brand.md), read as settings and never as CSS.

The schema gives the shape; this module gives each value its rule and a suggestion
that would pass. Font files under `brand/fonts/` are known by their first bytes and
named for their family, weight and style, so no font table is parsed."""

import copy
import fnmatch
import re
import unicodedata
from collections.abc import Mapping
from pathlib import PurePosixPath
from typing import TypedDict, cast

from metrics_book.brand import BRAND_FOLDER, FONTS, FONTS_FOLDER, LOOK, Settings
from metrics_book.brand.fonts import PINS
from metrics_book.brand.media import check_sign_in_media
from metrics_book.brand.rules import choice, nearest_name, verdict
from metrics_book.output import codes
from metrics_book.output.result import Check

# What each font format starts with, and the extension that agrees with it.
SIGNATURES = (
    (b"wOF2", ".woff2"),
    (b"wOFF", ".woff"),
    (b"\x00\x01\x00\x00", ".ttf"),
    (b"true", ".ttf"),
    (b"OTTO", ".otf"),
)
FILE_NAME = re.compile(
    r"(?P<slug>[a-z0-9]+(?:-[a-z0-9]+)*?)-(?P<weight>[1-9]00|regular|bold)"
    r"(?P<italic>-italic)?\.(?P<ext>woff2|woff|ttf|otf)"
)
MODES = ("light", "dark")
DEFAULT_MODES = ("system", "light", "dark")
LABEL_CASES = ("none", "upper")
LABEL_FONTS = ("text", "display")
HEADINGS = ("regular", "large")
SHADOWS = ("none", "soft", "raised", "tinted")
DENSITIES = ("compact", "comfortable")
# Apple's word (SwiftUI `.material`): solid, or glass on the floating layer (K10).
MATERIALS = ("solid", "glass")
FALLBACKS = ("sans-serif", "serif", "monospace")
RADIUS_MAX = 32
TRACKING_MAX = 0.2
# Each component's keys that are a choice of words, with the choices.
VARIANTS: dict[str, dict[str, tuple[str, ...]]] = {
    "rail": {
        "style": ("brand", "light", "dark"),
        "active": ("tint", "pill"),
        "items": ("regular", "large"),
    },
    "page": {"inset": ("normal", "none")},
    "kpi_tiles": {
        "layout": ("joined", "cards"),
        "change": ("pill", "inline"),
        "label": ("plain", "dotted"),
        "text": ("regular", "bold"),
    },
    "segmented": {"style": ("joined", "pills"), "selected": ("soft", "filled")},
    "nav_item": {"style": ("soft", "filled")},
    "tooltip": {"style": ("raised", "inverse")},
    "section_titles": {
        "number_font": ("numbers", "display"),
        "number_style": ("normal", "italic"),
        "number_colour": ("muted", "previous"),
    },
    "strip": {"style": ("none", "gradient")},
    "table": {"style": ("lines", "card")},
    "charts": {"line": ("regular", "bold"), "tooltip": ("raised", "inverse", "dark")},
}
# Each component's keys that are a whole number of px, with the least and most.
SIZES = {("rail", "logo_height"): (12, 32)}
# The sign-in page's own lines: the most characters, and the line breaks allowed.
SIGN_IN_TEXT = {"eyebrow": (40, 0), "headline": (80, 1), "line": (120, 0)}
PILL = "pill"
PILLS = ("chip", "nav_item", "button", "field")
# The keys each nested object has, so a key the look does not know is named.
KEYS = {
    "fonts": ("text", "display", "numbers", "labels", "headings"),
    "radius": ("control", "card", *PILLS),
    "shadow": ("card",),
    "components": tuple(cast(dict[str, object], LOOK["components"])),
}
COMPONENT_KEYS = {
    "rail": ("style", "active", "items", "logo_height"),
    "section_titles": ("numbered", "rule", *VARIANTS["section_titles"]),
    "sign_in": (*SIGN_IN_TEXT, "image", "video", "position", "pause_button", "inset"),
}
FONTS_PATH = f"{BRAND_FOLDER}/{FONTS_FOLDER}"
WEIGHT_END = re.compile(r"-([1-9]00|regular|bold)$")
# What brand/check.py refuses in a line of text: a control character.
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")


# A panel's text also holds no Unicode format character (category Cf: the
# bidirectional controls, zero-width joiners, the soft hyphen), which can
# reorder or hide text. The api's loader refuses the same set (brand/load.ts).
def unsafe_text(text: str) -> bool:
    """Whether a panel's text holds a control or format character."""
    return any(
        CONTROL.match(char) or unicodedata.category(char) == "Cf" for char in text
    )


def plain_text(text: str) -> str:
    """text with each such character turned into a space."""
    return "".join(" " if unsafe_text(char) else char for char in text)


# The family name goes into a stylesheet, so it holds nothing that could end a string.
FAMILY_NAME = re.compile(r"[A-Za-z0-9 _-]{1,64}")


def merged(current: object, patch: object) -> object:
    """current with patch laid over it: mappings merge key by key and a null removes
    the key; anything else is replaced whole."""
    if isinstance(patch, dict):
        result = dict(current) if isinstance(current, dict) else {}
        for key, value in patch.items():
            if value is None:
                result.pop(key, None)
            else:
                result[key] = merged(result.get(key), value)
        return result
    return copy.deepcopy(patch)


class Labels(TypedDict):
    font: str
    case: str
    tracking: float


class Fonts(TypedDict):
    text: str | dict[str, str]
    display: str | dict[str, str]
    numbers: str
    labels: Labels
    headings: str


class Components(TypedDict):
    rail: dict[str, str | int]
    page: dict[str, str]
    kpi_tiles: dict[str, str]
    segmented: dict[str, str]
    nav_item: dict[str, str]
    tooltip: dict[str, str]
    section_titles: dict[str, str | bool]
    strip: dict[str, str]
    table: dict[str, str]
    charts: dict[str, str]
    sign_in: dict[str, str]


class Look(TypedDict):
    """The shape LOOK has once a project's keys are laid over it."""

    modes: list[str]
    default_mode: str
    fonts: Fonts
    radius: dict[str, int | str]
    shadow: dict[str, str]
    density: str
    material: str
    components: Components


def with_defaults(settings: Settings) -> Look:
    """Every look key as the project sets it, over today's look. The schema and
    check_look hold the settings to this shape before a command draws them. A null
    is unset, as `merged` treats it, so one that reaches here without load_project
    takes the default rather than writing null into brand.json. A button and a field
    the project leaves out take its control's corners."""
    look = cast(
        Look,
        {
            key: default
            if settings.get(key) is None
            else merged(default, settings.get(key))
            for key, default in copy.deepcopy(LOOK).items()
        },
    )
    own = settings.get("radius")
    radius = look["radius"]
    for key in ("button", "field"):
        if not isinstance(own, dict) or own.get(key) is None:
            radius[key] = radius["control"]
    return look


def modes_of(settings: Settings) -> tuple[str, ...]:
    """The modes the project offers, in light then dark order."""
    asked = settings.get("modes")
    if isinstance(asked, list):
        offered = tuple(mode for mode in MODES if mode in asked)
        if offered:
            return offered
    return MODES


def drawn_modes(settings: Settings) -> tuple[str, ...]:
    """The modes the screen draws in, in light then dark order: those the project
    offers and, when it offers light only, dark too where it sets a dark rail or it
    sets the sign-in page's brand panel, which is drawn in the dark roles in both
    modes (api auth/access-parts.ts). Both keep the palette's dark roles
    (palette.css holds them under `.dark`), so they are checked as an offered
    mode's are. A rail in the brand's colour is resolved in brand/rail.py."""
    offered = modes_of(settings)
    if offered != ("light",):
        return offered
    components: object = settings.get("components")
    if not isinstance(components, dict):
        return offered
    rail = components.get("rail")
    if isinstance(rail, dict) and rail.get("style") == "dark":
        return MODES
    if has_panel(components.get("sign_in")):
        return MODES
    return offered


def has_panel(sign_in: object) -> bool:
    """Whether components.sign_in draws the sign-in page's brand panel: a text or a
    photo, as the api's hasPanel decides (auth/access-parts.ts). A focal point
    alone draws none, and a video comes with its photo."""
    return isinstance(sign_in, dict) and any(
        sign_in.get(key) for key in (*SIGN_IN_TEXT, "image")
    )


def slug(family: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", family.lower()).strip("-")


def check_look(settings: Settings, files: Mapping[str, bytes]) -> list[Check]:
    """The rules of every look key the project gives. files are the brand's files by
    name, with the fonts as `fonts/<name>` and the sign-in photo and video by their
    name under brand/ (brand/media.py)."""
    return [
        *_unknown(settings),
        *_modes(settings),
        *_fonts(settings, files),
        *_radius(settings),
        *_plain(settings),
        *check_sign_in_media(settings, files),
    ]


def _unknown(settings: Settings) -> list[Check]:
    components = settings.get("components")
    nested = [
        verdict(
            codes.BRAND_LOOK_KEY,
            f"brand.components.{name}.{key}",
            str(key),
            f"one of {', '.join(allowed)}",
            False,
            nearest_name(str(key), allowed) or allowed[0],
        )
        for name, allowed in _component_keys().items()
        if isinstance(components, dict)
        and isinstance(given := components.get(name), dict)
        for key in given
        if key not in allowed
    ]
    return nested + [
        verdict(
            codes.BRAND_LOOK_KEY,
            f"brand.{key}.{name}",
            str(name),
            f"one of {', '.join(allowed)}",
            False,
            nearest_name(str(name), allowed) or allowed[0],
        )
        for key, allowed in KEYS.items()
        if isinstance(given := settings.get(key), dict)
        for name in given
        if name not in allowed
    ]


def _component_keys() -> dict[str, tuple[str, ...]]:
    return {
        **{name: tuple(keys) for name, keys in VARIANTS.items()},
        **COMPONENT_KEYS,
    }


def _modes(settings: Settings) -> list[Check]:
    checks: list[Check] = []
    asked = settings.get("modes")
    if asked is not None:
        valid = (
            isinstance(asked, list)
            and 0 < len(asked) <= len(MODES)
            and len(set(map(str, asked))) == len(asked)
            and all(mode in MODES for mode in asked)
        )
        checks.append(
            verdict(
                codes.BRAND_MODES,
                "brand.modes",
                str(asked),
                "[light, dark], [light] or [dark]",
                valid,
                "[light, dark]",
            )
        )
    default = settings.get("default_mode")
    if default is not None:
        checks.append(
            choice(
                codes.BRAND_DEFAULT_MODE, "brand.default_mode", default, DEFAULT_MODES
            )
        )
        if len(modes_of(settings)) < len(MODES):
            checks.append(
                verdict(
                    codes.BRAND_DEFAULT_MODE_ONE_MODE,
                    "brand.default_mode",
                    str(default),
                    "default_mode is set only when both modes are offered",
                    False,
                    "remove default_mode, or offer modes: [light, dark]",
                )
            )
    return checks


def _fonts(settings: Settings, files: Mapping[str, bytes]) -> list[Check]:
    fonts = settings.get("fonts")
    checks: list[Check] = []
    if isinstance(fonts, dict):
        if "text" in fonts and "font" in settings:
            checks.append(
                verdict(
                    codes.BRAND_FONT_TWICE,
                    "brand.font",
                    str(settings["font"]),
                    "the text family is set once: brand.font or brand.fonts.text",
                    False,
                    "remove brand.font and keep brand.fonts.text",
                )
            )
        for role in ("text", "display"):
            if role in fonts:
                checks += _font_entry(f"brand.fonts.{role}", fonts[role], files)
        checks += _face_count(fonts, files)
        if (numbers := fonts.get("numbers")) is not None:
            choices = ("text", "display", *FONTS)
            checks.append(
                choice(codes.FONT_UNKNOWN, "brand.fonts.numbers", numbers, choices)
            )
        if isinstance(labels := fonts.get("labels"), dict):
            checks += _labels(labels)
        if (headings := fonts.get("headings")) is not None:
            checks.append(
                choice(
                    codes.BRAND_COMPONENT, "brand.fonts.headings", headings, HEADINGS
                )
            )
    for name in sorted(files):
        if name.startswith(f"{FONTS_FOLDER}/"):
            checks += _font_file(name.split("/", 1)[1], files[name])
    return checks


# What a custom block's frame reads at most (apps/web .../custom/look.ts).
MAX_FACES = 16


def _face_count(fonts: Mapping[str, object], files: Mapping[str, bytes]) -> list[Check]:
    """A file two families both match is a face of each, so faces can pass what the
    limit on files allows."""
    faces = set()
    for role in ("text", "display"):
        entry = fonts.get(role)
        if not isinstance(entry, dict) or not isinstance(entry.get("files"), str):
            continue
        pattern = str(entry["files"]).removeprefix("brand/")
        faces |= {
            (str(entry.get("family")), name)
            for name in files
            if fnmatch.fnmatchcase(name, pattern)
            and FILE_NAME.fullmatch(PurePosixPath(name).name)
        }
    if len(faces) <= MAX_FACES:
        return []
    return [
        verdict(
            codes.BRAND_FONT_TOO_MANY,
            "brand.fonts",
            f"{len(faces)} faces",
            f"at most {MAX_FACES} faces, a font file counted once for each family",
            False,
            "name fewer weight files, or give each family its own files",
        )
    ]


def _font_entry(field: str, entry: object, files: Mapping[str, bytes]) -> list[Check]:
    if isinstance(entry, str):
        return [choice(codes.FONT_UNKNOWN, field, entry, FONTS)]
    pattern = entry.get("files") if isinstance(entry, dict) else None
    family = entry.get("family") if isinstance(entry, dict) else None
    if not isinstance(family, str) or not isinstance(pattern, str):
        return [
            verdict(
                codes.FONT_UNKNOWN,
                field,
                type(entry).__name__,
                f"a pinned family ({', '.join(FONTS)}) or {{family, files}}",
                False,
                FONTS[0],
            )
        ]
    named = FAMILY_NAME.fullmatch(family) is not None
    given = cast(dict[str, object], entry)
    fallback = (
        [
            choice(
                codes.BRAND_FONT_FAMILY,
                f"{field}.fallback",
                given["fallback"],
                FALLBACKS,
            )
        ]
        if "fallback" in given
        else []
    )
    checks = [
        *fallback,
        verdict(
            codes.BRAND_FONT_FAMILY,
            f"{field}.family",
            family,
            "a family name of letters, digits, spaces, hyphens and underscores, "
            "at most 64 characters",
            named,
            slug(family)[:64] or "family",
        ),
    ]
    pure = PurePosixPath(pattern)
    if str(pure.parent) != FONTS_PATH:
        return [
            *checks,
            verdict(
                codes.BRAND_FONT_FILES,
                f"{field}.files",
                pattern,
                f"a glob of files directly under {FONTS_PATH}/",
                False,
                f"{FONTS_PATH}/{slug(family) or 'family'}-*.woff2",
            ),
        ]
    matched = [
        name
        for name in sorted(n.split("/", 1)[1] for n in files if n.startswith("fonts/"))
        if fnmatch.fnmatchcase(name, pure.name)
    ]
    regular = [
        name
        for name in matched
        if (found := FILE_NAME.fullmatch(name))
        and found["slug"] == slug(family)
        and not found["italic"]
        and found["weight"] in ("regular", "400")
    ]
    return [
        *checks,
        verdict(
            codes.BRAND_FONT_NO_REGULAR,
            f"{field}.files",
            f"{len(matched)} files, none regular" if matched else "no file matches",
            "a regular (400) upright file for the family",
            bool(regular),
            f"add {FONTS_PATH}/{slug(family) or 'family'}-regular.woff2",
        ),
    ]


def _font_file(name: str, data: bytes) -> list[Check]:
    field = f"{FONTS_PATH}/{name}"
    extension = PurePosixPath(name).suffix.lower()
    kind = next((ext for start, ext in SIGNATURES if data.startswith(start)), None)
    checks = [
        verdict(
            codes.BRAND_FONT_NOT_FONT,
            field,
            f"a {kind[1:]} file's first bytes" if kind else "no font signature",
            "a WOFF2, WOFF, TrueType or OpenType file whose extension agrees",
            kind == extension,
            f"rename it to end in {kind}" if kind else "use a licensed font file",
        )
    ]
    if kind == extension:
        stem = PurePosixPath(name).stem
        italic = slug(stem).endswith("-italic")
        base = slug(stem).removesuffix("-italic") or "family"
        if not WEIGHT_END.search(base):
            base += "-regular"
        suggested = f"{base}{'-italic' if italic else ''}{extension}"
        checks.append(
            verdict(
                codes.BRAND_FONT_NAME,
                field,
                name,
                "<family-slug>-<weight>[-italic].<ext>, weight 100 to 900, "
                "regular or bold",
                FILE_NAME.fullmatch(name) is not None,
                suggested,
            )
        )
    return checks


def _labels(labels: Mapping[str, object]) -> list[Check]:
    checks: list[Check] = []
    for key, choices in (
        ("font", LABEL_FONTS),
        ("case", LABEL_CASES),
        ("kpi_case", LABEL_CASES),
    ):
        if key in labels:
            checks.append(
                choice(
                    codes.BRAND_LABELS,
                    f"brand.fonts.labels.{key}",
                    labels[key],
                    choices,
                )
            )
    tracking = labels.get("tracking")
    if tracking is not None:
        number = (
            float(tracking)
            if isinstance(tracking, int | float) and not isinstance(tracking, bool)
            else None
        )
        nearest = 0.06 if number is None else min(max(number, 0.0), TRACKING_MAX)
        checks.append(
            verdict(
                codes.BRAND_TRACKING,
                "brand.fonts.labels.tracking",
                str(tracking),
                f"em from 0 to {TRACKING_MAX:g}",
                number is not None and nearest == number,
                f"{nearest:g}",
            )
        )
    return checks


def _radius(settings: Settings) -> list[Check]:
    radius = settings.get("radius")
    if not isinstance(radius, dict):
        return []
    defaults = with_defaults({})["radius"]
    checks: list[Check] = []
    for key in KEYS["radius"]:
        if key not in radius:
            continue
        value, pill = radius[key], key in PILLS
        whole = isinstance(value, int) and not isinstance(value, bool)
        fits = whole and 0 <= value <= RADIUS_MAX
        rule = f"a whole number of px from 0 to {RADIUS_MAX}" + (
            f", or {PILL}" if pill else ""
        )
        nearest = min(max(value, 0), RADIUS_MAX) if whole else defaults[key]
        checks.append(
            verdict(
                codes.BRAND_RADIUS,
                f"brand.radius.{key}",
                str(value),
                rule,
                fits or (pill and value == PILL),
                str(nearest),
            )
        )
    return checks


def _plain(settings: Settings) -> list[Check]:
    checks: list[Check] = []
    shadow = settings.get("shadow")
    if isinstance(shadow, dict) and "card" in shadow:
        checks.append(
            choice(codes.BRAND_SHADOW, "brand.shadow.card", shadow["card"], SHADOWS)
        )
    if (density := settings.get("density")) is not None:
        checks.append(choice(codes.BRAND_DENSITY, "brand.density", density, DENSITIES))
    if (material := settings.get("material")) is not None:
        checks.append(
            choice(codes.BRAND_MATERIAL, "brand.material", material, MATERIALS)
        )
    components = settings.get("components")
    if not isinstance(components, dict):
        return checks
    for name, keys in VARIANTS.items():
        entry = components.get(name)
        if not isinstance(entry, dict):
            continue
        for key, choices in keys.items():
            if key in entry:
                field = f"brand.components.{name}.{key}"
                checks.append(choice(codes.BRAND_COMPONENT, field, entry[key], choices))
    for (name, key), (least, most) in SIZES.items():
        entry = components.get(name)
        if isinstance(entry, dict) and key in entry:
            value = entry[key]
            whole = isinstance(value, int) and not isinstance(value, bool)
            checks.append(
                verdict(
                    codes.BRAND_COMPONENT,
                    f"brand.components.{name}.{key}",
                    str(value),
                    f"a whole number of px from {least} to {most}",
                    whole and least <= value <= most,
                    str(min(max(value, least), most) if whole else least),
                )
            )
    if isinstance(sign_in := components.get("sign_in"), dict):
        checks += _sign_in_text(sign_in)
    titles = components.get("section_titles")
    if isinstance(titles, dict):
        checks += [
            verdict(
                codes.BRAND_COMPONENT,
                f"brand.components.section_titles.{key}",
                str(titles[key]),
                "true or false",
                isinstance(titles[key], bool),
                "false",
            )
            for key in ("numbered", "rule")
            if key in titles
        ]
    return checks


def _sign_in_text(sign_in: Mapping[str, object]) -> list[Check]:
    """The sign-in page's eyebrow, headline and line: each 1 to its most
    characters with no control or format character, the headline with one line break at
    most, which the page draws as a break."""
    checks: list[Check] = []
    for key, (most, breaks) in SIGN_IN_TEXT.items():
        if key not in sign_in:
            continue
        field, value = f"brand.components.sign_in.{key}", sign_in[key]
        text = value if isinstance(value, str) else ""
        lines = text.split("\n")
        controls = any(unsafe_text(line) for line in lines) or (len(lines) - 1 > breaks)
        checks += [
            verdict(
                codes.SIGN_IN_LINE_LENGTH,
                field,
                f"{len(text)} characters",
                f"1 to {most} characters",
                isinstance(value, str) and bool(text.strip()) and len(text) <= most,
                text[:most].strip() or "write at least one character",
            ),
            verdict(
                codes.SIGN_IN_LINE_CONTROL,
                field,
                repr(text) if controls else "none",
                "no control or format characters"
                + (f", and at most {breaks} line break" if breaks else ""),
                not controls,
                "\n".join(plain_text(line).strip() for line in lines[: breaks + 1]),
            ),
        ]
    return checks


def fallback_of(entry: object) -> str:
    """The generic family a text or display entry falls back to: a project's own
    `fallback`, else sans-serif, as every pinned family is."""
    value = entry.get("fallback") if isinstance(entry, dict) else None
    return value if isinstance(value, str) and value in FALLBACKS else FALLBACKS[0]


def family_name(entry: object) -> str:
    """The CSS family name of a text or display entry: a pinned family's own name,
    or the family a project gives for its files."""
    if isinstance(entry, dict):
        entry = entry.get("family")
    return (
        PINS[entry].family if isinstance(entry, str) and entry in PINS else str(entry)
    )
