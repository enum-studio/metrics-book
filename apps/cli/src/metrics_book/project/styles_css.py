"""Reads a project's styles.css and writes the copy the api serves
(docs/specs/2026-12-18-page-layouts.md, L3).

The reader takes a small part of CSS and refuses the rest by name, so nothing a
browser could read another way is ever read past: no backslash, nothing outside
printable ASCII but in a comment, no nested rule, no at-rule but @media, every
block and bracket closed. The served copy is written again from what was read,
never copied from the file, so no text of the file can end the layer or the
scope the core puts round it."""

import re
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from typing import Final

from metrics_book.output import codes

# A project's class goes into the page's markup under this prefix, so a selector
# can never reach a class of the core's own markup, such as .chip or .page-head.
OWN: Final = "own-"
# The app's layers in order (apps/web/src/styles.css), the project's last. Said
# here too, so the order holds whichever file the browser reads first.
LAYERS: Final = "theme, base, kit, components, utilities, tokens, project"
SCOPE: Final = "([data-mb-page]) to ([data-mb-sealed])"
SEALED: Final = "[data-mb-sealed]"
# Grounds every palette keeps readable under the core's own inks, alone or as the
# stops of a gradient.
_QUIET: Final = (
    r"var\(--mb-(?:page|surface|surface-raised|sunken|accent-soft|nav-highlight|"
    r"better-soft|worse-soft|warning-soft)\)"
)
QUIET_GROUNDS: Final = re.compile(
    rf"transparent|none|{_QUIET}|"
    rf"linear-gradient\((?:[a-z0-9 ]+, ?)?{_QUIET}[ 0-9%]*(?:, ?{_QUIET}[ 0-9%]*)+\)"
)
# What a sealed element holds of its own for each property a child takes from its
# parent. In the lowest layer: a value there still beats an inherited one, and the
# element's own look, which stands in the layers above, still wins.
SEALED_VALUES: Final = {
    "accent-color": "var(--mb-accent)",
    "caret-color": "auto",
    "color": "var(--mb-ink)",
    "cursor": "auto",
    "font-family": "var(--mb-font-text)",
    "font-size": "var(--mb-type-body)",
    "font-style": "normal",
    "font-variant-numeric": "normal",
    "font-weight": "400",
    "hyphens": "manual",
    "letter-spacing": "normal",
    "line-height": "1.5",
    "list-style-position": "outside",
    "list-style-type": "none",
    "overflow-wrap": "break-word",
    "text-align": "start",
    "text-transform": "none",
    "text-wrap": "wrap",
    "white-space": "normal",
}

# A sealed element stands over what a neighbour paints, as wide as its longest word.
# In the lowest layer, so one that has a place of its own keeps it. A table has a
# rule of its own below, since its heads slide over its cells.
STANDING: Final = (
    "[data-mb-page]:is({classes}, :has({classes})) "
    "[data-mb-sealed]:not(table *, dialog, [popover]) "
    "{{ position: relative; z-index: 1; min-inline-size: min-content; }}"
)
# A table's cell has no neighbouring box, but another cell's inline ground paints
# past its row. Under the heads and columns a table holds (z-index 1 to 3).
STANDING_IN_TABLES: Final = (
    "[data-mb-page]:is({classes}, :has({classes})) "
    "table [data-mb-sealed]:not(dialog, [popover]) "
    "{{ position: relative; z-index: 0; min-inline-size: min-content; }}"
)
# The words of the column that holds still wrap in it, so they never lie over the
# cell beside it, and in a frame with no room beside it the column moves as the rest.
# Outside every layer, so no rule of the project's undoes it.
HELD_COLUMN: Final = (
    "[data-mb-page]:is({classes}, :has({classes})) "
    ".data-matrix tbody tr > :first-child :not(.sr-only) "
    "{{ white-space: normal; text-wrap: wrap; overflow-wrap: break-word; }}\n"
    "@container data-table (width < 16rem) {{ "
    "[data-mb-page]:is({classes}, :has({classes})) "
    ".data-matrix tr > :first-child {{ position: static; }} }}"
)
# A rule in a scope looks inside the scope's root alone. The page is that root, and
# may have a class too, so each rule says that its class stands on either.
_HERE: Final = ":where(:scope, :scope *)"
CHIP: Final = "[data-mb-chip]"
# The most a row that may stick takes. A phone keeps room for a chip's value, and the
# row never fills the window. A chip's type has its cap in the chips' floor
# (pages/filter-chips.css).
BAR_CAPS: Final = {
    "padding": "var(--mb-space-4)",
    "margin": "var(--mb-space-4)",
    "gap": "var(--mb-space-2)",
    "font-size": "var(--mb-type-heading)",
}
# The most the spacing and the type of some places take, whatever a rule says. Each
# is a selector for what stands there and the cap of each property.
CAPS: Final = (
    (
        ":is({0}, {0} *)".format(
            ':is([data-mb-part="filters"], [data-mb-part="actions"], '
            '[data-mb-part="views"])'
        ),
        BAR_CAPS,
    ),
    # The boxes round the blocks stand one in another, and each takes its spacing from
    # the width the blocks have.
    (":is([data-mb-page] :has([data-block]))", {"margin": "var(--mb-space-4)"}),
    # Every box in a block that is round a table or part of one: together they leave
    # its columns that hold still no room beside each other.
    (
        ":is([data-block] :is(:has(table), table, table *))",
        {
            "padding": "var(--mb-space-2)",
            "margin": "var(--mb-space-2)",
            "font-size": "var(--mb-type-heading)",
        },
    ),
    # A cell has the room of its row.
    (
        ":is([data-block] table :is(th, td))",
        {"padding": "var(--mb-space-4)", "margin": "var(--mb-space-4)"},
    ),
    # What a cell holds: its ground is painted past its line, over the next row.
    (
        ":is([data-block] table :is(th, td) *)",
        {
            "padding": "var(--mb-space-1)",
            "margin": "var(--mb-space-1)",
            "gap": "var(--mb-space-2)",
        },
    ),
    # What cuts a table at its edge: a rounder corner cuts a word in it.
    (
        ":is(.mb-pl-frame, .mb-pl, .data-matrix, .table-frame)",
        {"radius": "var(--mb-radius-card)"},
    ),
)

