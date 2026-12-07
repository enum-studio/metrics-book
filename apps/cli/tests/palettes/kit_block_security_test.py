"""Kit markers hide nothing: only the core's exact kit block is skipped by the
colour scan and left out of the template lock, so markers wrapped around a
report's own CSS cannot carry a colour or a change past either."""

import re
from pathlib import Path

import pytest
from test_kit_block import HARBOR, ROOT, stamped
from test_palette_reports import LOOK

from metrics_book.assets import ASSETS
from metrics_book.kit import block as kit
from metrics_book.palettes.render import strip_block, written
from metrics_book.palettes.reports import problems, stamp


def test_kit_markers_around_other_css_hide_nothing() -> None:
    text = stamped()
    # One declaration changed: no longer the core's kit block, so the report's own.
    altered = text.replace(
        "  background: var(--mb-surface);\n", "  background: #ff0000;\n", 1
    )
    found = problems(altered, "harbor", HARBOR, LOOK, kit=True)
    assert ("palette.report.colour", False) in [
        (f.refusal.code, f.warning) for f in found
    ]
    [warning] = [f for f in found if f.refusal.code.startswith("kit.")]
    assert warning.warning
    assert warning.what.startswith("has kit markers around its own CSS")
    assert "#ff0000" in strip_block(altered)
    # mb fmt leaves the foreign span for the scan and adds the current block.
    again = stamp(altered, "harbor", HARBOR, LOOK, kit=True) or ""
    assert "#ff0000" in again
    assert again.count(kit.block()) == 1


def test_a_kit_marker_with_a_known_body_but_a_forged_note_is_not_a_block() -> None:
    text = stamped()
    forged = text.replace(
        f"/* kit {kit.version()}: written by mb fmt from the core's kit; ",
        "/* kit 9.9.9: </style><script>; ",
        1,
    )
    lines = forged.splitlines()
    [(first, last)] = kit.spans(lines)
    assert not kit.is_kit(lines, first, last)
    assert "</style><script>" in strip_block(forged)


# What kit.css may hold, read from the file the core ships and from the wheel's
# copy: it reaches every report unscanned, so nothing in it may load, run, break out
# of a <style>, look like another block's marker or name a colour of its own.
SHIPPED = [ROOT / "packages/kit/kit.css", ASSETS / "kit" / "kit.css"]
LOADS = re.compile(r"(?:url|image|image-set|src|expression)\s*\(", re.IGNORECASE)
AT_RULE = re.compile(r"@([\w-]+)")
# @keyframes is the shimmer of mb-loading; kit.css uses no @supports.
AT_RULES = {"media", "keyframes"}
COLOUR_FUNCTION = re.compile(
    r"(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(", re.IGNORECASE
)
HEX_COLOUR = re.compile(r"#[0-9a-fA-F]{3,8}(?![\w-])")
BLOCK_MARKER = re.compile(r"/\*\s*(?:palette|look|kit|font)\b|<!--\s*font", re.I)
COMMENT = re.compile(r"/\*.*?\*/", re.DOTALL)
NAMED_COLOUR_WORDS = """
aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue
blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue
cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey
darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon
darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet
deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon
lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey
lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey
lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine
mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose
moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid
palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink
plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon
sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey
snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
whitesmoke yellow yellowgreen canvas canvastext linktext visitedtext activetext
buttonface buttontext buttonborder field fieldtext highlight highlighttext
selecteditem selecteditemtext mark marktext graytext accentcolor accentcolortext
"""
NAMED_COLOURS = NAMED_COLOUR_WORDS.split()
NAMED_COLOUR = re.compile(
    r"(?<![\w-])(?:" + "|".join(NAMED_COLOURS) + r")(?![\w-])", re.IGNORECASE
)


@pytest.mark.parametrize("path", SHIPPED, ids=["package", "wheel"])
def test_the_shipped_kit_css_loads_runs_and_colours_nothing(path: Path) -> None:
    text = path.read_text()
    assert path.read_bytes().isascii()
    for banned in ("\\", "<", "<!--", "-->", "\r", "\x0c"):
        assert banned not in text, f"kit.css holds {banned!r}"
    assert not LOADS.search(text)
    assert {name.lower() for name in AT_RULE.findall(text)} <= AT_RULES
    for number, line in enumerate(text.splitlines(), start=1):
        assert not BLOCK_MARKER.search(line), f"line {number} looks like a marker"
    rules = COMMENT.sub(" ", text)
    assert not COLOUR_FUNCTION.search(rules)
    assert not HEX_COLOUR.search(rules)
    assert not NAMED_COLOUR.search(rules), NAMED_COLOUR.search(rules)


def test_the_kit_css_guard_finds_what_it_names() -> None:
    """The patterns above find what they are for, so a pass means something."""
    assert LOADS.search("background: URL (x)") and LOADS.search("image-set(a)")
    assert COLOUR_FUNCTION.search("color: rgb(0 0 0)")
    assert not COLOUR_FUNCTION.search("color-mix(in oklab, var(--mb-ink) 8%, x)")
    assert HEX_COLOUR.search("color: #fff;") and NAMED_COLOUR.search("fill: Red;")
    assert not NAMED_COLOUR.search("color: transparent; fill: currentColor")
    assert BLOCK_MARKER.search("      /* kit 0.1.0: x */")
    assert AT_RULE.findall("@import x; @media y") == ["import", "media"]


RED = "      .x { color: #ff0000; }"
FORGED = [
    "other version",
    "crlf",
    "colour on the marker line",
    "dangling start",
    "inside look markers",
    "line separator",
    "form feed",
]


def _forged(how: str) -> tuple[str, str]:
    """A report whose kit span is forged as how says, and a text in it the scan must
    read."""
    text = stamped()
    lines = text.splitlines()
    [(first, last)] = kit.spans(lines)
    marker = lines[first]
    if how == "other version":
        other = marker.replace(kit.version(), "0.0.9")
        return text.replace(marker, other), other
    if how == "crlf":
        return text.replace("\n", "\r\n"), lines[first + 1]
    if how == "colour on the marker line":
        return text.replace(marker, f"{marker} .x {{ color: #ff0000; }}"), "#ff0000"
    if how == "dangling start":
        return "\n".join([*lines[:first], marker, RED, *lines[first:]]) + "\n", RED
    if how == "inside look markers":
        look_start = next(line for line in lines if "/* look " in line)
        forged = [
            *lines[:first],
            look_start,
            *lines[first : last + 1],
            "      /* look end */",
            *lines[last + 1 :],
        ]
        return "\n".join(forged) + "\n", lines[first + 1]
    separator = {"line separator": chr(0x2028), "form feed": chr(0x0C)}[how]
    body = "\n".join(lines[first + 1 : last])
    return text.replace(body, body.replace("\n", separator, 1)), lines[first + 1]


@pytest.mark.parametrize("how", FORGED)
def test_a_forged_kit_span_is_scanned_as_the_reports_own_css(how: str) -> None:
    forged, seen = _forged(how)
    ended = forged.splitlines(keepends=True)
    shown = {n for n, line in enumerate(ended) if seen in line}
    assert shown and not written(ended) & shown, "a forged span was skipped"
    assert seen in strip_block(forged)
    found = problems(forged, "harbor", HARBOR, LOOK, kit=True)
    if "#ff0000" in seen:
        assert "palette.report.colour" in [f.refusal.code for f in found]
    if how != "dangling start":
        assert any(f.refusal.code.startswith("kit.block.") for f in found)
        assert all(f.warning for f in found if f.refusal.code.startswith("kit."))
