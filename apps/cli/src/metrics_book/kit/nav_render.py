"""The rules `mb shell preview` tests on the navigation (packages/parts/nav.yml,
docs/specs/2026-12-23-parts-and-templates.md, D8).

The kit_preview job's child draws the app's front page and hands back facts: which
entries and tools the navigation was given, where Tab went, what Enter opened, and
the measuring script's colours and boxes. This module decides, as kit/render.py
does for a page. It runs in the worker, so nothing here trusts a fact's shape.

One finding for each rule that failed in a shot, named as the rule; what Tab misses,
its order and Enter are one each. What the project's own drawing did is `project` and
refuses. What our navigation or the host around a drawing did is `core`, which informs.
"""

import copy
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from itertools import pairwise
from typing import Any, Final

from metrics_book.kit.render import (
    CORE,
    PROJECT,
    SLACK_PX,
    TAP_PX,
    TAP_WIDTH,
    Measurement,
    Roles,
    error_finding,
    safe_selector,
    size_name,
    text_findings,
    unmeasured_findings,
)
from metrics_book.output import codes

CODES: Final = (
    codes.NAV_FALLS_BACK,
    codes.NAV_ENTRY_REACHABLE,
    codes.NAV_CURRENT_MARKED,
    codes.NAV_EVERYTHING_FITS,
    codes.NAV_READABLE,
    codes.KIT_RENDER_ERROR,
)

# What a shot is given: the project's own entries, 40 long ones with a count of
# 12,000, or none.
OWN: Final = "own"
MANY: Final = "many"
NONE: Final = "none"
SCENES: Final = (OWN, MANY, NONE)
# From this width the navigation stands beside or above the screen; below it, it is
# in the drawer behind the bar's menu button (apps/web/src/shell/nav.tsx).
WIDE: Final = 1024
TARGET_PX: Final = 24.0
MANY_ENTRIES: Final = 40
# The value of the finding when Enter was not tried on every entry in time.
UNFINISHED: Final = "keys_unfinished"
# The value when a script drew nothing and said nothing.
DREW_NOTHING: Final = "drew nothing within 2 seconds"
# The value when it never returned, with the limit in seconds.
NEVER_RETURNED: Final = "the script did not finish within {} seconds"
# The value when it drew, and stopped without a word while it was used.
STOPPED: Final = "stopped while it was used"
# The value when a drawing below WIDE was not drawn as on a touch screen.
NOT_TOUCH: Final = "not_a_touch_screen"

LISTS: Final = ("home", "teams", "space", "recent", "groups", "resources")
TOOLS: Final = ("search", "alerts", "help")
# What the host's bar holds below WIDE beside its menu button (PhoneBar in
# apps/web/src/shell/nav.tsx), so a drawing in the menu may leave it out.
BAR_TOOLS: Final = frozenset(TOOLS)
# How much of a name leaves the page: more than plain() shows, so a secret in it is
# whole when the worker takes it out.
NAME_MAX: Final = 1000
# At most this many entries and tools are asked for, and as many in one folder.
MOST: Final = 400
COUNT_DATASET: Final = "mb_preview"
COUNT_METRIC: Final = "entries"
# GET /api/v1/metrics/mb_preview.entries and POST /api/v1/query of it, as far as
# the navigation reads them. The render child answers both itself.
COUNT_DEFINITION: Final[Mapping[str, object]] = {
    "name": COUNT_METRIC,
    "label": "orders waiting for a decision",
    "dataset": COUNT_DATASET,
    "format": "#,##0",
    "tags": [],
    "values": {"date": f"{COUNT_DATASET}.day"},
}
COUNT_ANSWER: Final[Mapping[str, object]] = {
    "result": {"fields": ["value"], "records": [[12000]]},
    "columns": [],
    "has_more": False,
    "next_cursor": None,
    "masked_fields": [],
}