_CLASS = re.compile(r"\.([A-Za-z_-][\w-]*)")
_MEDIA = re.compile(r"@media\s+(.*)", re.DOTALL | re.IGNORECASE)
_NAME = re.compile(r"-{0,2}[a-zA-Z][\w-]*")


@dataclass(frozen=True)
class Problem:
    """What the file holds that is refused: where, the rule and what passes."""

    code: str
    line: int
    value: str
    rule: str
    suggestion: str
    selector: str = ""
    severity: str = "error"


@dataclass(frozen=True)
class Declaration:
    property: str
    value: str
    line: int


@dataclass(frozen=True)
class Rule:
    """One style rule: its selectors as written, one a comma, and what it sets."""

    selectors: tuple[str, ...]
    line: int
    media: str | None
    declarations: tuple[Declaration, ...]

    @property
    def selector(self) -> str:
        return ", ".join(self.selectors)


@dataclass
class Sheet:
    rules: list[Rule] = field(default_factory=list)
    problems: list[Problem] = field(default_factory=list)

    def classes(self) -> dict[str, int]:
        """Each class the file defines, the first of a selector, with its line."""
        found: dict[str, int] = {}
        for rule in self.rules:
            for selector in rule.selectors:
                if (own := own_class(selector)) is not None:
                    found.setdefault(own, rule.line)
        return found


class _UnreadableError(Exception):
    def __init__(self, at: int, value: str, rule: str, suggestion: str) -> None:
        super().__init__(rule)
        self.at, self.value, self.rule, self.suggestion = at, value, rule, suggestion


def own_class(selector: str) -> str | None:
    """The class a selector starts with, or None when it starts with none."""
    first = re.split(r"[\s>+~]", selector, maxsplit=1)[0]
    found = _CLASS.match(first.split("(", 1)[0])
    if found is None or found.group(1).startswith("mb-"):
        return None
    return found.group(1)


def split_top(text: str, separator: str) -> Iterator[tuple[int, str]]:
    """text split at a separator outside brackets and quotes, each part with
    where it starts."""
    depth, quote, start = 0, "", 0
    for index, char in enumerate(text):
        if quote:
            quote = "" if char == quote else quote
        elif char in "\"'":
            quote = char
        elif char in "([":
            depth += 1
        elif char in ")]":
            depth -= 1
        elif char == separator and depth == 0:
            yield start, text[start:index]
            start = index + 1
    yield start, text[start:]


def _blanked(text: str) -> str:
    """text with each comment blanked in place, or refused where a character or a
    comment could be read another way."""
    out: list[str] = []
    index = 0
    while index < len(text):
        if text.startswith("/*", index):
            close = text.find("*/", index + 2)
            if close < 0:
                raise _UnreadableError(
                    index, "/*", "A comment is closed", "Close it with */"
                )
            out.append(re.sub(r"[^\n]", " ", text[index : close + 2]))
            index = close + 2
            continue
        char = text[index]
        if char == "\\":
            raise _UnreadableError(
                index,
                text[index : index + 8].split("\n")[0],
                "No escape stands in the file: a backslash can spell a name the "
                "check would not see",
                "Write the characters themselves",
            )
        if char not in "\n\t\r" and not " " <= char <= "~":
            raise _UnreadableError(
                index,
                f"U+{ord(char):04X}",
                "Outside a comment the file holds plain ASCII",
                "Write the name in the letters a to z, digits and -",
            )
        if char in "\"'":
            close = text.find(char, index + 1)
            inside = text[index + 1 : close] if close > 0 else "\n"
            if not re.fullmatch(r"[\w ./:-]*", inside, re.ASCII):
                raise _UnreadableError(
                    index,
                    text[index : index + 24].split("\n")[0],
                    "Quotes stand only round the name in a hook, and are closed on "
                    "their line",
                    'Write it as [data-mb-part="title"]',
                )
            out.append(text[index : close + 1])
            index = close + 1
            continue
        out.append(char)
        index += 1
    return "".join(out)


