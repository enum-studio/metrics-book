"""The kit's file checks (docs/specs/2026-12-07-design-kit.md, K6 layer 1): every
literal a report or a custom block writes where a kit token belongs, and every
palette role used outside the properties its row of K1 allows.

The project check warns on findings added since its format was released. The
explicit kit check refuses them. A file that is not UTF-8 refuses on both paths.
"""

import json
import re
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from functools import partial
from pathlib import Path

from metrics_book.brand import Settings
from metrics_book.brand.look import with_defaults
from metrics_book.brand.tokens import PANE_RADIUS, PILL_RADIUS, SPACE, TYPE
from metrics_book.kit.compose import check_page, check_script
from metrics_book.kit.css import (
    SCRIPT,
    STYLE_ATTRIBUTE,
    Declaration,
    declarations,
    own_text,
)
from metrics_book.kit.drawn import stretched, text_attributes
from metrics_book.kit.files import BLOCK_SUFFIX, BLOCKS_FOLDER, PAGES_FOLDER
from metrics_book.kit.variants import check_variants
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import TONE_ROLES, Finding

# The one list of properties each literal check reads, shared with the SPA's own
# test (apps/web/src/look_tokens.test.ts).
PROPERTIES_FILE = Path(__file__).with_name("properties.json")
SHARED = json.loads(PROPERTIES_FILE.read_text())
LITERAL: Mapping[str, tuple[str, ...]] = {
    code: tuple(names) for code, names in SHARED["literal"].items()
}
KEYWORDS = frozenset({"0", "auto", "none", "inherit", "initial", "unset"})
ZERO = re.compile(r"[+-]?0*\.?0+(?:[a-z]+)?")
PERCENT = re.compile(r"[+-]?\d*\.?\d+%")
LENGTH = re.compile(r"(-?\d*\.?\d+)(px|em|rem)")
# An SVG attribute's size, a number of px.
NUMBER = re.compile(r"\d*\.?\d+")
DURATION = re.compile(r"-?\d*\.?\d+m?s")
VARIABLE = re.compile(r"var\(\s*(--[\w-]+)\s*(?:,(.*))?\)", re.DOTALL)
NEGATIVE = re.compile(r"calc\(\s*-1\s*\*\s*var\(\s*--mb-([\w-]+)\s*\)\s*\)")
# A calc() of scaled tokens (mb help kit): each summand a token times a quarter
# step or a small whole number, or over 2 or 4, such as calc(var(--mb-space-1) / 2),
# or a plain value. Other factors reach any size off the scale, so they warn; a
# type size is never scaled.
CALC = re.compile(r"calc\((.*)\)", re.DOTALL)
SUMMAND = re.compile(r"\s+[+-]\s+")
_TIMES = r"(?:-1|0?\.25|0?\.5|0?\.75|[2-5])"
SCALED = re.compile(
    rf"(?:{_TIMES}\s*\*\s*)*var\(\s*--mb-([\w-]+)\s*\)"
    rf"(?:\s*(?:\*\s*{_TIMES}|/\s*[24]))*"
)
BARE = re.compile(r"var\(\s*--mb-[\w-]+\s*\)")
PLAIN = re.compile(r"[^\s()*/]+")
ROLE_REFERENCE = re.compile(r"var\(\s*--mb-([\w-]+)")
OWN_REFERENCE = re.compile(r"var\(\s*(--(?!mb-)[\w-]+)")
# A state layer's content, a token or an own property set to one, mixed in at a
# state strength: color-mix(in srgb, var(--_ink) var(--mb-state-hover), ...).
STATE_CONTENT = re.compile(r"var\(\s*--[\w-]+\s*\)\s+var\(\s*--mb-state-[\w-]+\s*\)")
EASINGS = frozenset(
    {"ease", "ease-in", "ease-out", "ease-in-out", "linear", "step-start", "step-end"}
)
EASING_FUNCTION = re.compile(r"(?:cubic-bezier|steps|linear)\(")
DRAWS_NOTHING = frozenset({"none", "0", "0px"})
PX_PER_EM = 16
# The display size is a clamp for a KPI figure, never the nearest to a literal.
SIZES = {
    name: float(value.removesuffix("px"))
    for name, value in TYPE.items()
    if value.endswith("px")
}
SPACES = {step: float(value.removesuffix("px")) for step, value in SPACE.items()}
_RADIUS = with_defaults({})["radius"]
RADII = {
    "control": float(_RADIUS["control"]),
    "card": float(_RADIUS["card"]),
    "pane": float(PANE_RADIUS.removesuffix("px")),
    "pill": float(PILL_RADIUS.removesuffix("px")),
}
# A corner this round or rounder draws a pill on anything the kit lays out.
PILL_FROM = 100.0
# The weights kit.css draws its text in.
WEIGHTS = (400, 500, 600)
WEIGHT_WORDS = "400 (normal), 500 or 600"
FOCUS_RING = "outline: var(--mb-focus-width) solid var(--mb-accent)"
MOTION_TOKENS = "var(--mb-duration-short) and var(--mb-ease)"