def scene_shell(shell: Mapping[str, Any], scene: str) -> dict[str, Any]:
    """The `/api/v1/shell` answer a scene is drawn from. The project's own choice
    of navigation stays: its script, place, size and order."""
    made = copy.deepcopy(dict(shell))
    if scene == OWN:
        return made
    nav = made.setdefault("parts", {}).setdefault(
        "nav", {"template": "side", "hide": [], "order": []}
    )
    # An own front screen would leave the front page for a page of its own.
    made["parts"].pop("screens", None)
    if scene == NONE:
        made["groups"] = []
        made["guides"] = []
        nav["hide"] = [*LISTS, *TOOLS]
        return made
    nav["hide"] = [name for name in nav.get("hide", []) if name != "groups"]
    off = made.get("ui", {}).get("sections", {})
    off["off"] = [name for name in off.get("off", []) if name != "pages"]
    # A dimension's default would ask for a dataset that is not there.
    made["filters"] = [
        each for each in made.get("filters", []) if each.get("kind") != "dimension"
    ]
    made["groups"] = [
        {
            "name": "Returns, refunds and exchanges across every warehouse",
            "pages": [
                {
                    "path": f"preview/entry_{number:02}",
                    "title": f"Refunded and exchanged orders by warehouse and carrier "
                    f"{number:02}",
                    "kind": "dashboard",
                    "icon": None,
                    "subpages": [],
                    "badge": {"dataset": COUNT_DATASET, "metric": COUNT_METRIC}
                    if number == 1
                    else None,
                }
                for number in range(1, MANY_ENTRIES + 1)
            ],
        }
    ]
    return made


def badges(shell: Mapping[str, Any]) -> set[tuple[str, str]]:
    """The dataset and metric of each count the navigation shows."""
    return {
        (str(badge["dataset"]), str(badge["metric"]))
        for group in shell.get("groups", [])
        for page in group.get("pages", [])
        if isinstance(badge := page.get("badge"), Mapping)
        and {"dataset", "metric"} <= set(badge)
    }


def wanted(nav: object, *, menu: bool = False) -> list[dict[str, object]]:
    """What a person has to be able to reach: the tools, and each entry with an
    address that is not inside something folded, in the object's order. A closed
    folder of a group stands for the entries in it, which come with it: a drawing
    that has no folders draws those. In the phone's menu a tool the host's bar holds
    is marked, and may be left out. Names are cut and kept printable, since a script
    can change the object it was given."""
    if not isinstance(nav, Mapping):
        return []
    found: list[dict[str, object]] = []

    def made(kind: str, item: Mapping[str, Any]) -> dict[str, object]:
        return {
            "kind": kind,
            "id": plain(item.get("id"), NAME_MAX),
            "label": plain(item.get("label"), NAME_MAX),
            "href": plain(item.get("href"), NAME_MAX) if item.get("href") else None,
            "current": item.get("current")
            if item.get("current") in {"page", "section", "parent"}
            else None,
            "count": isinstance(item.get("count"), Mapping),
            "in_bar": menu and kind == "tool" and item.get("id") in BAR_TOOLS,
        }

    def walk(entries: object, folders: object = None, depth: int = 0) -> None:
        closed = {
            str(folder["id"]): made("folder", folder)
            for folder in _maps(folders)
            if folder.get("id") is not None and folder.get("open") is not True
        }
        for entry in _maps(entries) if depth < 8 else ():
            folder = closed.get(str(entry.get("folder")))
            if folder is not None:
                if entry.get("href"):
                    if "inside" not in folder:
                        found.append(folder)
                    inside = folder.setdefault("inside", [])
                    assert isinstance(inside, list)
                    if len(inside) < MOST:
                        inside.append(made("entry", entry))
                continue
            if entry.get("href"):
                found.append(made("entry", entry))
            if entry.get("open") is True:
                walk(entry.get("entries"), entry.get("folders"), depth + 1)

    for tool in nav["tools"] if isinstance(nav.get("tools"), list) else ():
        if isinstance(tool, Mapping):
            found.append(made("tool", tool))
    walk(nav.get("entries"))
    return found[:MOST]


def asked_of(nav: Mapping[str, object]) -> dict[str, object]:
    """How much of a shot was tested, for measurements.json: a rule that found
    nothing to test says so here."""
    opened = nav.get("opened")
    answers = opened if isinstance(opened, list) else []
    items, standing = _maps(nav.get("wanted")), _maps(nav.get("standing"))
    return {
        "drawn": nav.get("drawn") if nav.get("drawn") in {"own", "ours"} else None,
        "entries_and_tools": len(items) - _folders(items),
        "closed_folders": _folders(items),
        "tab_stops": len(_maps(nav.get("stops"))),
        "enter_tried": sum(type(answer) is bool for answer in answers),
        "current": sum(item.get("current") is not None for item in items),
        "count_given": any(each.get("count") is True for each in (*items, *standing)),
    }


