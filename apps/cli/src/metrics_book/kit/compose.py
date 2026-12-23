"""The kit's composition checks (docs/specs/2026-12-07-design-kit.md, K6): how a
page or a report puts kit parts together, not what a declaration says. Each
refuses.

kit.compose.kpi_row reads a dashboard page file and counts tiles as the SPA does
(sectionRows in apps/web/src/pages/content.tsx): adjacent full-width kpi_tiles
blocks of one section with no `draw` share one row, and one with a `title`, a
`hint` or a `class` starts a row; a `class` shares its row with none.
kit.compose.glow and kit.compose.primary read a report or a custom block script,
and kit.compose.glow also adds up the glows of every block a page draws, each time
it is drawn.
"""

import re
from collections.abc import Callable, Iterator
from itertools import accumulate
from typing import cast

import yaml

from metrics_book.kit.variants import TAG, _markup
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import Finding

# One row of KPI tiles holds at most this many; the SPA's grid is eight wide.
MAX_TILES = 8
WIDTHS = ("full", "half", "third", "two_thirds")
SCRIPT_BODY = re.compile(r"<script\b[^<>]*>(.*?)(?:</script\s*>|\Z)", re.I | re.S)
COMMENT = re.compile(r"<!--.*?(?:-->|\Z)", re.S)
# A string literal of a script, or a comment to skip, in source order so a `//`
# inside a string is not a comment; a selector (`.mb-glow`) is not a use.
LITERAL = re.compile(
    r"""(["'`])((?:\\.|(?!\1)[^\\\n])*)\1|//[^\n]*|/\*.*?(?:\*/|\Z)""", re.S
)
# A literal that asks about a class rather than puts it on an element.
ASKS = re.compile(r"\.(?:contains|remove)\(\s*\Z")
MARKUP_CLASS = re.compile(
    r"""\sclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`<>=]+))""", re.I
)
MEMBER_BLOCKS = ("alerts", "records")
Reader = Callable[[str], str | None]
BLOCK_NAME = re.compile(r"[\w-]+")
TOKEN = re.compile(r"[^\s\"'`<>=]+")
MAPPING = yaml.nodes.MappingNode
SEQUENCE = yaml.nodes.SequenceNode


def _refuse(
    code: str,
    file: str,
    line: int,
    where: str,
    value: int,
    rule: str,
    fix: str,
    what: str,
) -> Finding:
    refusal = Refusal(code, f"{file}:{line} {where}", value, rule, fix)
    return Finding(what, refusal, file=file, line=line)


def _classes(text: str) -> Iterator[tuple[int, set[str]]]:
    """Each class attribute in the markup of text (comments, scripts and styles left
    out) with its line, and each string literal of a script with its line."""
    markup = _markup(text)
    for tag in TAG.finditer(markup):
        for found in MARKUP_CLASS.finditer(tag.group(0)):
            line = text.count("\n", 0, tag.start() + found.start()) + 1
            value = found.group(1) or found.group(2) or found.group(3) or ""
            yield line, set(value.split())
    for body in SCRIPT_BODY.finditer(
        COMMENT.sub(lambda m: " " * len(m.group(0)), text)
    ):
        yield from _literals(body.group(1), text.count("\n", 0, body.start(1)) + 1)


def _literals(script: str, first: int) -> Iterator[tuple[int, set[str]]]:
    line, counted = first, 0
    for found in LITERAL.finditer(script):
        # Count lines from the last literal, not from the start, so a long
        # minified line stays linear.
        line += script.count("\n", counted, found.start())
        counted = found.start()
        if found.group(1) is None or ASKS.search(
            script, max(0, found.start() - 40), found.start()
        ):
            continue
        # Markup in a string holds one use for each class attribute it writes.
        attributes = (
            list(MARKUP_CLASS.finditer(found.group(2))) if "<" in found.group(2) else []
        )
        if attributes:
            for each in attributes:
                value = each.group(1) or each.group(2) or each.group(3) or ""
                yield line, set(value.split())
        else:
            yield line, set(TOKEN.findall(found.group(2)))


def _uses(text: str, *, report: bool) -> list[tuple[int, set[str]]]:
    """Each class use of a report, or each string literal of a custom block."""
    return list(_classes(text) if report else _literals(text, 1))


def class_tokens(script: str) -> list[tuple[int, str]]:
    """Each word a script puts on an element as a class, with its line: the words
    of its string literals and of the class attributes in its markup."""
    found = [(line, token) for line, tokens in _literals(script, 1) for token in tokens]
    for attribute in MARKUP_CLASS.finditer(script):
        line = script.count("\n", 0, attribute.start()) + 1
        value = next((part for part in attribute.groups() if part is not None), "")
        found += [(line, token) for token in value.split()]
    return found


def check_script(text: str, name: str, *, report: bool) -> list[Finding]:
    """kit.compose.glow and kit.compose.primary in one report or custom block."""
    uses = _uses(text, report=report)
    glows = [line for line, tokens in uses if "mb-glow" in tokens]
    primaries = [line for line, tokens in uses if {"mb-button", "primary"} <= tokens]
    found: list[Finding] = []
    if len(glows) > 1:
        found.append(
            _refuse(
                codes.KIT_COMPOSE_GLOW,
                name,
                glows[1],
                "mb-glow",
                len(glows),
                "at most one mb-glow in a page or report",
                f"keep the first mb-glow (line {glows[0]}) and draw the rest "
                "as plain figures",
                f"{name} has {len(glows)} mb-glow, past the one a page holds",
            )
        )
    if len(primaries) > 1:
        found.append(
            _refuse(
                codes.KIT_COMPOSE_PRIMARY,
                name,
                primaries[1],
                "mb-button primary",
                len(primaries),
                "at most one mb-button primary in a report or a block",
                f"keep the first primary (line {primaries[0]}) and drop primary "
                "from the rest",
                f"{name} has {len(primaries)} mb-button primary, more than the one "
                "main action",
            )
        )
    return found


