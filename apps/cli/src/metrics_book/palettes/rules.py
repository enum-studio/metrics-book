"""The rules a palette must pass, in each mode (docs/design/palettes.md, The rules).

Each failure is a Finding: one sentence naming the mode, the role and the number it
missed, and a Refusal with a code, the field, the measured value, the rule and a
suggestion that passes where one can be found.
"""

import math
from collections.abc import Callable, Iterator, Mapping
from itertools import pairwise

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import SIDEBAR, Finding, Palette, panel, sidebar
from metrics_book.palettes.colour import contrast, oklch, over, separation
from metrics_book.palettes.status import STATUSES, trio
from metrics_book.palettes.suggest import nearest, nearest_passing

TEXT_ON_SURFACE = ("ink", "ink-secondary", "ink-muted", "chart-text")
TEXT_ON_PAGE = ("ink", "ink-secondary", "ink-muted")
CHANGES = ("better", "worse", "warning")
MARKS = ("current", "previous", "plan")
TEXT_CONTRAST, MARK_CONTRAST = 4.5, 3.0
# The design kit's rules (Compatibility): a control's edge at 3:1 and lighter raised
# grounds in dark refuse; ink at 7:1 is an aim, so it warns.
INPUT_CONTRAST, INK_CONTRAST = 3.0, 7.0
DARK_GROUNDS = ("page", "surface", "surface-raised")
LIGHTNESS = {"light": (0.43, 0.77), "dark": (0.48, 0.67)}
MIN_CHROMA = 0.10
MIN_CVD_SEPARATION, MIN_SEPARATION = 8.0, 15.0
CATEGORICAL = tuple(f"cat-{n}" for n in range(1, 9))
SEQUENTIAL = tuple(f"seq-{n}" for n in range(1, 8))
CONTRAST_CODES = {
    "text": codes.PALETTE_CONTRAST_TEXT,
    "change": codes.PALETTE_CONTRAST_CHANGE,
    "mark": codes.PALETTE_CONTRAST_MARK,
}
SEPARATION_CODES = {
    None: codes.PALETTE_SEPARATION_NORMAL,
    "protan": codes.PALETTE_SEPARATION_PROTAN,
    "deutan": codes.PALETTE_SEPARATION_DEUTAN,
}


def worst_adjacent(colours: list[str], vision: str | None) -> float:
    """The smallest separation between neighbours; vision is protan, deutan or None
    for normal vision."""
    return min(separation(a, b, vision) for a, b in pairwise(colours))


def check(palette: Palette) -> list[Finding]:
    """Every rule the palette breaks, in both modes, with a suggestion for each that
    a nearby colour can fix."""
    return [
        finding for mode in palette for finding in _mode_findings(mode, palette[mode])
    ]


def _suggested(
    kind: str,
    mode: str,
    role: str,
    minimum: float,
    colours: Mapping[str, str],
    nearest: str | None,
    background: str,
) -> str | None:
    """What to write for a failing role: for a status text, its colour from the
    status trio on this palette's surface, so the fix keeps the family (docs/design/
    palettes.md, The status trio); else the nearest colour that passes. The trio's
    colour is offered only when it passes against this ground too."""
    if kind == "change" and role in STATUSES:
        derived = trio(mode, colours["surface"])[role]
        if contrast(derived, background) >= minimum:
            return derived
    return nearest


def _mode_findings(mode: str, colours: Mapping[str, str]) -> Iterator[Finding]:
    surface = colours["surface"]

    def solid(role: str) -> str:
        return over(colours[role], surface)

    def pairs(
        roles: tuple[str, ...], kind: str, minimum: float, background: str
    ) -> Iterator[Finding]:
        for role in roles:
            ratio = contrast(solid(role), solid(background))
            if ratio < minimum:
                shown = math.floor(ratio * 100) / 100
                yield Finding(
                    f"{mode}: {role} is {shown:.2f}:1 on {background}, "
                    f"below {minimum:g}:1",
                    Refusal(
                        CONTRAST_CODES[kind],
                        f"{mode}.{role}",
                        shown,
                        f">= {minimum:g}:1 on {background}",
                        _suggested(
                            kind,
                            mode,
                            role,
                            minimum,
                            colours,
                            nearest_passing(solid(role), minimum, solid(background)),
                            solid(background),
                        ),
                    ),
                )

    yield from pairs(TEXT_ON_SURFACE, "text", TEXT_CONTRAST, "surface")
    yield from pairs(TEXT_ON_PAGE, "text", TEXT_CONTRAST, "page")
    yield from pairs(("accent-ink",), "text", TEXT_CONTRAST, "accent")
    yield from pairs(("badge-ink",), "text", TEXT_CONTRAST, "badge")
    yield from _nav_highlight(mode, colours)
    yield from pairs(CHANGES, "change", TEXT_CONTRAST, "surface")
    for role in CHANGES:
        yield from pairs((role,), "change", TEXT_CONTRAST, f"{role}-soft")
    yield from pairs(MARKS, "mark", MARK_CONTRAST, "surface")
    yield from _categorical(mode, colours)
    yield from _sequential(mode, colours)
    yield from _on_surface(mode, colours, "input", INPUT_CONTRAST)
    yield from _dark_grounds(mode, colours)
    yield from _sidebar(mode, colours)


