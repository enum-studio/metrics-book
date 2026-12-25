"""The kit render's checks (design kit, K6 layer 2): what the measuring script
found in a shot, turned into findings an agent can act on.

The kit_preview job (stack/runner) shoots a page or report at the four sizes
below in each mode and runs the core's measuring script
(metrics_book_runner/kit_measure.js) in every frame. The script returns facts
only: colours, sizes, boxes and selectors. This module decides, so the
thresholds are read in one place and contrast is the palette core's own
(palettes.colour), never a second formula. A colour is named by the palette
role whose value it is, never by its hex.

Each finding has an owner. `project` is what the project's files draw: a
report, a custom block's frame, and the text a page's YAML fills into a page
block. `core` is the app shell's own: its controls, tables and charts. Only the
project's findings refuse; the core's are listed for information, as the
core's to fix, and leave the exit code alone. The script tells them apart by
where an element sits in the DOM (kit_measure.js, owner).
"""

import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass
from typing import Final

from metrics_book.output import codes
from metrics_book.palettes.colour import contrast, luminance, over

# The four sizes, a fixed list: the job, its PNG check and the command refuse any
# other. 1280 by 800 is the stored previews' size, so a local shot matches.
SIZES: tuple[tuple[int, int], ...] = (
    (1920, 1080),
    (1280, 800),
    (768, 1024),
    (375, 812),
)
SIZE_NAMES = tuple(f"{width}x{height}" for width, height in SIZES)
# The specimen's target (K7): the kit sheet, /kit-preview, and the sign-in
# page. A page or report path never starts with "_", so it names neither.
SPECIMEN = "_specimen"
# The navigation's target (mb shell preview, kit/nav_render.py). No page may take
# either name (metrics_book.project.pages, RESERVED_PAGES).
NAVIGATION = "_nav"
ZOOM_WIDTH = 1280
TAP_WIDTH = 375
# The kit_preview job's budget for its shots, and how long it waits for the api
# to serve the checkout's SHA; mb kit preview waits for both and a margin.
JOB_SECONDS = 900
SHA_WAIT_SECONDS = 60
WAIT_SECONDS = JOB_SECONDS + SHA_WAIT_SECONDS + 60
PROJECT = "project"
CORE = "core"
# The value of the finding for a frame the script could not measure.
UNMEASURED = "frame_unmeasured"

TEXT_MINIMUM = 4.5
LARGE_TEXT_MINIMUM = 3.0
LARGE_PX = 24.0
LARGE_BOLD_PX = 18.66
MIN_PX = 11.0
PARAGRAPH_MIN_PX = 12.0
TAP_PX = 44.0
MAX_SERIES = 8
# A pixel or less is rounding, not a cut.
SLACK_PX = 1

TEXT_ROLES = ("ink", "ink-secondary", "ink-muted")
NEUTRAL_ROLES = frozenset(
    {
        *("page", "surface", "surface-raised", "sunken", "border", "input"),
        *("ink", "ink-secondary", "ink-muted"),
        *("chart-text", "chart-grid", "chart-axis"),
    }
)
SELECTOR = re.compile(r"[A-Za-z0-9_#.:()> -]{1,200}")
CODES = (
    codes.KIT_RENDER_CONTRAST,
    codes.KIT_RENDER_MIN_SIZE,
    codes.KIT_RENDER_ZOOM,
    codes.KIT_RENDER_CHART_LABEL,
    codes.KIT_RENDER_OVERFLOW,
    codes.KIT_RENDER_CLIPPED,
    codes.KIT_RENDER_TAP,
    codes.KIT_RENDER_SERIES,
    codes.KIT_RENDER_ERROR,
    codes.PAGES_TOP_BAND_OVER,
)
# Facts to weigh: a note never refuses, whoever it names.
NOTES: Final = (codes.PAGES_TOP_BAND_OVER,)
# The window widths a layout changes under (packages/layouts/README.md).
PHONE_UNDER = 640
TABLET_UNDER = 1024