def plain(value: object, most: int = 120) -> str:
    text = "".join(c if c.isprintable() else " " for c in str(value or "")[:most])
    return text


def cleaned(
    nav: Mapping[str, object], clean: Callable[[str], str]
) -> dict[str, object]:
    """The facts with every name read from the page put through clean, before a
    finding quotes one."""

    def each(value: object) -> object:
        if isinstance(value, str):
            return clean(value)
        if isinstance(value, list):
            return [each(item) for item in value]
        if isinstance(value, Mapping):
            return {key: each(item) for key, item in value.items()}
        return value

    return {
        key: each(value) if key in {"wanted", "standing"} else value
        for key, value in nav.items()
    }


@dataclass(frozen=True)
class Shot:
    scene: str
    width: int
    height: int
    mode: str
    colours: Mapping[str, str]
    # shell/<name>.js, or None where the project uses one of ours.
    template: str | None

    @property
    def size(self) -> str:
        return size_name(self.width, self.height)

    def finding(
        self,
        code: str,
        field: str,
        value: float | str | None,
        rule: str,
        suggestion: str,
        owner: str,
    ) -> Measurement:
        given = {
            OWN: "",
            MANY: f"With {MANY_ENTRIES} entries and long names: ",
            NONE: "With no entries: ",
        }[self.scene]
        return Measurement(
            code, self.size, self.mode, field, value, given + rule, suggestion, owner
        )


def never_returned(shot: Shot, seconds: int) -> list[Measurement]:
    """The one finding of a shot whose browser was ended. It is apart from the
    other findings, so that nothing read out of a page can select it."""
    return [
        shot.finding(
            codes.NAV_FALLS_BACK,
            str(shot.template),
            NEVER_RETURNED.format(seconds),
            f"{shot.template} did not finish, so the preview ended its browser. "
            "A person's page would freeze or show our navigation, at the side.",
            f"Give every loop in {shot.template} an end. Slow work that does "
            "end fits after mb dev up with a higher "
            "KIT_PREVIEW_SCRIPT_SECONDS (2 to 60).",
            PROJECT,
        )
    ]


def nav_findings(
    shot: Shot,
    nav: Mapping[str, object],
    frames: Sequence[Mapping[str, object]],
    *,
    thrown: Sequence[str] = (),
    errors: Sequence[str] = (),
    core_errors: Sequence[str] = (),
) -> list[Measurement]:
    """Every finding of one shot. thrown, errors and core_errors are redacted
    lines: what was thrown and not caught,
    what the drawing logged and what the app logged."""
    found: list[Measurement] = []
    own = shot.template is not None and nav.get("drawn") == "own"
    if shot.template is not None and not own:
        said = " | ".join([*thrown, *errors])[:512]
        stopped = nav.get("stopped") is True
        # Ours stands in its place, and ours is not what the project drew.
        return [
            shot.finding(
                codes.NAV_FALLS_BACK,
                shot.template,
                said or (STOPPED if stopped else DREW_NOTHING),
                f"{shot.template} did not start or stopped, so our navigation is "
                "shown in its place, at the side.",
                _fallback_fix(shot, said=bool(said), stopped=stopped),
                PROJECT,
            ),
            *_logged(shot, (), core_errors),
        ]
    owner = PROJECT if own else CORE
    items = _maps(nav.get("wanted"))
    standing = _maps(nav.get("standing"))
    asked = _asked(items, standing)
    found += _reachable(shot, nav, items, standing, owner)
    found += _marked(shot, items, standing, owner)
    # Only where it was asked: a frame that is no touch screen draws small targets.
    touch = nav.get("touch") is not False
    drawing = [
        frame for frame in frames if frame.get("child") is True and _place(frame) >= 2
    ]
    host = [frame for frame in frames if frame.get("child") is not True]
    measured = [(drawing, PROJECT), (host, CORE)] if own else [(host, CORE)]
    for group, whose in measured:
        seen = [frame for frame in group if frame.get("unmeasured") is not True]
        # Where a drawing stands, what the host draws around it was there before.
        missing = (
            [
                items[index]
                for index in asked
                if index < len(standing) and standing[index].get("found") is not True
            ]
            if shot.scene == MANY and whose == owner
            else []
        )
        found += _fits(shot, seen, missing, len(asked), whose)
        found += _readable(shot, seen, whose, touch=touch)
        found += [
            replace(each, suggestion=_ours(each.suggestion), owner=PROJECT)
            for each in unmeasured_findings(group, shot.size, shot.mode)
        ]
    if own and not drawing:
        found.append(
            _unmeasured(shot, "the drawing", "frame_unmeasured", "was not measured")
        )
    if shot.width < WIDE and not touch:
        found.append(
            _unmeasured(
                shot,
                "The size of targets on a touch screen",
                NOT_TOUCH,
                "was not measured: the navigation's frame did not match "
                "(pointer: coarse)",
            )
        )
    left = nav.get("unfinished")
    if isinstance(left, int) and left > 0:
        found.append(
            _unmeasured(
                shot,
                "Enter",
                UNFINISHED,
                f"was not tried on {left} entries: the time for one shot ran out",
            )
        )
    found += _logged(shot, errors, [*thrown, *core_errors])
    return found