# K1: the properties each palette role may set, by property family.
BACKGROUND = ("background",)
ROLE_PROPERTIES: dict[str, tuple[str, ...]] = {
    **dict.fromkeys(("page", "sunken", "accent-soft"), BACKGROUND),
    # A chart's text or mark keeps clear of what is under it by a stroke in the
    # ground's colour.
    **dict.fromkeys(("surface", "surface-raised"), ("background", "stroke")),
    **dict.fromkeys(("nav-highlight", "badge"), BACKGROUND),
    **dict.fromkeys(("better-soft", "worse-soft", "warning-soft"), BACKGROUND),
    # The rule above or under a total in a statement is drawn in an ink.
    **dict.fromkeys(
        ("ink", "ink-secondary", "ink-muted"),
        ("color", "fill", "border-top", "border-bottom"),
    ),
    "accent": ("background", "color", "outline", "border", "box-shadow"),
    **dict.fromkeys(("accent-ink", "badge-ink"), ("color",)),
    **dict.fromkeys(
        ("border", "input"), ("border", "outline", "box-shadow", "background")
    ),
    **dict.fromkeys(
        ("chart-text", "chart-grid", "chart-axis", "current", "previous", "plan"),
        ("fill", "stroke"),
    ),
    **{f"cat-{n}": ("fill", "stroke") for n in range(1, 9)},
    **{f"seq-{n}": ("fill", "background") for n in range(1, 8)},
    **dict.fromkeys(TONE_ROLES, ("fill", "stroke", "background")),
    **dict.fromkeys(("better", "worse", "warning"), ("color",)),
}
# The role a property's family takes when the one used is outside its row.
FAMILY_ROLE = {
    "color": "ink",
    "background": "surface",
    "border": "border",
    "outline": "accent",
    "box-shadow": "border",
    "fill": "current",
    "stroke": "current",
}
# Colour properties outside the families' own names, by the family they join.
JOINS_FAMILY = {
    "stop-color": "fill",
    "text-decoration": "color",
    "text-decoration-color": "color",
    "caret-color": "color",
}
# What a `font` shorthand may start with: a style, variant, weight or stretch,
# then the size, an optional `/line-height`, and the family.
SYSTEM_FONTS = frozenset(
    {"caption", "icon", "menu", "message-box", "small-caption", "status-bar"}
)
SIZE_KEYWORDS = frozenset(
    {
        "xx-small",
        "x-small",
        "small",
        "medium",
        "large",
        "x-large",
        "xx-large",
        "xxx-large",
        "smaller",
        "larger",
    }
)
# Only a length can be a size: `10deg` after `oblique` is an angle.
LENGTH_UNITS = (
    "px|em|rem|pt|pc|cm|mm|q|in|ex|rex|ch|rch|cap|rcap|ic|ric|lh|rlh|"
    "(?:[sld]?v(?:w|h|i|b|min|max))|(?:c(?:qw|qh|qi|qb|qmin|qmax))"
)
SIZE_LITERAL = re.compile(rf"[+-]?\d*\.?\d+(?:{LENGTH_UNITS}|%)")
SIZE_FUNCTION = re.compile(r"(?:calc|clamp|min|max)\(")
WEIGHT_LITERAL = re.compile(r"\d+(?:\.\d+)?|bold|bolder|lighter")
# The longhand each check reads in a `font` shorthand.
FONT_PART = {
    codes.KIT_LITERAL_SIZE: "font-size",
    codes.KIT_LITERAL_FONT: "font-family",
    codes.KIT_LITERAL_WEIGHT: "font-weight",
}
# animation-timeline values that leave an animation running on time.
TIMED = frozenset({"auto", "initial", "unset"})


