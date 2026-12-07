"""The preview: every icon at its size, the logo and mark in both modes, a report
header and the sign-in page, drawn from the same brand `mb build` will ship.

One scene is drawn for each mode as an SVG. The page shows the two scenes, and
the screenshots an agent reads are the same scenes as PNG, so there is no browser
to install and no second layout to keep in step. Text names the configured font
families; both outputs use installed fonts and may fall back. Neither loads the
project's font files or downloads pinned fonts (docs/decisions/brand.md)."""

import base64
import re
from collections.abc import Callable, Mapping
from decimal import Decimal
from functools import partial
from html import escape
from itertools import count
from pathlib import Path

from babel.numbers import format_currency, format_decimal, format_percent

from metrics_book.brand import DEFAULTS, PREVIEW, BrandError, Settings, support_link
from metrics_book.brand.assets import effective, ensure_inside, pick, safe_write
from metrics_book.brand.check import check_brand
from metrics_book.brand.icons import ratio, render_icons
from metrics_book.brand.look import PILL, Look, family_name, with_defaults
from metrics_book.brand.raster import rasterise
from metrics_book.palettes import Palette

WIDTH = 1280
# A card's shadow as resvg draws it, unblurred: a contact edge offset down, in the
# tint of brand.tokens.SHADOWS in each mode (ink in light, black in dark).
SHADOWS = {"none": None, "soft": (1, 0.06), "raised": (2, 0.08), "tinted": (2, 0.06)}
SHADOW_TINT = {"light": "#171b1e", "dark": "#000000"}
ROW_HEIGHT = {"compact": 24, "comfortable": 36}
# The icons drawn small in a row, then the two 512 px ones, then the social image.
SMALL = (
    ("favicon.svg", 16),
    ("favicon.svg", 32),
    ("favicon.svg", 48),
    ("apple-touch-icon.png", 180),
    ("icon-192.png", 192),
)
LARGE = ("icon-512.png", "icon-maskable-512.png")
SOCIAL_SIZE = (1200, 630)
# The sign-in page fills the first band at the size a 1200 x 720 window draws it;
# the report header and the logo card sit below it, moved left by SHIFT_X and down
# by SHIFT_Y from where they were drawn.
SIGN_IN = (40, 76, 1200, 720)
SHIFT_X, SHIFT_Y = -480, 760
SMALL_Y, LARGE_Y, SOCIAL_Y = 1320, 1620, 2210
HEIGHT = SOCIAL_Y + SOCIAL_SIZE[1] + 80
# The sign-in picture's lines, as apps/api/src/auth/access-parts.ts draws them in a
# 700 x 360 box: last year's dashed, this year's with its area, and the dotted plan.
TREND_BOX = (700, 360)
TREND = {
    "previous": "M0 300C60 290 110 270 170 276S280 250 340 246S450 236 520 220"
    "S630 214 700 200",
    "area": "M0 320C70 300 120 286 180 260S290 250 350 214S460 190 520 150"
    "S580 110 620 86L620 360L0 360Z",
    "current": "M0 320C70 300 120 286 180 260S290 250 350 214S460 190 520 150"
    "S580 110 620 86",
    "plan": "M620 86C650 70 675 60 700 52",
}
TODAY = (620, 86)
GENERIC = ("serif", "sans-serif", "monospace", "system-ui")
AGENT_ASK = "How is net sales trending against last year?"
AGENT_STEPS = (
    "Reads the governed metric and its definition",
    "Checks what you may see",
    "Draws the trend, with last year and the plan",
)


def _uri(name: str, data: bytes) -> str:
    kind = {"svg": "svg+xml", "png": "png", "ico": "x-icon"}[name.rsplit(".", 1)[1]]
    return f"data:image/{kind};base64,{base64.b64encode(data).decode()}"