def _fallback_fix(shot: Shot, *, said: bool, stopped: bool) -> str:
    if said:
        return (
            f"Fix the first error in {shot.template}, then run mb shell preview "
            "again. A rejected promise nothing catches counts as an error too."
        )
    if stopped:
        return (
            f"Find what throws in {shot.template} after its first drawing: the host "
            "calls the function given to mb.onNav again each time an entry opens or "
            "the size changes. try and console.error in it show the error here."
        )
    if shot.scene == NONE:
        return (
            f"Let {shot.template} draw something with a size also when nav.entries "
            "and nav.tools are empty, such as nav.brand.name."
        )
    return (
        f"Draw inside mb.onNav((nav) => ...) in {shot.template} and put an element "
        "with a size in document.body; start again from mb shell template new <name>."
    )


def _unmeasured(shot: Shot, field: str, value: str, what: str) -> Measurement:
    # Nothing was proved, so it never passes, whoever drew it.
    return Measurement(
        codes.KIT_RENDER_ERROR,
        shot.size,
        shot.mode,
        field,
        value,
        f"{field} {what}.",
        "The renderer is at fault, not the drawing: report it with measurements.json."
        if value == NOT_TOUCH
        else "Run mb shell preview again with one --size; if it repeats, look for a "
        "script that takes long to draw.",
        PROJECT,
    )


def _logged(
    shot: Shot, errors: Sequence[str], core_errors: Sequence[str]
) -> list[Measurement]:
    return [
        replace(each, suggestion=_ours(each.suggestion))
        for lines, owner in ((errors, PROJECT), (core_errors, CORE))
        for each in (
            error_finding(line, shot.size, shot.mode, owner)
            for line in dict.fromkeys(lines)
        )
    ]


def _ours(suggestion: str | None) -> str | None:
    return suggestion and suggestion.replace("mb kit preview", "mb shell preview")


def named(item: Mapping[str, object]) -> str:
    said = plain(item.get("id")) or plain(item.get("label"))
    return f"tool {said}" if item.get("kind") == "tool" else said


def _some(items: Sequence[Mapping[str, object]]) -> str:
    more = len(items) - 5
    return ", ".join(named(item) for item in items[:5]) + (
        f" and {more} more" if more > 0 else ""
    )


def _folders(items: Sequence[Mapping[str, object]]) -> int:
    return sum(item.get("kind") == "folder" for item in items)


def _asked(
    items: Sequence[Mapping[str, object]], standing: Sequence[Mapping[str, object]]
) -> list[int]:
    """The places of the items a drawing has to hold: every one but what the host's
    bar holds, which counts only where the drawing has it too."""
    return [
        index
        for index, item in enumerate(items)
        if item.get("in_bar") is not True
        or (index < len(standing) and standing[index].get("found") is True)
    ]