def _block_end(css: str, start: int) -> int:
    """Where the block that opens at start closes."""
    depth = 0
    for index in range(start, len(css)):
        depth += {"{": 1, "}": -1}.get(css[index], 0)
        if depth == 0:
            return index
    raise _UnreadableError(start, "{", "A block is closed", "Close it with }")


def _balanced(css: str, start: int, end: int) -> None:
    """Refuses brackets that do not pair between start and end."""
    opened: list[tuple[int, str]] = []
    pairs = {")": "(", "]": "["}
    for index in range(start, end):
        char = css[index]
        if char in "([":
            opened.append((index, char))
        elif char in ")]" and (not opened or opened.pop()[1] != pairs[char]):
            raise _UnreadableError(
                index, char, "Brackets close in order", f"Remove {char}"
            )
    if opened:
        at, char = opened[0]
        raise _UnreadableError(
            at, char, "A bracket is closed", "Close it before ; or }"
        )


def read(text: str) -> Sheet:
    """The file's rules, and what of it cannot be read. A file that cannot be
    read to its end keeps the rules before that place."""
    sheet = Sheet()

    def line(offset: int) -> int:
        return text.count("\n", 0, offset) + 1

    try:
        css = _blanked(text)
        _rules(sheet, css, 0, len(css), None, line)
    except _UnreadableError as wrong:
        sheet.problems.append(
            Problem(
                codes.STYLES_SYNTAX,
                line(wrong.at),
                wrong.value,
                wrong.rule,
                wrong.suggestion,
            )
        )
    return sheet


def _rules(
    sheet: Sheet,
    css: str,
    start: int,
    end: int,
    media: str | None,
    line: Callable[[int], int],
) -> None:
    at = start
    while at < end:
        if css[at].isspace():
            at += 1
            continue
        stop = min(
            (found for each in "{;}" if (found := css.find(each, at, end)) >= 0),
            default=-1,
        )
        if stop < 0 or css[stop] == "}":
            raise _UnreadableError(
                at if stop < 0 else stop,
                css[at : at + 24].split("\n")[0] if stop < 0 else "}",
                "The file is rules: a selector, then its block in { }",
                "Remove it, or give it a block",
            )
        prelude = " ".join(css[at:stop].split())
        if css[stop] == ";":
            if not prelude.startswith("@"):
                raise _UnreadableError(
                    at, prelude[:40], "A declaration stands in a rule", "Give it one"
                )
            sheet.problems.append(_at_rule(prelude, line(at)))
            at = stop + 1
            continue
        close = _block_end(css, stop)
        if close >= end:
            raise _UnreadableError(stop, "{", "A block is closed", "Close it with }")
        if prelude.startswith("@"):
            asked = _MEDIA.fullmatch(prelude)
            if asked and media is None:
                query = " ".join(asked.group(1).lower().split())
                _rules(sheet, css, stop + 1, close, query, line)
            else:
                sheet.problems.append(_at_rule(prelude, line(at)))
        else:
            _balanced(css, at, stop)
            sheet.rules.append(
                Rule(
                    tuple(
                        " ".join(part.split()) for _, part in split_top(prelude, ",")
                    ),
                    line(at),
                    media,
                    tuple(_declarations(css, stop + 1, close, line)),
                )
            )
        at = close + 1


def _at_rule(prelude: str, line: int) -> Problem:
    name = prelude.split(" ", 1)[0].split("(", 1)[0].lower()
    if name in ("@media", "@supports", "@container"):
        return Problem(
            codes.STYLES_MEDIA,
            line,
            name if name != "@media" else prelude,
            "The one at-rule is @media, for print or one of the core's widths, and "
            "none stands in another",
            "Use @media (width < 640px), (width < 1024px), (width >= 1024px) or print",
        )
    if name.endswith("keyframes"):
        return Problem(
            codes.STYLES_HIDES,
            line,
            name,
            f"{name} moves on its own",
            "Use transition with var(--mb-duration-short) and var(--mb-ease)",
        )
    return Problem(
        codes.STYLES_IMPORT,
        line,
        name,
        "The file loads nothing and names no layer, scope, font or property of its "
        "own: the core puts it in its layer and scope",
        "Remove it"
        if name != "@font-face"
        else "Remove it: a font of your own is fonts in stack.yml's brand "
        "(mb help brand)",
    )