@dataclass(frozen=True)
class Measurement:
    """One render finding: what, where, at which size and mode, and the fix."""

    code: str
    size: str
    mode: str
    field: str
    value: float | str | None
    rule: str
    suggestion: str | None
    owner: str = PROJECT

    def to_json(self) -> dict[str, object]:
        # The core's findings are information: the core fixes them, not the project.
        severity = "error" if self.owner == PROJECT else "info"
        if self.code in NOTES:
            severity = "warning"
        return {**asdict(self), "severity": severity}


def size_name(width: int, height: int) -> str:
    return f"{width}x{height}"


def parse_size(text: str) -> tuple[int, int] | None:
    """The size a name stands for, or None for anything outside the list."""
    return dict(zip(SIZE_NAMES, SIZES, strict=True)).get(text)


def safe_selector(value: object) -> str:
    """A selector as the script built it, or a placeholder for anything else."""
    return (
        value if isinstance(value, str) and SELECTOR.fullmatch(value) else "(element)"
    )


def solid(layers: Sequence[str]) -> str | None:
    """The colour of stacked grounds, nearest first, the last one opaque."""
    if not layers or not layers[-1].endswith("ff"):
        return None
    colour = layers[-1][:7]
    for layer in reversed(layers[:-1]):
        colour = over(layer, colour)
    return colour


class Roles:
    """A mode's palette, so a colour is told by the role whose value it is.

    A translucent role (a `worse-soft` such as #d98a801f) paints a colour of its
    own over whatever is under it, so it is matched blended over that layer.
    """

    def __init__(self, colours: Mapping[str, str]) -> None:
        self.colours: dict[str, str] = {}
        self.translucent: dict[str, str] = {}
        for role, value in colours.items():
            lowered = value.lower()
            if len(lowered) == 9 and not lowered.endswith("ff"):
                self.translucent[role] = lowered
            else:
                self.colours[role] = lowered[:7]

    def name(self, colour: str, below: str | None = None) -> str:
        """The role of a solid colour; with below, a translucent role drawn over
        it counts too."""
        for role, value in self.colours.items():
            if value == colour:
                return role
        if below is not None:
            for role, value in self.translucent.items():
                if over(value, below) == colour:
                    return role
        nearest = min(
            self.colours,
            key=lambda role: sum(
                (int(self.colours[role][i : i + 2], 16) - int(colour[i : i + 2], 16))
                ** 2
                for i in (1, 3, 5)
            ),
            default=None,
        )
        return f"a colour near {nearest}" if nearest else "a colour outside the palette"

    def is_neutral(self, colour: str) -> bool:
        return any(
            self.colours.get(role) == colour[:7].lower() for role in NEUTRAL_ROLES
        )

    def passing_text(self, ground: str, current: str, minimum: float) -> str | None:
        """The text role nearest the current colour that passes on this ground."""
        passing = [
            role
            for role in TEXT_ROLES
            if role in self.colours and contrast(self.colours[role], ground) >= minimum
        ]
        if not passing:
            return None
        return min(
            passing,
            key=lambda role: abs(luminance(self.colours[role]) - luminance(current)),
        )


def large(size: float, weight: int) -> bool:
    return size >= LARGE_PX or (size >= LARGE_BOLD_PX and weight >= 700)


def owner_of(value: object) -> str:
    """core only when the script said so; anything else refuses."""
    return CORE if value == CORE else PROJECT


def frame_ground(frame: Mapping[str, object]) -> list[str]:
    layers = frame.get("ground_layers")
    return [str(layer) for layer in layers] if isinstance(layers, list) else []