def _text(
    x: float,
    y: float,
    size: int,
    fill: str,
    text: str,
    weight: int = 400,
    spacing: float = 0,
    *,
    family: str,
    anchor: str = "start",
) -> str:
    # A font the machine lacks falls back to a sans-serif, as the app's stacks do,
    # not to the renderer's serif default.
    families = family if family in GENERIC else f"'{family}', sans-serif"
    placed = "" if anchor == "start" else f' text-anchor="{anchor}"'
    return (
        f'<text x="{x}" y="{y}" font-family="{escape(families)}" font-size="{size}" '
        f'font-weight="{weight}" letter-spacing="{spacing:g}" fill="{fill}"{placed}>'
        f"{escape(text)}</text>"
    )


def _fit(path: str, x: float, y: float, sx: float, sy: float) -> str:
    """An absolute path of coordinate pairs, scaled by sx and sy and moved to x, y."""
    numbers = count()

    def place(found: re.Match[str]) -> str:
        value = float(found.group())
        moved = x + value * sx if next(numbers) % 2 == 0 else y + value * sy
        return f"{moved:.1f}"

    return re.sub(r"-?\d+(?:\.\d+)?", place, path)


def _wrap(words: str, width: float, size: int) -> list[str]:
    """Lines of at most `width` pixels at `size`, measured at half an em a
    character, about a sans-serif's average, so a long name or line wraps in the
    picture as it does on the page instead of running under what sits beside it.
    A word longer than a line is cut, as `overflow-wrap: anywhere` cuts it. Text of
    wide letters only, such as a name in capitals, can still run past the width:
    an average that allowed for it would wrap names that fit on the page."""
    most = max(1, int(width / (size * 0.52)))
    lines: list[str] = []
    for word in words.split():
        if lines and len(lines[-1]) + 1 + len(word) <= most:
            lines[-1] += f" {word}"
        else:
            lines += [word[i : i + most] for i in range(0, len(word), most)]
    return lines or [""]


def _corners(x: float, y: float, w: float, h: float, r: tuple[float, ...]) -> str:
    """A rectangle's path with its own radius at each corner, from the top left."""
    tl, tr, br, bl = r
    return (
        f"M{x + tl} {y}H{x + w - tr}A{tr} {tr} 0 0 1 {x + w} {y + tr}"
        f"V{y + h - br}A{br} {br} 0 0 1 {x + w - br} {y + h}"
        f"H{x + bl}A{bl} {bl} 0 0 1 {x} {y + h - bl}"
        f"V{y + tl}A{tl} {tl} 0 0 1 {x + tl} {y}Z"
    )


def _logo_box(name: str, data: bytes, height: int = 24) -> tuple[float, float]:
    """The sign-in corner's logo: `rail.logo_height` high (24 unless the project sets
    it), its own proportion, at most 320 wide."""
    return min(320.0, round(height * (ratio(name, data) or 1), 1)), height