def _reachable(
    shot: Shot,
    nav: Mapping[str, object],
    items: Sequence[Mapping[str, object]],
    standing: Sequence[Mapping[str, object]],
    owner: str,
) -> list[Measurement]:
    if shot.scene != OWN:
        return []
    found: list[Measurement] = []
    stops = _maps(nav.get("stops"))
    reached = {
        index for stop in stops for index in _numbers(stop.get("stands")) if index >= 0
    }
    asked = _asked(items, standing)
    total = len(asked)
    missing = [items[index] for index in asked if index not in reached]
    folders = _folders(items)
    if missing:
        found.append(
            shot.finding(
                codes.NAV_ENTRY_REACHABLE,
                named(missing[0]),
                _some(missing),
                f"Tab reaches {total - len(missing)} of {total} entries"
                + (", closed folders" if folders else "")
                + " and tools.",
                'Give an entry data-mb-entry="<id>" and a tool a <button> with its '
                "label that calls mb.tool(name). "
                + (
                    "Give a closed folder a <button> with its label that calls "
                    "mb.fold(id, true), or draw the entries in it. "
                    if _folders(missing)
                    else ""
                )
                + "Leave one out for everyone with "
                "parts.nav.settings.hide, never in the drawing.",
                owner,
            )
        )
    turned = out_of_order(stops)
    if turned is not None:
        first, then = (
            next(
                (
                    named(items[index])
                    for index in _numbers(stop.get("stands"))
                    if 0 <= index < len(items)
                ),
                "a control",
            )
            for stop in turned
        )
        found.append(
            shot.finding(
                codes.NAV_ENTRY_REACHABLE,
                then,
                f"{first}, then {then}",
                f"Tab goes back on the screen, from {first} to {then}.",
                "Add the elements to the page in the order they are read, and use "
                "no tabindex above 0 and no CSS order.",
                owner,
            )
        )
    opened = nav.get("opened")
    answers = opened if isinstance(opened, list) else []
    shut = [
        item for item, answer in zip(items, answers, strict=False) if answer is False
    ]
    if shut:
        # Enter is not tried on a folder: it opens no address.
        total -= folders
        found.append(
            shot.finding(
                codes.NAV_ENTRY_REACHABLE,
                named(shut[0]),
                _some(shut),
                f"Enter opens {total - len(shut)} of {total} entries and tools.",
                'Put data-mb-entry="<id>" on the element that takes the focus, or '
                "call mb.go(id) or mb.tool(name) in a <button>'s click handler.",
                owner,
            )
        )
    return found


_Box = tuple[float, float, float, float]


def out_of_order(
    stops: Sequence[Mapping[str, object]],
) -> tuple[Mapping[str, object], Mapping[str, object]] | None:
    """The first two stops where Tab goes against the reading order: to the left in
    one line, or up in one column. Up and to the side is the next column. Places
    are the document's, so scrolling moves none."""
    for before, after in pairwise(stops):
        a, b = _side_by_side(before, after)
        if a is None or b is None:
            continue
        same_line = min(a[3], b[3]) - max(a[1], b[1]) > SLACK_PX
        same_column = min(a[2], b[2]) - max(a[0], b[0]) > SLACK_PX
        if (same_line and b[2] <= a[0] + SLACK_PX) or (
            same_column and b[3] <= a[1] + SLACK_PX
        ):
            return before, after
    return None


def _side_by_side(
    before: Mapping[str, object], after: Mapping[str, object]
) -> tuple[_Box | None, _Box | None]:
    """The places of two stops in the same list. Where only one of them is in a
    list that scrolls, that list stands for it."""
    for a, b in zip(
        [*_maps(before.get("lists")), before],
        [*_maps(after.get("lists")), after],
        strict=False,
    ):
        if a.get("at") != b.get("at"):
            return _box(a), _box(b)
    return _box(before), _box(after)


def _box(stop: Mapping[str, object]) -> _Box | None:
    values = [stop.get(key) for key in ("left", "top", "right", "bottom")]
    if not all(
        isinstance(each, int | float) and not isinstance(each, bool) for each in values
    ):
        return None
    left, top, right, bottom = (float(str(each)) for each in values)
    return left, top, right, bottom