def text_findings(
    frame: Mapping[str, object], roles: Roles, size: str, mode: str
) -> Iterable[Measurement]:
    behind = frame_ground(frame)
    for fact in _list(frame.get("texts")):
        where = safe_selector(fact.get("selector"))
        owner = owner_of(fact.get("owner"))
        px = _number(fact.get("size"))
        if px is not None and px < MIN_PX:
            yield Measurement(
                codes.KIT_RENDER_MIN_SIZE,
                size,
                mode,
                where,
                round(px, 2),
                f"Visible text is {px:g} px; nothing is smaller than 11 px.",
                "font-size: var(--mb-type-meta)",
                owner,
            )
        elif px is not None and fact.get("paragraph") is True and px < PARAGRAPH_MIN_PX:
            yield Measurement(
                codes.KIT_RENDER_MIN_SIZE,
                size,
                mode,
                where,
                round(px, 2),
                f"Paragraph text is {px:g} px; text in a paragraph is at least 12 px.",
                "font-size: var(--mb-type-meta)",
                owner,
            )
        hidden = max(
            _number(fact.get("hidden_x")) or 0, _number(fact.get("hidden_y")) or 0
        )
        if hidden > SLACK_PX and fact.get("ellipsis") is not True:
            yield Measurement(
                codes.KIT_RENDER_CLIPPED,
                size,
                mode,
                where,
                round(hidden),
                f"Text is cut off by {hidden:g} px of its box, without an ellipsis.",
                "Use the component's own truncation (an ellipsis and the full text "
                "in a title), or a wider block.",
                owner,
            )
        if fact.get("disabled") is True:
            continue
        finding = _contrast(fact, behind, roles, size, mode, where, owner)
        if finding is not None:
            yield finding


def _contrast(
    fact: Mapping[str, object],
    behind: list[str],
    roles: Roles,
    size: str,
    mode: str,
    where: str,
    owner: str,
) -> Measurement | None:
    colour = fact.get("colour")
    ground = fact.get("ground")
    if not isinstance(colour, str) or not re.fullmatch(r"#[0-9a-f]{8}", colour):
        return None
    if not isinstance(ground, Mapping) or not isinstance(ground.get("layers"), list):
        return None
    layers = [str(layer) for layer in ground["layers"]]
    if ground.get("open") is True:
        layers += behind
    base = solid(layers)
    if base is None or colour.endswith("00"):
        return None
    text = over(colour, base)
    ratio = contrast(text, base)
    px = _number(fact.get("size")) or 0
    weight = int(_number(fact.get("weight")) or 400)
    minimum = LARGE_TEXT_MINIMUM if large(px, weight) else TEXT_MINIMUM
    if ratio >= minimum:
        return None
    # The nearest layer, named over the solid colour under it when it is see-through.
    under = solid(layers[1:]) if len(layers) > 1 else None
    text_role, ground_role = roles.name(text, base), roles.name(base, under)
    passing = roles.passing_text(base, text, minimum)
    return Measurement(
        codes.KIT_RENDER_CONTRAST,
        size,
        mode,
        where,
        round(ratio, 2),
        f"{text_role} on {ground_role} is {ratio:.2f}:1; "
        + (
            "large text needs 3:1."
            if minimum == LARGE_TEXT_MINIMUM
            else "text needs 4.5:1."
        ),
        f"{passing} for {text_role} on {ground_role}"
        if passing
        else f"ink on surface: no text role passes on {ground_role}",
        owner,
    )


CHART_SUGGESTION = (
    'data-mb-chart, or role="img", with an aria-label on the element that holds '
    "the chart, and the one-line summary under its title (data-mb-summary or a "
    "figcaption) in its figure or card"
)