def _sign_in(
    brand: Settings,
    colours: Mapping[str, str],
    mark: tuple[str, bytes],
    families: Mapping[str, str],
    image: Callable[..., str],
    logo: tuple[str, bytes] | None = None,
    logo_height: int = 24,
) -> list[str]:
    """The sign-in page as apps/api/src/auth/access-parts.ts lays it out from 1024
    pixels: the mark and name top left, or the project's own logo alone, as high as
    `rail.logo_height` (24 by default) and at most 320 wide, when it has one, the
    form in a column with no frame and pill buttons whatever the control radius, the
    notes at the foot, and beside it the picture on `accent-soft`, a trend with an
    agent card over it. Every word sits on a pair the palette rules measure."""
    left, top, width, height = SIGN_IN
    name = str(brand.get("name", DEFAULTS["name"]))
    text = partial(_text, family=families["text"])
    ink, muted = colours["ink"], colours["ink-muted"]
    # access-css.ts: the halves split 5fr to 7fr, the form's half is padded 48 at
    # the sides, and its column, 352 wide, is centred both ways.
    split = left + width * 5 // 12
    column = (left + split) // 2 - 176
    # The title wraps in the column at 28 on lines of 33.6, and the column stays
    # centred, so each line past the first moves the column up by half a line.
    title = _wrap(f"Sign in to {name}", 352, 28)
    middle = top + height // 2 + round((len(title) - 1) * 33.6 / 2)
    title_top = middle - 44 - (len(title) - 1) * 33.6
    parts = [
        '<g id="sign-in">',
        f'<rect x="{left}" y="{top}" width="{width}" height="{height}" rx="14" '
        f'fill="{colours["page"]}" stroke="{colours["border"]}"/>',
        *(
            [image(logo, left + 48, top + 24, *_logo_box(*logo, logo_height))]
            if logo
            else [
                image(mark, left + 48, top + 20, 32, 32),
                text(left + 90, top + 41, 15, ink, name, 600),
            ]
        ),
        *(
            _text(
                column,
                round(title_top + n * 33.6, 1),
                28,
                ink,
                line,
                600,
                -0.28,
                family=families["display"],
            )
            for n, line in enumerate(title)
        ),
        f'<rect x="{column}" y="{middle - 10}" width="352" height="44" rx="22" '
        f'fill="{colours["surface"]}" stroke="{colours["border"]}"/>',
        text(
            column + 176,
            middle + 17,
            13,
            ink,
            "Continue with SSO",
            500,
            anchor="middle",
        ),
        text(column, middle + 64, 12, muted, "Ask your admin to add you."),
    ]
    # The footer, 404 wide: the sign-in line, then help with the address in ink as
    # its link is, on lines of 18 with 4 between notes, stacked up from the foot.
    notes: list[list[str]] = []
    if isinstance(line := brand.get("sign_in_line"), str) and line:
        notes.append(
            [text(left + 48, 0, 12, muted, part) for part in _wrap(line, 404, 12)]
        )
    if isinstance(support := brand.get("support"), str) and support:
        # "Need help?" in muted, then the address as its underlined ink link,
        # wrapping on to further lines of ink.
        lead = "Need help? "
        lines = _wrap(lead + support.removeprefix("mailto:"), 404, 12)
        link = f'<tspan fill="{ink}" text-decoration="underline">'
        first = text(left + 48, 0, 12, muted, lead).replace(
            "</text>", f"{link}{escape(lines[0][len(lead) :])}</tspan></text>"
        )
        notes.append(
            [first]
            + [
                text(left + 48, 0, 12, ink, part).replace(
                    'fill="', 'text-decoration="underline" fill="', 1
                )
                for part in lines[1:]
            ]
        )
    foot = top + height - 29
    for note in reversed(notes):
        for drawn in reversed(note):
            parts.append(drawn.replace(' y="0"', f' y="{foot}"', 1))
            foot -= 18
        foot -= 4

    # The picture: 12 in from the edges, the trend in its lower 62 percent.
    vx, vy = split + 12, top + 12
    vw, vh = left + width - 12 - vx, height - 24
    tx, ty, th = vx, vy + vh * 0.38, vh * 0.62
    sx, sy = vw / TREND_BOX[0], th / TREND_BOX[1]
    accent = colours["accent"]
    fit = partial(_fit, x=tx, y=ty, sx=sx, sy=sy)
    panel = f'x="{vx}" y="{vy}" width="{vw}" height="{vh}" rx="24"'
    parts += [
        f'<clipPath id="sign-in-visual"><rect {panel}/></clipPath>',
        f'<rect {panel} fill="{colours["accent-soft"]}"/>',
        '<g clip-path="url(#sign-in-visual)">',
        *(
            f'<path d="M{tx} {ty + g * sy:.1f}H{tx + vw}" stroke="{accent}" '
            f'stroke-opacity="0.12"/>'
            for g in (90, 180, 270)
        ),
        f'<path d="{fit(TREND["previous"])}" fill="none" '
        f'stroke="{colours["previous"]}" stroke-width="2" stroke-dasharray="6 6"/>',
        f'<path d="{fit(TREND["area"])}" fill="{accent}" fill-opacity="0.14"/>',
        f'<path d="{fit(TREND["current"])}" fill="none" stroke="{accent}" '
        f'stroke-width="3"/>',
        f'<path d="{fit(TREND["plan"])}" fill="none" stroke="{accent}" '
        f'stroke-width="3" stroke-dasharray="2 7" stroke-linecap="round"/>',
    ]
    cx, cy = tx + TODAY[0] * sx, ty + TODAY[1] * sy
    parts += [
        f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="14" fill="{accent}"/>',
        f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="13" fill="{colours["accent-soft"]}"/>',
        f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="7" fill="{accent}"/>',
        "</g>",
    ]
    # The agent card at 13 px on lines of 19.5: a header padded 12 by 18, then a
    # body padded 18 holding the ask, 40 tall and right-aligned, and the steps.
    ax, ay, aw = vx + 48, vy + 48, min(416, round(vw * 0.62))
    ask_w = min(round((aw - 36) * 0.9), round(len(AGENT_ASK) * 6.6) + 28)
    ask_y = ay + 44 + 18
    steps_y = ask_y + 40 + 14
    # The ask's tail corner, bottom right, is 6; its others are 18.
    bubble = _corners(ax + aw - 18 - ask_w, ask_y, ask_w, 40, (18, 18, 6, 18))
    ah = steps_y - ay + len(AGENT_STEPS) * 27.5 - 8 + 18
    parts += [
        f'<rect x="{ax}" y="{ay}" width="{aw}" height="{ah}" rx="20" '
        f'fill="{colours["surface"]}" stroke="{colours["border"]}"/>',
        text(ax + 18, ay + 26, 13, ink, "Your agent", 500),
        _text(
            ax + aw - 18, ay + 26, 12, muted, "MCP", family="monospace", anchor="end"
        ),
        f'<path d="M{ax} {ay + 44}H{ax + aw}" stroke="{colours["border"]}"/>',
        f'<path d="{bubble}" fill="{accent}"/>',
        text(
            ax + aw - 18 - ask_w / 2,
            ask_y + 24.5,
            13,
            colours["accent-ink"],
            AGENT_ASK,
            anchor="middle",
        ),
    ]
    for n, step in enumerate(AGENT_STEPS):
        y = steps_y + n * 27.5 + 14
        parts += [
            f'<circle cx="{ax + 21.5}" cy="{y - 3.5}" r="3.5" fill="{accent}"/>',
            text(ax + 35, y, 13, colours["ink-secondary"], step),
        ]
    return [*parts, "</g>"]