@dataclass(frozen=True)
class Term:
    """One part of a value after own custom properties are resolved: the literal
    text, or the `--mb-` token it names, with `-` for a negative token."""

    text: str
    token: str | None = None


def check_file(
    path: Path,
    name: str,
    settings: Settings | None = None,
    *,
    project_check: bool = False,
) -> list[Finding]:
    """The kit's findings in one report or block; name is how the field names it.
    With the project's brand settings, a report's kit variants are held to its look
    too (kit.variant.stale). A file that is not UTF-8 cannot be read, so it is one
    refusal, not a crash."""
    text = read_utf8(path)
    if text is None:
        return [not_utf8(name)]
    if path.suffix == ".yml":
        return check_page(text, name, _block_reader(path))
    found = check_text(text, name, project_check=project_check)
    found += check_script(text, name, report=path.suffix == ".html")
    if settings is not None and path.suffix == ".html":
        found += check_variants(text, name, settings)
    return found


def read_utf8(path: Path) -> str | None:
    """The text of a report, block or page; None when it is not UTF-8."""
    try:
        return path.read_bytes().decode("utf-8")
    except UnicodeDecodeError:
        return None


def not_utf8(name: str) -> Finding:
    """The refusal for a file the kit cannot read: none of its checks reach it, so
    letting it pass would let every other finding in it pass too."""
    refusal = Refusal(
        codes.KIT_FILE_ENCODING,
        name,
        "invalid UTF-8",
        "Reports, blocks and pages are UTF-8, so the kit can read and check them",
        "Save this file as UTF-8",
    )
    return Finding(
        f"{name} is not UTF-8, so the kit did not check it", refusal, file=name
    )


def _block_reader(page: Path) -> Callable[[str], str | None]:
    """Reads blocks/<name>.js of the project a page file belongs to."""
    root = next((f.parent for f in page.parents if f.name == PAGES_FOLDER), None)

    def read(block: str) -> str | None:
        if root is None:
            return None
        folder = root / BLOCKS_FOLDER
        path = folder / f"{block}{BLOCK_SUFFIX}"
        try:
            # Only a regular file inside blocks/: never a link out of it, and never
            # a FIFO or device, whose read would hang the check.
            if path.is_symlink() or not path.is_file():
                return None
            if not path.resolve().is_relative_to(folder.resolve()):
                return None
            return path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            return None

    return read


def check_text(text: str, name: str, *, project_check: bool = False) -> list[Finding]:
    hits = _hits(text, project_rules=False)
    refused = set(hits)
    if project_check:
        # A script-written sheet can change what an ordinary rule resolves to
        # (a custom property, a focus ring or a timeline). Preserve every refusal
        # the project format produced before those sheets were read.
        established = _hits(text, project_rules=True)
        hits.extend(hit for hit in established if hit not in refused)
        refused = set(established)
    hits.sort(key=lambda hit: hit.declaration.line)
    return [hit.finding(name, warning=hit not in refused) for hit in hits]


def check_declaration(declaration: Declaration) -> tuple[str, Refusal] | None:
    """The first kit rule one declaration breaks, in words and as a refusal, for a
    file whose declarations hold no custom property of their own (styles.css)."""
    for check in (
        *(_size, _space, _radius_check, _shadow, _font, _weight, _motion, _role),
    ):
        for hit in check(declaration, {}):
            finding = hit.finding("styles.css", warning=False)
            return finding.what, finding.refusal
    return None


def _hits(text: str, *, project_rules: bool) -> list["_Hit"]:
    found = declarations(text, script_sheets=not project_rules)
    own: dict[str, list[str]] = {}
    for declaration in found:
        if declaration.property.startswith(
            "--"
        ) and not declaration.property.startswith("--mb-"):
            own.setdefault(declaration.property, []).append(declaration.value)
    # A scroll-driven animation runs on a timeline, not a duration.
    # The timeline may sit in an @supports rule apart from the animation, so the
    # selector counts across the file as well as the rule.
    scrolling = [
        d
        for d in found
        if d.property == "animation-timeline" and d.value.lower() not in TIMED
    ]
    scrolled = {d.block for d in scrolling}
    scrolled_selectors = {d.selector for d in scrolling}

    def motion(d: Declaration, own: Mapping[str, list[str]]) -> Iterator[_Hit]:
        if d.block in scrolled or d.selector in scrolled_selectors:
            return iter(())
        return _motion(d, own)

    checks: list[Callable[[Declaration, Mapping[str, list[str]]], Iterator[_Hit]]] = [
        _size,
        _space,
        _radius_check,
        _shadow,
        _font,
        partial(_weight, project_rules=project_rules),
        motion,
        _role,
    ]
    hits = [hit for d in found for check in checks for hit in check(d, own)]
    hits += _focus(found)
    if project_rules:
        return hits
    mine = own_text(text)
    drawn = text_attributes(mine)
    hits += [
        hit for d in drawn for check in (_size, _font, _weight) for hit in check(d, own)
    ]
    hits += [_stretch(d) for d in stretched(mine, found)]
    return hits