def chart_findings(
    frame: Mapping[str, object], roles: Roles, size: str, mode: str
) -> Iterable[Measurement]:
    for chart in _list(frame.get("charts")):
        where = safe_selector(chart.get("selector"))
        owner = owner_of(chart.get("owner"))
        if chart.get("named") is not True or chart.get("alternative") is not True:
            missing = [
                part
                for part, present in (
                    ("accessible name", chart.get("named") is True),
                    ("visible summary or table", chart.get("alternative") is True),
                )
                if not present
            ]
            yield Measurement(
                codes.KIT_RENDER_CHART_LABEL,
                size,
                mode,
                where,
                where,
                f"The chart has no {' and no '.join(missing)}.",
                CHART_SUGGESTION,
                owner,
            )
        count = _series(chart.get("series"), roles)
        if count is not None and count > MAX_SERIES:
            yield Measurement(
                codes.KIT_RENDER_SERIES,
                size,
                mode,
                where,
                count,
                f"The chart drew {count} series; a chart draws at most eight.",
                'The top seven, with the rest grouped as "Other". A chart that '
                "colours one series by bar or cell says how many it drew with "
                'data-mb-series="1" on its data-mb-chart element.',
                owner,
            )


def _series(value: object, roles: Roles) -> int | None:
    """A declared data-mb-series as it is; otherwise the distinct colours of
    the lines drawn. Fills are never counted: a heatmap or bars coloured one by
    one are one series."""
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if not isinstance(value, Mapping):
        return None
    return len(
        {
            colour
            for colour in _strings(value.get("lines"))
            if re.fullmatch(r"#[0-9a-f]{8}", colour) and not roles.is_neutral(colour)
        }
    )


def layout_findings(
    frame: Mapping[str, object], width: int, size: str, mode: str
) -> Iterable[Measurement]:
    extra = _number(frame.get("overflow")) or 0
    if extra > SLACK_PX:
        culprit = frame.get("culprit")
        # A frame (a report, a custom block) is measured against its own width.
        window = int(_number(frame.get("width")) or width)
        yield Measurement(
            codes.KIT_RENDER_OVERFLOW,
            size,
            mode,
            safe_selector(culprit) if culprit else "page",
            round(extra),
            f"The page is {extra:g} px wider than the {window} px "
            + ("window." if window == width else "frame it sits in."),
            f"Let {safe_selector(culprit)} wrap or stack at this width."
            if culprit
            else "Find the block wider than the window and let it wrap or stack.",
            owner_of(frame.get("culprit_owner")),
        )
    if width != TAP_WIDTH:
        return
    for control in _list(frame.get("controls")):
        side = min(
            _number(control.get("width")) or 0, _number(control.get("height")) or 0
        )
        if side < TAP_PX:
            yield Measurement(
                codes.KIT_RENDER_TAP,
                size,
                mode,
                safe_selector(control.get("selector")),
                side,
                f"A control is {side:g} px on its short side at 375; "
                "a target is 44 by 44.",
                "The kit component for it (mb-button, mb-chip, mb-tabs), at least "
                "var(--tap) tall.",
                owner_of(control.get("owner")),
            )


def zoom_findings(
    before: Sequence[Mapping[str, object]],
    after: Sequence[Mapping[str, object]],
    size: str,
    mode: str,
) -> Iterable[Measurement]:
    """What doubling the type and leading tokens newly overflowed or cut off."""
    width = 0
    clipped_before = {
        safe_selector(fact.get("selector"))
        for frame in before
        for fact in _list(frame.get("texts"))
        if _hidden(fact) > SLACK_PX
    }
    overflow_before = sum(_number(frame.get("overflow")) or 0 for frame in before)
    for frame in after:
        width = int(_number(frame.get("width")) or width)
    overflow_after = sum(_number(frame.get("overflow")) or 0 for frame in after)
    if overflow_after > overflow_before + SLACK_PX:
        widest: Mapping[str, object] = next(
            (frame for frame in after if frame.get("culprit")), {}
        )
        culprit = widest.get("culprit")
        extra = overflow_after - overflow_before
        yield Measurement(
            codes.KIT_RENDER_ZOOM,
            size,
            mode,
            safe_selector(culprit) if culprit else "page",
            round(extra),
            f"With text at 200% the page is {extra:g} px wider than the {width} px "
            "window.",
            f"Let {safe_selector(culprit)} wrap: remove its fixed width or "
            "white-space: nowrap."
            if culprit
            else "Let the widest block wrap: remove a fixed width or "
            "white-space: nowrap.",
            owner_of(widest.get("culprit_owner")),
        )
    reported: set[str] = set()
    for frame in after:
        for fact in _list(frame.get("texts")):
            where = safe_selector(fact.get("selector"))
            hidden = _hidden(fact)
            if (
                hidden <= SLACK_PX
                or fact.get("ellipsis") is True
                or where in clipped_before
                or where in reported
            ):
                continue
            reported.add(where)
            blocker = fact.get("blocker")
            cause = (
                str(blocker)
                if blocker
                in {"height", "width", "white-space: nowrap", "white-space: pre"}
                else "its box"
            )
            yield Measurement(
                codes.KIT_RENDER_ZOOM,
                size,
                mode,
                where,
                round(hidden),
                f"With text at 200% {hidden:g} px of text is cut off.",
                f"{where}: remove the fixed {cause} that keeps it from wrapping."
                if cause in {"height", "width"}
                else f"{where}: remove {cause} that keeps it from wrapping.",
                owner_of(fact.get("owner")),
            )