def _look_panel(
    look: Look,
    colours: Mapping[str, str],
    corner: Callable[..., float],
    families: Mapping[str, str],
) -> list[str]:
    """What the look sets that the sign-in page does not show: the rail in its style,
    a nav item, a label in its case, and table rows at the density."""
    fonts = look["fonts"]
    labels = fonts["labels"]
    rail_dark = look["components"]["rail"]["style"] == "dark"
    rail = colours["ink"] if rail_dark else colours["sunken"]
    ink = colours["page"] if rail_dark else colours["ink"]
    text = partial(_text, family=families["text"])
    label = "NET SALES" if labels["case"] == "upper" else "Net sales"
    spacing = float(labels["tracking"]) * 12
    row = ROW_HEIGHT[str(look["density"])]
    parts = [
        f'<rect x="950" y="256" width="96" height="204" rx="{corner("card", 204)}" '
        f'fill="{rail}"/>',
        f'<rect x="958" y="268" width="80" height="28" rx="{corner("nav_item", 28)}" '
        f'fill="{colours["nav-highlight"]}"/>',
        text(968, 287, 12, colours["ink"], "Overview"),
        text(968, 322, 12, ink, "Pages"),
        text(
            1066,
            272,
            12,
            colours["ink-muted"],
            label,
            spacing=spacing,
            family=families["labels"],
        ),
    ]
    for n in range(3):
        y = 286 + n * row
        parts += [
            f'<rect x="1066" y="{y}" width="150" height="{row - 6}" '
            f'rx="{corner("control", row - 6)}" fill="{colours["sunken"]}"/>',
        ]
    return parts