@dataclass(frozen=True)
class _Hit:
    declaration: Declaration
    code: str
    value: str
    rule: str
    suggestion: str | None
    what: str

    def finding(self, name: str, *, warning: bool) -> Finding:
        where = f"{name}:{self.declaration.line} {self.declaration.selector}"
        refusal = Refusal(self.code, where, self.value, self.rule, self.suggestion)
        return Finding(
            self.what, refusal, file=name, line=self.declaration.line, warning=warning
        )


def _unquoted(value: str) -> Iterator[tuple[int, str]]:
    """Each character of value with its index, except those inside a quoted string,
    whose quotes and text stay in the part they sit in."""
    quote = ""
    escaped = False
    for index, char in enumerate(value):
        if quote:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = ""
        elif char in "\"'":
            quote = char
        else:
            yield index, char


def _terms(value: str) -> list[str]:
    """value split at top-level spaces and commas, a quoted family kept whole."""
    parts, depth, start = [], 0, 0
    for index, char in _unquoted(value):
        if char == "(":
            depth += 1
        elif char == ")":
            depth = max(0, depth - 1)
        elif char in " ,\t\n" and depth == 0:
            parts.append(value[start:index])
            start = index + 1
    parts.append(value[start:])
    return [part.strip() for part in parts if part.strip()]


def _items(value: str) -> list[str]:
    """value split at its top-level commas, as a transition lists its parts."""
    parts, depth, start = [], 0, 0
    for index, char in enumerate(value):
        depth += {"(": 1, ")": -1}.get(char, 0)
        if char == "," and depth == 0:
            parts.append(value[start:index])
            start = index + 1
    return [*parts, value[start:]]


def _resolved(
    value: str, own: Mapping[str, list[str]], seen: frozenset[str] = frozenset()
) -> list[Term]:
    """The terms of value, each own custom property replaced by what the file sets
    it to. A property the file never sets, with no fallback, is not the file's to
    judge, so it adds nothing."""
    terms: list[Term] = []
    for text in _terms(value):
        negative = NEGATIVE.fullmatch(text)
        variable = VARIABLE.fullmatch(text)
        summed = _sum(text)
        if negative:
            terms.append(Term(text, f"-{negative.group(1)}"))
        elif summed is not None:
            terms += summed
        elif variable and variable.group(1).startswith("--mb-"):
            terms.append(Term(text, variable.group(1).removeprefix("--mb-")))
        elif variable:
            name, fallback = variable.group(1), variable.group(2)
            if name in own and name not in seen:
                for each in own[name]:
                    terms += _resolved(each, own, seen | {name})
            elif fallback:
                terms += _resolved(fallback, own, seen | {name})
        else:
            terms.append(Term(text))
    return terms


def _sum(text: str) -> list[Term] | None:
    """The terms of a calc() that is a sum of scaled tokens, each a var(--mb-...)
    multiplied or divided by unitless numbers, or of plain values: one term a
    summand, judged as if written alone. None for any other calc(), which is then
    one term, judged whole."""
    found = CALC.fullmatch(text.strip())
    if found is None:
        return None
    terms = []
    for summand in SUMMAND.split(found.group(1).strip()):
        scaled = SCALED.fullmatch(summand)
        if (
            scaled
            and scaled.group(1).startswith("type-")
            and not BARE.fullmatch(summand)
        ):
            return None
        if scaled:
            terms.append(Term(text, scaled.group(1)))
        elif PLAIN.fullmatch(summand):
            terms.append(Term(summand))
        else:
            return None
    return terms