def error_finding(
    message: str, size: str, mode: str, owner: str = PROJECT
) -> Measurement:
    """A console error or refused request. The core's are the lines the job
    proved came from a page's own frame; every other line is the project's."""
    return Measurement(
        codes.KIT_RENDER_ERROR,
        size,
        mode,
        "console",
        message,
        "The render logged an error or refused a request.",
        f"Read the redacted line in value and the {size}-{mode}.png beside "
        "measurements.json, then fix the failing query or block in the "
        "project's files and run mb kit preview again."
        if owner == PROJECT
        else "The app shell logged it; report it to the core with the line.",
        owner,
    )


def unmeasured_findings(
    frames: Sequence[Mapping[str, object]], size: str, mode: str
) -> Iterable[Measurement]:
    """A frame the script could not measure, named by its place and the shot."""
    for frame in frames:
        if frame.get("unmeasured") is not True:
            continue
        index = int(_number(frame.get("frame")) or 0)
        name = "the page" if index == 0 else f"frame {index}"
        yield Measurement(
            codes.KIT_RENDER_ERROR,
            size,
            mode,
            name,
            UNMEASURED,
            f"The measuring script could not run in {name} at {size} {mode}; "
            "nothing in it was checked.",
            f"Run mb kit preview again; if it repeats, read {size}-{mode}.png "
            "and the console findings of this shot: a frame that navigated away "
            "or crashed during the shot is the usual cause.",
            # Nothing in it was checked, so it never passes, whoever drew it.
            PROJECT,
        )


def shot_findings(
    frames: Sequence[Mapping[str, object]],
    colours: Mapping[str, str],
    width: int,
    height: int,
    mode: str,
    *,
    zoomed: Sequence[Mapping[str, object]] = (),
    errors: Sequence[str] = (),
    core_errors: Sequence[str] = (),
) -> list[Measurement]:
    """Every finding of one shot, each once."""
    size = size_name(width, height)
    roles = Roles(colours)
    found: list[Measurement] = []
    found += unmeasured_findings([*frames, *zoomed], size, mode)
    frames = [frame for frame in frames if frame.get("unmeasured") is not True]
    zoomed = [frame for frame in zoomed if frame.get("unmeasured") is not True]
    for frame in frames:
        found += text_findings(frame, roles, size, mode)
        found += chart_findings(frame, roles, size, mode)
        found += layout_findings(frame, width, size, mode)
    if zoomed:
        found += zoom_findings(frames, zoomed, size, mode)
    found += [error_finding(message, size, mode) for message in errors]
    found += [error_finding(message, size, mode, CORE) for message in core_errors]
    unique: dict[tuple[str, str, str], Measurement] = {}
    for each in found:
        unique.setdefault((each.code, each.field, str(each.value)), each)
    return list(unique.values())