def scene(
    brand: Settings,
    files: Mapping[str, bytes],
    icons: Mapping[str, bytes],
    palette: Palette,
    mode: str,
    *,
    own_logo: bool = False,
) -> str:
    """One mode of the preview as an SVG of WIDTH x HEIGHT. own_logo says the
    project set a logo: the sign-in corner shows it, else the mark and the name."""
    colours = palette[mode]
    dark = mode == "dark"

    def setting(key: str) -> str:
        return str(brand.get(key, DEFAULTS[key]))

    look = with_defaults(brand)
    fonts = look["fonts"]
    given = brand.get("fonts")
    body = (
        fonts["text"]
        if isinstance(given, dict) and "text" in given
        else setting("font")
    )
    display = body if fonts["display"] == "text" else fonts["display"]
    roles = {"text": body, "display": display}
    families = {
        "text": family_name(body),
        "display": family_name(display),
        "numbers": family_name(roles.get(fonts["numbers"], fonts["numbers"])),
        "labels": family_name(roles[fonts["labels"]["font"]]),
    }
    text = partial(_text, family=families["text"])
    # The look's radii, the app's round corners for any the project leaves out.
    radius: dict[str, int | str] = dict(look["radius"])
    name = setting("name")
    locale = setting("locale").replace("-", "_")
    number = format_decimal(Decimal("12345.67"), locale=locale)
    money = format_currency(Decimal("12345.67"), setting("currency"), locale=locale)
    logo = pick(files, "logo", dark=dark)
    mark = pick(files, "mark", dark=dark)
    muted = colours["ink-muted"]

    def image(file: tuple[str, bytes], x: float, y: float, w: float, h: float) -> str:
        return f'<image href="{_uri(*file)}" x="{x}" y="{y}" width="{w}" height="{h}"/>'

    def corner(key: str, height: float) -> float:
        value = radius[key]
        return height / 2 if value == PILL else float(value)

    shadow = SHADOWS[look["shadow"]["card"]]

    def card(x: int, y: int, w: int, h: int) -> str:
        rx = corner("card", h)
        lift = (
            f'<rect x="{x}" y="{y + shadow[0]}" width="{w}" height="{h}" rx="{rx}" '
            f'fill="{SHADOW_TINT[mode]}" fill-opacity="{shadow[1]}"/>'
            if shadow
            else ""
        )
        return lift + (
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" '
            f'fill="{colours["surface"]}" stroke="{colours["border"]}"/>'
        )

    def shown(file: str, size: int, x: int, y: int) -> str:
        # favicon.svg switches on the reader's colour scheme, which resvg does not
        # read, so the scene draws the mark that scheme would show.
        picture = (file, icons[file]) if file != "favicon.svg" else mark
        return (
            image(picture, x, y, size, size)
            + text(x, y + size + 22, 12, colours["ink"], file)
            + text(x, y + size + 40, 12, muted, f"{size} px")
        )

    parts = [
        f'<rect width="{WIDTH}" height="{HEIGHT}" fill="{colours["page"]}"/>',
        text(40, 52, 14, muted, f"{mode} mode"),
        *_sign_in(
            brand,
            colours,
            mark,
            families,
            image,
            logo if own_logo else None,
            int(look["components"]["rail"]["logo_height"]),
        ),
        f'<g transform="translate({SHIFT_X} {SHIFT_Y})">',
    ]
    # The badge matches the retained executive report fixtures:
    # an arrow and the signed value, `better` on `better-soft`, 12 px at weight 500.
    parts += [
        card(520, 76, 720, 140),
        image(mark, 548, 100, 44, 44),
        text(608, 132, 20, colours["ink"], name, 600, family=families["display"]),
        text(548, 170, 14, muted, f"Number: {number}", family=families["numbers"]),
        text(
            548,
            198,
            18,
            colours["ink"],
            f"Net sales: {money}",
            family=families["numbers"],
        ),
        f'<rect x="1140" y="102" width="72" height="20" rx="{corner("chip", 20)}" '
        f'fill="{colours["better-soft"]}"/>',
        f'<path d="M1152 108L1156 116H1148Z" fill="{colours["better"]}"/>',
        text(
            1162,
            117,
            12,
            colours["better"],
            format_percent(Decimal("0.042"), "+0.0%", locale=locale),
            500,
            family=families["numbers"],
        ),
        card(520, 236, 720, 240),
        image(logo, 548, 260, 280, 46),
        image(mark, 548, 340, 96, 96),
        text(670, 396, 14, muted, "The logo and the mark in this mode"),
        *_look_panel(look, colours, corner, families),
        "</g>",
        text(40, SMALL_Y - 20, 14, muted, "Icons, at their sizes"),
    ]
    x = 40
    for file, size in SMALL:
        parts.append(shown(file, size, x, SMALL_Y))
        x += max(size, 150) + 30
    for n, file in enumerate(LARGE):
        parts.append(shown(file, 512, 40 + n * 552, LARGE_Y))
    width, height = SOCIAL_SIZE
    parts += [
        image(("social.png", icons["social.png"]), 40, SOCIAL_Y, width, height),
        text(40, SOCIAL_Y + height + 22, 12, colours["ink"], "social.png"),
        text(40, SOCIAL_Y + height + 40, 12, muted, f"{width} x {height} px"),
    ]
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{HEIGHT}" '
        f'viewBox="0 0 {WIDTH} {HEIGHT}">{"".join(parts)}</svg>'
    )