# The sidebar's pairs, as (colour, ground, minimum): its three inks and its accent
# are text on its ground, and the current item's icon is drawn in the accent.
SIDEBAR_PAIRS = (
    *((ink, "surface", TEXT_CONTRAST) for ink in TEXT_ON_PAGE),
    ("accent", "surface", TEXT_CONTRAST),
    ("accent-ink", "accent", TEXT_CONTRAST),
    ("badge-ink", "badge", TEXT_CONTRAST),
    ("ink", "nav-highlight", TEXT_CONTRAST),
    ("input", "surface", INPUT_CONTRAST),
    ("selected-ink", "selected", TEXT_CONTRAST),
    ("accent", "selected", MARK_CONTRAST),
)


def _sidebar(mode: str, colours: Mapping[str, str]) -> Iterator[Finding]:
    """The sidebar's own colours, held to the pairs it draws. Nothing when the
    palette sets none: the sidebar then draws in roles measured above."""
    own = sidebar(colours)
    if not own:
        return
    for role, ground, minimum in SIDEBAR_PAIRS:
        if ground not in own:
            continue
        under = over(own[ground], own["surface"])
        colour = over(own[role], under)
        ratio = contrast(colour, under)
        if ratio < minimum:
            shown = math.floor(ratio * 100) / 100
            yield Finding(
                f"{mode}: {SIDEBAR}.{role} is {shown:.2f}:1 on {SIDEBAR}.{ground}, "
                f"below {minimum:g}:1",
                Refusal(
                    CONTRAST_CODES["mark" if minimum == MARK_CONTRAST else "text"],
                    f"{mode}.{SIDEBAR}.{role}",
                    shown,
                    f">= {minimum:g}:1 on {SIDEBAR}.{ground}",
                    nearest_passing(colour, minimum, under),
                ),
            )


def warnings(palette: Palette) -> list[Finding]:
    """The palette rules that warn and never fail a check: ink at 7:1 on the
    surface, an aim rather than a minimum (design kit, Compatibility)."""
    return [
        finding
        for mode in palette
        for finding in _on_surface(mode, palette[mode], "ink", INK_CONTRAST)
    ]


def rail_warnings(palette: Palette, settings: Mapping[str, object]) -> list[Finding]:
    """A dark sidebar in light mode under a light rail. The sidebar names the colours it
    is drawn in; what else stands on it, such as a warning, follows
    components.rail.style and would be dark on dark. It warns, since the sidebar's own
    text is held to its pairs either way."""
    components = settings.get("components")
    rail = components.get("rail") if isinstance(components, Mapping) else None
    style = rail.get("style") if isinstance(rail, Mapping) else None
    if style == "dark" or not panel(palette):
        return []
    return [
        Finding(
            f"light: the {SIDEBAR} is dark, and components.rail.style is not",
            Refusal(
                codes.PALETTE_SIDEBAR_RAIL,
                "components.rail.style",
                style or "light",
                f"dark where light's {SIDEBAR} is dark",
                "dark",
            ),
            warning=True,
        )
    ]


ON_SURFACE_CODES = {
    "input": codes.PALETTE_CONTRAST_INPUT,
    "ink": codes.PALETTE_CONTRAST_INK,
}


def _on_surface(
    mode: str, colours: Mapping[str, str], role: str, minimum: float
) -> Iterator[Finding]:
    """role on the surface below minimum: input at 3:1 refuses, ink at 7:1 warns."""
    surface = colours["surface"]
    solid = over(colours[role], surface)
    ratio = contrast(solid, surface)
    if ratio < minimum:
        shown = math.floor(ratio * 100) / 100
        yield Finding(
            f"{mode}: {role} is {shown:.2f}:1 on surface, below {minimum:g}:1",
            Refusal(
                ON_SURFACE_CODES[role],
                f"{mode}.{role}",
                shown,
                f">= {minimum:g}:1 on surface",
                nearest_passing(solid, minimum, surface),
            ),
            warning=role == "ink",
        )