def _declarations(
    css: str, start: int, end: int, line: Callable[[int], int]
) -> list[Declaration]:
    body = css[start:end]
    if (nested := body.find("{")) >= 0:
        begins = max(body.rfind(each, 0, nested) for each in ";}") + 1
        raise _UnreadableError(
            start + begins + len(body[begins:]) - len(body[begins:].lstrip()),
            " ".join(body[begins:nested].split())[:40] or "{",
            "A rule holds declarations and no other rule",
            "Write it as a rule of its own, with the whole selector",
        )
    _balanced(css, start, end)
    found = []
    for offset, part in split_top(body, ";"):
        if not part.strip():
            continue
        at = start + offset + len(part) - len(part.lstrip())
        name, colon, value = part.partition(":")
        name = name.strip()
        if not colon or not _NAME.fullmatch(name) or not value.strip():
            raise _UnreadableError(
                at,
                " ".join(part.split())[:40],
                "A declaration is a property, a colon and a value",
                "Write it as padding: var(--mb-space-4);",
            )
        found.append(
            Declaration(name.lower(), " ".join(value.lower().split()), line(at))
        )
    return found


def served(rules: Iterable[Rule]) -> str:
    """The copy the api serves: the rules in the project's layer and scope, each
    followed by what its caps leave of it in some places, and ahead of them what keeps a
    parent's values out of the sealed elements and a neighbour off them."""
    rules = [rule for rule in rules if rule.declarations]
    classes = ", ".join(f".{OWN}{name}" for name in Sheet(rules).classes())
    lines = [f"@layer {LAYERS};", "@layer base {"]
    if classes:
        lines.append(STANDING.format(classes=classes))
        lines.append(STANDING_IN_TABLES.format(classes=classes))
    for rule in rules:
        if held := _held(rule):
            lines += _written(rule, held, f"{SEALED}")
        if any(_loud(each) for each in rule.declarations):
            lines += _written(rule, [("--chip-clear", "var(--mb-surface)")], CHIP)
    lines += ["}", "@layer project {", f"@scope {SCOPE} {{"]
    for rule in rules:
        lines += _written(
            rule, [(each.property, each.value) for each in rule.declarations]
        )
        for where, caps in CAPS:
            if capped := list(_capped(rule, caps)):
                lines += _written(rule, capped, on=where)
    lines += ["}", "}"]
    if classes:
        lines.append(HELD_COLUMN.format(classes=classes))
    return "\n".join([*lines, ""])


def _capped(rule: Rule, caps: Mapping[str, str]) -> Iterator[tuple[str, str]]:
    """What the rule says of each property that has a cap, held to it."""
    for each in rule.declarations:
        parts = each.property.split("-")
        # row-gap by gap, border-top-left-radius by radius, padding-left by padding.
        cap = caps.get(each.property) or caps.get(parts[-1]) or caps.get(parts[0])
        if cap is not None:
            yield (
                each.property,
                " ".join(
                    word if word == "0" else f"min({word}, {cap})"
                    for word in each.value.split()
                ),
            )


def _loud(declaration: Declaration) -> bool:
    return (
        declaration.property in ("background", "background-color", "background-image")
        and QUIET_GROUNDS.fullmatch(declaration.value) is None
    )


def _held(rule: Rule) -> list[tuple[str, str]]:
    held = {
        each.property: SEALED_VALUES[each.property]
        for each in rule.declarations
        if each.property in SEALED_VALUES
    }
    if any(_loud(each) for each in rule.declarations):
        held |= {
            "color": SEALED_VALUES["color"],
            "background-color": "var(--mb-surface)",
        }
    return list(held.items())


def _written(
    rule: Rule,
    declarations: Iterable[tuple[str, str]],
    inside: str | None = None,
    on: str = "",
) -> list[str]:
    """The rule for what its selectors find, for what is inside that, or for what
    of it is also `on`."""
    own = [
        _CLASS.sub(
            lambda found: (
                found.group()
                if found.group(1).startswith("mb-")
                else f".{OWN}{found.group(1)}"
            ),
            selector,
        )
        for selector in rule.selectors
    ]
    if inside is None:
        selector = ", ".join(
            _CLASS.sub(lambda found: found.group() + _HERE, each, count=1) + on
            for each in own
        )
    else:
        selector = f":is({', '.join(own)}) {inside}"
    body = " ".join(f"{name}: {value};" for name, value in declarations)
    written = f"{selector} {{ {body} }}"
    if rule.media is not None:
        written = f"@media {rule.media} {{ {written} }}"
    return [written]