def _get(node: yaml.nodes.Node | None, key: str) -> yaml.nodes.Node | None:
    if not isinstance(node, MAPPING):
        return None
    for each, value in node.value:
        if each.value == key:
            return cast("yaml.nodes.Node", value)
    return None


def _tiles(inputs: yaml.nodes.Node) -> int:
    """The tiles of one kpi_tiles block that join a row: none when it is not full
    width or draws its own, else its metrics, as metricRefs counts them."""
    width = _get(inputs, "width")
    if width is not None and getattr(width, "value", None) in WIDTHS[1:]:
        return 0
    if _get(inputs, "draw") is not None:
        return 0
    metrics = _get(inputs, "metrics")
    return len(metrics.value) if isinstance(metrics, SEQUENCE) else 0


def _rows(root: yaml.nodes.Node | None, name: str) -> list[Finding]:
    """kit.compose.kpi_row in a dashboard: a section whose adjacent native KPI
    blocks hold more than eight tiles."""
    kind = _get(root, "kind")
    if kind is not None and getattr(kind, "value", None) != "dashboard":
        return []
    sections = _get(root, "sections")
    found: list[Finding] = []
    for s, section in enumerate(
        sections.value if isinstance(sections, SEQUENCE) else []
    ):
        blocks = _get(section, "blocks")
        rows: list[list[tuple[int, yaml.nodes.Node, int]]] = []
        # The last row takes the next block's tiles.
        shared = False
        for b, block in enumerate(blocks.value if isinstance(blocks, SEQUENCE) else []):
            for key, inputs in block.value if isinstance(block, MAPPING) else []:
                if key.value in MEMBER_BLOCKS:
                    # Shown only to people, so the SPA hides it for everyone else
                    # and the tiles on either side merge.
                    continue
                tiles = _tiles(inputs) if key.value == "kpi_tiles" else 0
                classed = _get(inputs, "class") is not None
                starts = classed or any(
                    _get(inputs, name) is not None for name in ("title", "hint")
                )
                if tiles and shared and not starts:
                    rows[-1].append((b, key, tiles))
                else:
                    rows.append([(b, key, tiles)])
                    shared = tiles > 0 and not classed
        for row in rows:
            total = sum(tiles for _, _, tiles in row)
            if total <= MAX_TILES:
                continue
            sums = list(accumulate(tiles for _, _, tiles in row))
            b, key, _ = row[next(i for i, run in enumerate(sums) if run > MAX_TILES)]
            where = f"sections[{s}].blocks[{b}] kpi_tiles"
            found.append(
                _refuse(
                    codes.KIT_COMPOSE_KPI_ROW,
                    name,
                    key.start_mark.line + 1,
                    where,
                    total,
                    "at most eight KPI tiles in one row",
                    f"move blocks[{b}:] into a new section (a title is optional), "
                    f"so block {b}, which brings tile {MAX_TILES + 1}, starts a "
                    "new row",
                    f"{name} {where} brings the row to {total} KPI tiles, past eight",
                )
            )
    return found


def _glows(root: yaml.nodes.Node | None, name: str, read: Reader) -> list[Finding]:
    """kit.compose.glow across a page: the glows of the script of each block it
    draws, counted each time the block is drawn."""
    sections = _get(root, "sections")
    total = 0
    first: str | None = None
    second: tuple[yaml.nodes.Node, str, str] | None = None
    for s, section in enumerate(
        sections.value if isinstance(sections, SEQUENCE) else []
    ):
        blocks = _get(section, "blocks")
        for b, block in enumerate(blocks.value if isinstance(blocks, SEQUENCE) else []):
            for key, inputs in block.value if isinstance(block, MAPPING) else []:
                draw = getattr(_get(inputs, "draw"), "value", None)
                if not isinstance(draw, str) or not BLOCK_NAME.fullmatch(draw):
                    continue
                script = read(draw)
                count = 0
                if script is not None:
                    uses = _uses(script, report=False)
                    count = sum("mb-glow" in tokens for _, tokens in uses)
                where = f"sections[{s}].blocks[{b}] {draw}"
                if count and first is None:
                    first = where
                if total <= 1 < total + count and second is None:
                    second = (key, where, draw)
                total += count
    if total <= 1 or second is None:
        return []
    key, where, draw = second
    return [
        _refuse(
            codes.KIT_COMPOSE_GLOW,
            name,
            key.start_mark.line + 1,
            where,
            total,
            "at most one mb-glow in a page or report",
            f"keep the first mb-glow ({first}) and draw {draw} as a plain figure",
            f"{name} draws {total} mb-glow, past the one a page holds",
        )
    ]


def check_page(
    text: str, name: str, read: Reader = lambda _name: None
) -> list[Finding]:
    """kit.compose.kpi_row and kit.compose.glow in one page file. read gives the
    text of blocks/<name>.js, or None when the project has no such block."""
    try:
        root = yaml.compose(text, Loader=yaml.SafeLoader)
    except (yaml.YAMLError, RecursionError, ValueError):
        return []
    return _rows(root, name) + _glows(root, name, read)