def write_preview(
    root: Path,
    settings: Settings,
    files: Mapping[str, bytes],
    palette: Palette,
    png_directory: Path | None,
) -> list[Path]:
    """Writes the page, and the two screenshots when png_directory is given.
    Returns the paths written.

    Raises BrandError, before anything is drawn or written, when the brand fails a
    check or a place to write is outside the project or behind a link.
    """
    if refusals := [c.refusal() for c in check_brand(settings, files) if not c.passed]:
        raise BrandError(refusals)
    page = root / PREVIEW
    targets = [page]
    if png_directory is not None:
        targets += [png_directory / f"preview-{mode}.png" for mode in palette]
    for target in targets:
        ensure_inside(root, target)
    shown = effective(files, palette)
    icons = render_icons(shown, palette)
    own_logo = any(Path(name).stem in ("logo", "logo-dark") for name in files)
    scenes = {
        mode: scene(settings, shown, icons, palette, mode, own_logo=own_logo)
        for mode in palette
    }
    figures = "".join(
        f'<h2>{mode}</h2><img width="{WIDTH}" src="{_uri("scene.svg", svg.encode())}">'
        for mode, svg in scenes.items()
    )
    sizes = "".join(
        f'<figure><img src="{_uri(name, data)}">'
        f"<figcaption>{name}</figcaption></figure>"
        for name, data in icons.items()
    )
    support = settings.get("support")
    link = ""
    if isinstance(support, str) and support:
        href, text = escape(support_link(support)), escape(support)
        link = f'<p>Support: <a href="{href}">{text}</a></p>'

    html = (
        "<!doctype html><meta charset=utf-8><title>Brand preview</title>"
        "<style>body{font:14px sans-serif;margin:2rem}figure{display:inline-block;"
        "margin:0 1rem 1rem 0;vertical-align:top}</style>"
        f"<h1>{escape(str(settings.get('name', DEFAULTS['name'])))}</h1>{link}{figures}"
        f"<h2>Every icon at its size, as this browser draws it</h2>{sizes}"
    )
    safe_write(root, page, html.encode())
    written = [page]
    if png_directory is not None:
        for mode, target in zip(palette, targets[1:], strict=True):
            safe_write(root, target, rasterise(scenes[mode], WIDTH, HEIGHT))
            written.append(target)
    return written