def _allowed(term: Term, prefixes: tuple[str, ...]) -> bool:
    if term.token is not None:
        token = term.token.removeprefix("-")
        return any(token == p or token.startswith(f"{p}-") for p in prefixes)
    text = term.text.lower()
    return text in KEYWORDS or bool(ZERO.fullmatch(text) or PERCENT.fullmatch(text))


def _px(text: str) -> float | None:
    found = LENGTH.fullmatch(text.lower())
    if found is None:
        return None
    number = float(found.group(1))
    return number if found.group(2) == "px" else number * PX_PER_EM


def _nearest(px: float | None, scale: Mapping[str, float]) -> str | None:
    if px is None:
        return None
    return min(scale, key=lambda name: (abs(scale[name] - abs(px)), scale[name]))


def _words(value: str) -> list[str]:
    """value split at its top-level whitespace."""
    parts, depth, start = [], 0, 0
    for index, char in _unquoted(value):
        depth += {"(": 1, ")": -1}.get(char, 0)
        if char.isspace() and depth == 0:
            parts.append(value[start:index])
            start = index + 1
    parts.append(value[start:])
    return [part for part in parts if part]


def _is_size(word: str) -> bool:
    word = word.lower()
    return (
        word in SIZE_KEYWORDS
        or bool(SIZE_LITERAL.fullmatch(word) or SIZE_FUNCTION.match(word))
        or bool(re.fullmatch(r"var\(\s*--mb-type-[\w-]+\s*\)", word))
    )


def _font_shorthand(value: str) -> dict[str, str]:
    """The size, weight and family a `font` shorthand sets, each as its longhand
    would be written. One word, such as inherit, a system font or a var(), sets
    none the file can judge, and neither does a shorthand whose size is unread."""
    words = _words(value)
    if len(words) < 2 or words[0].lower() in SYSTEM_FONTS:
        return {}
    parts: dict[str, str] = {}
    for index, word in enumerate(words):
        size, slash, height = word.partition("/")
        if _is_size(size):
            rest = words[index + 1 :]
            # Leave out the line height, however the slash is spaced.
            if slash and not height:
                rest = rest[1:]
            elif not slash and rest and rest[0].startswith("/"):
                rest = rest[2:] if rest[0] == "/" else rest[1:]
            parts["font-size"] = size
            parts["font-family"] = " ".join(rest)
            return parts
        if WEIGHT_LITERAL.fullmatch(word.lower()):
            parts["font-weight"] = word
    return {}


def _part(d: Declaration, code: str) -> str:
    """The value a check reads: the whole value, or its part of a `font`."""
    if d.property != "font":
        return d.value
    return _font_shorthand(d.value).get(FONT_PART[code], "")


def _scale(prefix: str, names: Mapping[str, float]) -> tuple[str, str]:
    """The token of a scale and which steps it has, the suggestion for a value
    that cannot be read as px, such as 4mm or a clamp()."""
    if prefix == "space":
        steps = list(names)
        return f"var(--mb-{prefix}-N)", f"N from {steps[0]} to {steps[-1]}"
    return f"var(--mb-{prefix}-NAME)", f"NAME one of {', '.join(names)}"


def _named(prefix: str, names: Mapping[str, float]) -> str:
    token, which = _scale(prefix, names)
    return f"a {token}, {which}"


def _literal(
    declaration: Declaration,
    own: Mapping[str, list[str]],
    code: str,
    prefixes: tuple[str, ...],
    rule: str,
    suggest: Callable[[str], str],
    noun: str,
    skip: Callable[[str], bool] = lambda _: False,
) -> Iterator[_Hit]:
    if declaration.property not in LITERAL[code]:
        return
    for term in _resolved(_part(declaration, code), own):
        if not _allowed(term, prefixes) and not skip(term.text):
            yield _Hit(
                declaration,
                code,
                term.text,
                rule,
                suggest(term.text),
                f"{declaration.property} {term.text} is not {noun}",
            )
            return


def _size(d: Declaration, own: Mapping[str, list[str]]) -> Iterator[_Hit]:
    def suggest(text: str) -> str:
        px = float(text) if NUMBER.fullmatch(text) else _px(text)
        nearest = _nearest(px, SIZES)
        return f"var(--mb-type-{nearest})" if nearest else _named("type", SIZES)

    rule = "a type token, var(--mb-type-...)"
    yield from _literal(
        d, own, codes.KIT_LITERAL_SIZE, ("type",), rule, suggest, "a type token"
    )