def _dark_grounds(mode: str, colours: Mapping[str, str]) -> Iterator[Finding]:
    """In dark mode the page, surface and raised surface each lighter than the one
    before: shadows vanish on dark grounds, so a raised thing is lighter."""
    if mode != "dark":
        return
    for before, now in pairwise(DARK_GROUNDS):
        below = oklch(over(colours[before], colours["page"]))[0]
        colour = over(colours[now], colours["page"])
        lightness = oklch(colour)[0]
        if lightness <= below:
            yield Finding(
                f"{mode}: {now} (L {lightness:.3f}) is not lighter than {before} "
                f"(L {below:.3f})",
                Refusal(
                    codes.PALETTE_GROUNDS_ORDER,
                    f"{mode}.{now}",
                    round(lightness, 3),
                    f"OKLCH L strictly lighter than {before}",
                    nearest(colour, "lightness", _lighter_than(below)),
                ),
            )


def _lighter_than(lightness: float) -> Callable[[str], bool]:
    return lambda colour: oklch(colour)[0] > lightness


def _nav_highlight(mode: str, colours: Mapping[str, str]) -> Iterator[Finding]:
    """The page's ink on the nav highlight, at text contrast. The colour that moves
    is the highlight, so it is what the suggestion changes."""
    ink = over(colours["ink"], colours["surface"])
    ground = over(colours["nav-highlight"], colours["surface"])
    ratio = contrast(ink, ground)
    if ratio < TEXT_CONTRAST:
        shown = math.floor(ratio * 100) / 100
        yield Finding(
            f"{mode}: ink is {shown:.2f}:1 on nav-highlight, below {TEXT_CONTRAST:g}:1",
            Refusal(
                codes.PALETTE_CONTRAST_TEXT,
                f"{mode}.nav-highlight",
                shown,
                f">= {TEXT_CONTRAST:g}:1 for ink on it",
                nearest_passing(ground, TEXT_CONTRAST, ink),
            ),
        )


def _categorical(mode: str, colours: Mapping[str, str]) -> Iterator[Finding]:
    low, high = LIGHTNESS[mode]

    def in_band(colour: str) -> bool:
        return low <= oklch(colour)[0] <= high

    def has_chroma(colour: str) -> bool:
        return oklch(colour)[1] >= MIN_CHROMA and in_band(colour)

    for role in CATEGORICAL:
        lightness, chroma, _ = oklch(colours[role])
        if not in_band(colours[role]):
            yield Finding(
                f"{mode}: {role} has OKLCH lightness {lightness:.3f}, "
                f"outside {low:g} to {high:g}",
                Refusal(
                    codes.PALETTE_LIGHTNESS,
                    f"{mode}.{role}",
                    round(lightness, 3),
                    f"OKLCH L {low:g} to {high:g}",
                    nearest(colours[role], "lightness", in_band),
                ),
            )
        if chroma < MIN_CHROMA:
            yield Finding(
                f"{mode}: {role} has chroma {chroma:.3f}, below {MIN_CHROMA:g}",
                Refusal(
                    codes.PALETTE_CHROMA,
                    f"{mode}.{role}",
                    round(chroma, 3),
                    f"OKLCH C >= {MIN_CHROMA:g}",
                    nearest(colours[role], "chroma", has_chroma),
                ),
            )
    for first, second in pairwise(CATEGORICAL):
        pair = colours[first], colours[second]
        for vision in ("protan", "deutan", None):
            apart = math.floor(separation(*pair, vision) * 10) / 10
            minimum = MIN_SEPARATION if vision is None else MIN_CVD_SEPARATION
            if apart < minimum:
                where = "in normal vision" if vision is None else f"under {vision}"
                yield Finding(
                    f"{mode}: {first} and {second} are {apart:.1f} apart {where}, "
                    f"below {minimum:g}",
                    Refusal(
                        SEPARATION_CODES[vision],
                        f"{mode}.{second}",
                        apart,
                        f">= {minimum:g} from {first}",
                        None,
                    ),
                )


def _sequential(mode: str, colours: Mapping[str, str]) -> Iterator[Finding]:
    lightnesses = [oklch(colours[role])[0] for role in SEQUENTIAL]
    darker = mode == "light"
    for index in range(1, len(SEQUENTIAL)):
        now, before = SEQUENTIAL[index], SEQUENTIAL[index - 1]
        change = lightnesses[index] - lightnesses[index - 1]
        if (change >= 0) if darker else (change <= 0):
            direction = "darker" if darker else "lighter"
            yield Finding(
                f"{mode}: {now} (L {lightnesses[index]:.2f}) is not {direction} "
                f"than {before} (L {lightnesses[index - 1]:.2f})",
                Refusal(
                    codes.PALETTE_SEQUENTIAL,
                    f"{mode}.{now}",
                    round(lightnesses[index], 3),
                    f"OKLCH L strictly {direction} than {before}",
                    None,
                ),
            )