def _marked(
    shot: Shot,
    items: Sequence[Mapping[str, object]],
    standing: Sequence[Mapping[str, object]],
    owner: str,
) -> list[Measurement]:
    if shot.scene != OWN:
        return []
    for item, stands in zip(items, standing, strict=False):
        # One that is not drawn at all is the rule above's.
        if item.get("current") is None or stands.get("found") is not True:
            continue
        mark = stands.get("current")
        if mark in {"page", "step", "location", "true"}:
            continue
        return [
            shot.finding(
                codes.NAV_CURRENT_MARKED,
                named(item),
                "no aria-current" if mark is None else f"aria-current={plain(mark)}",
                f"{named(item)} is open and a screen reader is not told.",
                'data-mb-entry="<id>" sets aria-current for you; on another element '
                'write aria-current="page" when entry.current is page or section, '
                'and "true" when it is parent.',
                owner,
            )
        ]
    return []


def _fits(
    shot: Shot,
    frames: Sequence[Mapping[str, object]],
    missing: Sequence[Mapping[str, object]],
    total: int,
    owner: str,
) -> list[Measurement]:
    if missing:
        return [
            shot.finding(
                codes.NAV_EVERYTHING_FITS,
                named(missing[0]),
                f"{len(missing)} of {total} not drawn",
                f"{total - len(missing)} of {total} entries and tools are drawn.",
                "Draw every entry and let the list scroll: overflow: auto on the "
                "element that holds it.",
                owner,
            )
        ]
    cut = [
        (max(_px(fact.get("hidden_x")), _px(fact.get("hidden_y"))), fact)
        for frame in frames
        for fact in _maps(frame.get("texts"))
        if fact.get("ellipsis") is not True
    ]
    cut = [each for each in cut if each[0] > SLACK_PX]
    if not cut:
        return []
    most, fact = max(cut, key=lambda each: each[0])
    return [
        shot.finding(
            codes.NAV_EVERYTHING_FITS,
            safe_selector(fact.get("selector")),
            round(most),
            f"{len(cut)} texts are cut off, the most by {most:g} px, and nothing "
            "scrolls to them.",
            "overflow: auto on the list, and for a long name min-width: 0 with "
            "overflow: hidden, text-overflow: ellipsis and white-space: nowrap.",
            owner,
        )
    ]


def _readable(
    shot: Shot, frames: Sequence[Mapping[str, object]], owner: str, *, touch: bool
) -> list[Measurement]:
    found: list[Measurement] = []
    roles = Roles(shot.colours)
    faint = [
        each
        for frame in frames
        for each in text_findings(frame, roles, shot.size, shot.mode)
        if each.code == codes.KIT_RENDER_CONTRAST
    ]
    if faint:
        worst = min(faint, key=lambda each: float(each.value or 0))
        found.append(
            shot.finding(
                codes.NAV_READABLE,
                worst.field,
                worst.value,
                f"{len(faint)} texts are too faint; the faintest: {worst.rule}",
                str(worst.suggestion),
                owner,
            )
        )
    least = TAP_PX if shot.width == TAP_WIDTH and touch else TARGET_PX
    small = [
        (min(_px(control.get("width")), _px(control.get("height"))), control)
        for frame in frames
        for control in _maps(frame.get("controls"))
    ]
    small = [each for each in small if each[0] < least]
    if small:
        side, control = min(small, key=lambda each: each[0])
        found.append(
            shot.finding(
                codes.NAV_READABLE,
                safe_selector(control.get("selector")),
                side,
                f"{len(small)} targets are under {least:g} px on their short side; "
                f"the smallest is {side:g} px.",
                "min-height: calc(var(--mb-space-8) + var(--mb-space-3)) under "
                "@media (pointer: coarse), and as wide where only an icon shows."
                if least == TAP_PX
                else "min-height: var(--mb-space-8), and as wide where only an icon "
                "shows.",
                owner,
            )
        )
    return found


def _maps(value: object) -> list[Mapping[str, object]]:
    if not isinstance(value, list):
        return []
    return [each if isinstance(each, Mapping) else {} for each in value]


def _numbers(value: object) -> list[int]:
    if not isinstance(value, list):
        return []
    return [each for each in value if type(each) is int]


def _place(frame: Mapping[str, object]) -> int:
    index = frame.get("frame")
    return index if type(index) is int else -1


def _px(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return 0
    return float(value)