def _space(d: Declaration, own: Mapping[str, list[str]]) -> Iterator[_Hit]:
    def suggest(text: str) -> str:
        step = _nearest(_px(text), SPACES)
        negative = text.startswith("-")
        if step is None:
            token, which = _scale("space", SPACES)
            return f"calc(-1 * {token}), {which}" if negative else f"a {token}, {which}"
        token = f"var(--mb-space-{step})"
        return f"calc(-1 * {token})" if negative else token

    rule = "a space or density token, var(--mb-space-...) or var(--mb-density-...)"
    noun = "a space or density token"

    def hairline(text: str) -> bool:
        # A 1px overlap or nudge is not a spacing token's job.
        px = _px(text)
        return px is not None and abs(px) < min(SPACES.values()) / 2

    yield from _literal(
        d,
        own,
        codes.KIT_LITERAL_SPACE,
        ("space", "density"),
        rule,
        suggest,
        noun,
        hairline,
    )


def _radius_check(d: Declaration, own: Mapping[str, list[str]]) -> Iterator[_Hit]:
    def suggest(text: str) -> str:
        px = _px(text)
        if px is None:
            return _named("radius", RADII)
        return f"var(--mb-radius-{'pill' if px >= PILL_FROM else _nearest(px, RADII)})"

    rule = "a radius token, var(--mb-radius-...)"
    yield from _literal(
        d, own, codes.KIT_LITERAL_RADIUS, ("radius",), rule, suggest, "a radius token"
    )


def _shadow(d: Declaration, own: Mapping[str, list[str]]) -> Iterator[_Hit]:
    # A shadow in a palette role is a focus ring or an inset line, which K1 lets
    # accent, border and input draw; the role check judges its colour.
    if _roles(d.value, own):
        return
    if d.property not in LITERAL[codes.KIT_LITERAL_SHADOW]:
        return
    # A shadow is one literal however many lengths it lists, so its value is whole.
    if not all(_allowed(term, ("shadow",)) for term in _resolved(d.value, own)):
        yield _Hit(
            d,
            codes.KIT_LITERAL_SHADOW,
            d.value,
            "a shadow token, var(--mb-shadow-...)",
            "var(--mb-shadow-card)",
            f"box-shadow {d.value} is not a shadow token",
        )


def _font(d: Declaration, own: Mapping[str, list[str]]) -> Iterator[_Hit]:
    rule = "a face token, var(--mb-font-...)"
    yield from _literal(
        d,
        own,
        codes.KIT_LITERAL_FONT,
        ("font",),
        rule,
        lambda _: "var(--mb-font-text), or var(--mb-font-numbers) for figures",
        "a face token",
    )


def _weight(
    d: Declaration, own: Mapping[str, list[str]], *, project_rules: bool = False
) -> Iterator[_Hit]:
    if d.property not in LITERAL[codes.KIT_LITERAL_WEIGHT]:
        return
    for term in _resolved(_part(d, codes.KIT_LITERAL_WEIGHT), own):
        text = term.text.lower()
        if term.token is not None or text in KEYWORDS | {"normal"}:
            continue
        number = float(text) if NUMBER.fullmatch(text) else None
        if number in WEIGHTS:
            continue
        if project_rules and (
            text == "bold" or (number is not None and 400 <= number <= 700)
        ):
            continue
        if number is None:
            nearest = {"lighter": WEIGHTS[0]}.get(text, WEIGHTS[-1])
        else:
            nearest = min(WEIGHTS, key=lambda weight: (abs(weight - number), weight))
        yield _Hit(
            d,
            codes.KIT_LITERAL_WEIGHT,
            term.text,
            f"a weight the kit draws: {WEIGHT_WORDS}",
            str(nearest),
            f"{d.property} {term.text} is not a weight the kit draws",
        )
        return


def _stretch(d: Declaration) -> _Hit:
    return _Hit(
        d,
        codes.KIT_CHART_STRETCHED,
        d.value,
        "a viewBox as wide as the drawing on the screen, so its text keeps its size",
        "viewBox `0 0 ${svg.clientWidth} ${svg.clientHeight}`, set again by a "
        "ResizeObserver",
        f"viewBox {d.value} at a width in percent scales the chart's text with the "
        "window",
    )