def _hidden(fact: Mapping[str, object]) -> float:
    return max(_number(fact.get("hidden_x")) or 0, _number(fact.get("hidden_y")) or 0)


def _number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value) if value == value else None


def _list(value: object) -> list[Mapping[str, object]]:
    return (
        [item for item in value if isinstance(item, Mapping)]
        if isinstance(value, list)
        else []
    )


def _strings(value: object) -> list[str]:
    return (
        [item for item in value if isinstance(item, str)]
        if isinstance(value, list)
        else []
    )


def layout_width(window: int) -> str:
    """The width of a layout a window of this many pixels draws."""
    if window < PHONE_UNDER:
        return "phone"
    return "tablet" if window < TABLET_UNDER else "desktop"


def top_band(
    definition: Mapping[str, object],
    frame: Mapping[str, object],
    width: int,
    height: int,
    mode: str,
) -> tuple[dict[str, object] | None, list[Measurement]]:
    """What the rows over a block that fills the window took of this shot: the
    record beside the layout's figure, and the note when it is over it.

    `definition` is the page's layout_definition and `frame` the facts of the
    page's own frame, which the render child read and nothing trusts: its numbers
    are read as numbers and only the layout's row names are said. None where the
    layout does not scroll the block at this width, or no row was found over it.
    """
    widths = definition.get("widths")
    named = layout_width(width)
    held = widths.get(named) if isinstance(widths, Mapping) else None
    if not isinstance(held, Mapping) or held["body"]["scroll"] != "block":
        return None, []
    facts = frame.get("band")
    if not isinstance(facts, Mapping):
        return None, []
    body = facts.get("body")
    taken, root = _number(facts.get("band")), _number(facts.get("root_px"))
    if taken is None or root is None or not isinstance(body, Mapping):
        return None, []
    known = {row["row"] for row in held["top"]}
    rows = [
        {"name": str(row.get("name")), "height": round(tall)}
        for row in _list(facts.get("rows"))
        if str(row.get("name")) in known
        and (tall := _number(row.get("height"))) is not None
    ]
    figure = held["body"].get("top_band")
    figure_px = (
        round(float(figure.removesuffix("rem")) * root)
        if isinstance(figure, str)
        else None
    )
    size = {
        "width": round(_number(body.get("width")) or 0),
        "height": round(_number(body.get("height")) or 0),
    }
    name = str(definition.get("name"))
    record: dict[str, object] = {
        "layout": name,
        "width": named,
        "band_px": round(taken),
        "body": size,
        "top_band": figure,
        "top_band_px": figure_px,
        "rows": rows,
    }
    if figure_px is None or taken <= figure_px + SLACK_PX:
        return record, []
    said = ", ".join(f"{row['name']} {row['height']} px" for row in rows)
    fix = f"place its parts in fewer rows at the {named} width, leaving none out"
    note = Measurement(
        codes.PAGES_TOP_BAND_OVER,
        size_name(width, height),
        mode,
        "top_band",
        round(taken),
        f"At {width} px the rows above the block take {round(taken)} px, and the "
        f"layout {name} says at most {figure} ({figure_px} px) at the {named} "
        f"width. The rows: {said or 'none named by the layout'}. The block gets "
        f"{size['width']} by {size['height']} px.",
        f"mb layouts new <name> --extends {name}, then {fix}."
        if name in ("standard", "fill")
        else f"In layouts/{name}.yml, {fix}.",
    )
    return record, [note]


def folder_name(kind: str, target: str) -> str:
    """A target as one folder name under .metrics_book/state/kit-preview: no
    separator and no dot segment, so a page or report name cannot climb out."""
    if kind in {"specimen", "nav"}:
        return kind
    name = re.sub(r"[^A-Za-z0-9_-]+", "-", target).strip("-")
    return f"{kind}-{name}"[:120]