def _motion(d: Declaration, own: Mapping[str, list[str]]) -> Iterator[_Hit]:
    if d.property not in LITERAL[codes.KIT_LITERAL_MOTION]:
        return
    rule = "a motion token for a duration, and var(--mb-ease) or none for an easing"
    for item in _items(d.value):
        for term in _resolved(item, own):
            text = term.text.lower()
            if term.token is not None:
                bad = not (term.token.startswith("duration-") or term.token == "ease")
            elif DURATION.fullmatch(text):
                bad = not ZERO.fullmatch(text)
            else:
                bad = text in EASINGS or bool(EASING_FUNCTION.match(text))
                bad = bad or (
                    d.property.endswith("timing-function") and text not in KEYWORDS
                )
            if bad:
                yield _Hit(
                    d,
                    codes.KIT_LITERAL_MOTION,
                    term.text,
                    rule,
                    MOTION_TOKENS,
                    f"{d.property} {term.text} is not a motion token",
                )
                return


def _focus(found: list[Declaration]) -> list[_Hit]:
    """outline: none or 0 where no :focus-visible rule of the same selector draws an
    outline in its place."""
    drawn = {
        part.strip()
        for d in found
        if d.property in ("outline", "outline-style", "outline-width")
        and d.value.lower() not in DRAWS_NOTHING
        for part in _items(d.selector)
    }
    hits = []
    for d in found:
        if d.property not in LITERAL[codes.KIT_LITERAL_FOCUS]:
            continue
        if d.value.lower() not in DRAWS_NOTHING:
            continue
        scripted = d.selector == SCRIPT or STYLE_ATTRIBUTE in d.selector
        parts = [part.strip() for part in _items(d.selector)]
        missing = [
            visible
            for part in parts
            if (visible := _visible(part)) not in drawn or scripted
        ]
        if missing:
            where = "the element" if scripted else missing[0]
            hits.append(
                _Hit(
                    d,
                    codes.KIT_LITERAL_FOCUS,
                    d.value,
                    "an outline removed only where a :focus-visible rule draws one",
                    f"{FOCUS_RING} on {where}",
                    f"outline {d.value} leaves {where} with no focus ring",
                )
            )
    return hits


def _visible(selector: str) -> str:
    """The selector with :focus or nothing replaced by :focus-visible."""
    selector = selector.replace(":not(:focus-visible)", "")
    if ":focus-visible" in selector:
        return selector
    if ":focus" in selector:
        return selector.replace(":focus", ":focus-visible", 1)
    return f"{selector}:focus-visible"


def _roles(
    value: str, own: Mapping[str, list[str]], seen: frozenset[str] = frozenset()
) -> list[str]:
    """The palette roles value names, through any own custom property set to one.
    The content of a state layer, the role mixed in at a `--mb-state-` strength, is
    left out: the layer is drawn on its ground, which is what the property sets."""
    value = STATE_CONTENT.sub("", value)
    roles = [role for role in ROLE_REFERENCE.findall(value) if role in ROLE_PROPERTIES]
    for name in OWN_REFERENCE.findall(value):
        if name in own and name not in seen:
            for each in own[name]:
                roles += _roles(each, own, seen | {name})
    return roles


def _families(name: str) -> tuple[str, ...]:
    """The families a property belongs to, the widest last: border-top-color is
    a border-top and a border."""
    if name in JOINS_FAMILY:
        return (JOINS_FAMILY[name],)
    if name.startswith("background"):
        return ("background",)
    if name.startswith("border") and not name.endswith("radius"):
        side = "-".join(name.split("-")[:2])
        return (
            (side, "border") if side in ("border-top", "border-bottom") else ("border",)
        )
    if name.startswith("outline"):
        return ("outline",)
    return (name,)


def _role(d: Declaration, own: Mapping[str, list[str]]) -> Iterator[_Hit]:
    if d.property.startswith("--"):
        return
    families = _families(d.property)
    for role in dict.fromkeys(_roles(d.value, own)):
        allowed = ROLE_PROPERTIES[role]
        if any(family in allowed for family in families):
            continue
        fix = FAMILY_ROLE.get(families[-1])
        either = (
            f"{', '.join(allowed[:-1])} or {allowed[-1]}" if allowed[1:] else allowed[0]
        )
        yield _Hit(
            d,
            codes.KIT_ROLE_PROPERTY,
            role,
            f"{role} only in {', '.join(allowed)}",
            f"var(--mb-{fix})" if fix else f"use {role} in {either}",
            f"{d.property} uses {role}, a role for {', '.join(allowed)}",
        )
