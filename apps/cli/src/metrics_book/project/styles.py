"""What mb check refuses in a project's styles.css, and the copy mb build bakes
(docs/specs/2026-12-18-page-layouts.md, L3 and L7). styles_css reads the file;
assets/kit/styles_properties.yml says what it may hold."""

import re
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from difflib import get_close_matches
from fnmatch import fnmatchcase
from functools import cache
from pathlib import Path
from typing import Any, Final

import yaml

from metrics_book.assets import ASSETS
from metrics_book.brand.tokens import tokens
from metrics_book.conventions.model import DEFAULTS, RULES, Conventions
from metrics_book.kit import css as kit_css
from metrics_book.kit.checks import FAMILY_ROLE, ROLE_PROPERTIES, check_declaration
from metrics_book.kit.components import components
from metrics_book.layouts import classes
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.palettes import Palette
from metrics_book.palettes.colour import contrast
from metrics_book.project.layouts import NAME, Finding
from metrics_book.project.pages import block_catalog
from metrics_book.project.styles_css import (
    Declaration,
    Problem,
    Rule,
    Sheet,
    own_class,
    read,
    served,
    split_top,
)

FILE: Final = "styles.css"
# The least contrast of text on its ground, WCAG 2.2 AA.
READABLE: Final = 4.5
# The inks the core writes on whatever ground a box has.
CORE_INKS: Final = ("ink", "ink-secondary", "ink-muted")
# The grounds a colour with none of its own may stand on.
CORE_GROUNDS: Final = ("surface", "page")
# A box a class: may name with no stylesheet (L3, The kit's boxes).
BOXES: Final = ("mb-card", "mb-panel")
# The class of a layout's row that the web app reads as the slim bar.
BAR: Final = "mb-bar"
# The most of one rule: past it a small file takes seconds to measure.
MOST_SELECTORS: Final = 40
MOST_DECLARATIONS: Final = 60
CHIP_PAIR: Final = ("--mb-chip-ink", "--mb-chip-ground")
GROUNDS: Final = ("background", "background-color", "background-image")
WIDTHS: Final = ("third", "half", "two_thirds", "full")
# What refuses a build.
STYLE_CODES: Final = (
    codes.STYLES_FILE,
    codes.STYLES_TOO_LARGE,
    codes.STYLES_SYNTAX,
    codes.STYLES_IMPORT,
    codes.STYLES_MEDIA,
    codes.STYLES_IMPORTANT,
    codes.STYLES_MATH,
    codes.STYLES_HIDES,
    codes.STYLES_PROPERTY,
    codes.STYLES_VALUE,
    codes.STYLES_SELECTOR,
    codes.STYLES_CONTRAST,
    codes.STYLES_CLASS_UNKNOWN,
    codes.PALETTE_REPORT_COLOUR,
    codes.KIT_LITERAL_SIZE,
    codes.KIT_LITERAL_SPACE,
    codes.KIT_LITERAL_RADIUS,
    codes.KIT_LITERAL_SHADOW,
    codes.KIT_LITERAL_FONT,
    codes.KIT_LITERAL_WEIGHT,
    codes.KIT_LITERAL_MOTION,
    codes.KIT_ROLE_PROPERTY,
)

_LOADS = re.compile(
    r"(?:^|[^\w-])((?:url|src|image|-webkit-image-set|image-set|cross-fade|element)\()"
)
_MATH = re.compile(
    r"(?:^|[^\w-])((?:-(?:webkit|moz)-)?(?:calc|calc-size|min|max|clamp|round|mod|rem|"
    r"abs|sign|sin|cos|tan|asin|acos|atan|atan2|pow|sqrt|hypot|log|exp|progress)\()"
)
_VARIABLE = re.compile(r"var\( ?--mb-([a-z0-9-]+) ?\)")
_LITERAL_COLOUR = re.compile(
    r"#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|"
    r"light-dark)\(.*\)"
)
_NUMBER = r"[+-]?(?:\d+\.?\d*|\.\d+)"
_SIZE = re.compile(rf"({_NUMBER})([a-z]+|%)")
_COMPOUND = re.compile(
    r"\.(?P<name>[A-Za-z_-][\w-]*)"
    r"|(?P<attribute>\[[^\]]*\])"
    r"|(?P<pseudo>:{1,2}[A-Za-z-]+)(?P<opens>\()?"
    r"|(?P<element>[A-Za-z][A-Za-z0-9]*|\*)"
    r"|(?P<other>.)"
)
_ATTRIBUTE = re.compile(
    r"\[ ?(?P<name>[a-z-]+) ?(?:= ?(?P<quote>[\"']?)(?P<value>[\w-]+)(?P=quote) ?)?\]"
)
# What holds one run of text, and what the kit draws on a ground of its own.
_TEXT = re.compile(
    r"(?:a|b|button|caption|code|em|figcaption|h[1-6]|i|kbd|label|legend|p|small|span|"
    r"strong|time|\.mb-(?:button|change|kpi-label|kpi-value|metric-name|section-title|"
    r"status))(?![\w-])"
)
_ON_ITS_OWN = re.compile(r"(?:button|\.mb-(?:button|change|status))(?![\w-])")
# A part of a selector that says neither what it ends on nor which hook, such as
# `*` or `:hover`: it may be a button.
_ANYTHING = re.compile(r"(?:\*|:|\[aria-)(?!.*\[data-)")
_STATES = re.compile(
    r":(?:hover|focus|focus-visible|focus-within|active|disabled|checked)"
    r"(?![\w-])|\[aria-[^\]]*\]"
)
_COUNT = re.compile(r"(?:odd|even|[+-]?\d*n?(?: ?[+-] ?\d+)?)")


@dataclass(frozen=True)
class Use:
    """One `class:` of a page file or a layout: the names it lists and where."""

    file: str
    where: tuple[str | int, ...]
    names: tuple[str, ...]
    row: bool = False


@cache
def table() -> dict[str, Any]:
    text = (ASSETS / "kit/styles_properties.yml").read_text(encoding="utf-8")
    loaded: dict[str, Any] = yaml.safe_load(text)
    return loaded


@cache
def allowed() -> dict[str, dict[str, Any]]:
    """Every allowed property and what it takes."""
    return {
        name: takes
        for area in table()["allowed"]
        for name, takes in area["properties"].items()
    }


@cache
def _tokens() -> frozenset[str]:
    return frozenset(tokens({})["light"])


@cache
def _kit_classes() -> dict[str, frozenset[str]]:
    """Each class kit.css draws, and the properties it sets on it."""
    text = (ASSETS / "kit/kit.css").read_text(encoding="utf-8")
    found: dict[str, set[str]] = {str(each["class"]): set() for each in components()}
    for declaration in kit_css.declarations(f"<style>{text}</style>"):
        for selector in declaration.selector.split(","):
            for name in re.findall(r"\.(mb-[\w-]+)[^\s>+~]*$", selector.strip()):
                found.setdefault(name, set()).add(declaration.property)
    return {name: frozenset(properties) for name, properties in found.items()}


def hooks() -> dict[str, list[str]]:
    """The public hooks and the values each takes, an empty list for any name."""
    given = {"blocks": sorted(block_catalog()), "widths": list(WIDTHS)}
    return {
        name: given[values] if isinstance(values, str) else list(values)
        for name, values in table()["hooks"].items()
    }


def _near(value: str, known: Iterable[str]) -> str:
    return get_close_matches(value, list(known), 1, 0)[0]


def _said(values: Sequence[str]) -> str:
    return ", ".join(values)


# Values


def takes(name: str) -> str:
    """What an allowed property takes, in words."""
    rule = allowed()[name]
    parts = [
        f"var(--mb-{family})" if family in _tokens() else f"var(--mb-{family}-...)"
        for family in rule.get("tokens", ())
    ]
    if "roles" in rule:
        parts.append("a palette role, var(--mb-<role>)")
    if form := rule.get("form"):
        parts.append(
            {
                "gradient": "linear-gradient(to right, var(--mb-<role>), ...)",
                "tracks": "tracks such as 1fr 2fr, repeat(2, 1fr) or "
                "minmax(0, 1fr), up to 12, and fixed ones up to 960px together",
                "line": "span N, from 1 to 12",
                "flex": "a growth of 1 to 12, a shrink and a basis that flex-basis "
                "takes, or 0%, such as 1 1 auto",
                "transition": "an allowed property, var(--mb-duration-...) and "
                "var(--mb-ease)",
            }[form]
        )
    parts += [str(word) for word in rule.get("words", ())]
    parts += [
        f"{low}{unit} to {high}{unit}"
        for unit, (low, high) in rule.get("sizes", {}).items()
    ]
    for key in ("numbers", "integers"):
        if key in rule:
            parts.append(f"{rule[key][0]} to {rule[key][1]}")
    if rule.get("terms", 1) > 1:
        parts.append(f"up to {rule['terms']} of them")
    return "; ".join(parts)


def _words(value: str) -> list[str]:
    return [part for _, part in split_top(value, " ") if part]


def _within(text: str, bounds: Sequence[float]) -> bool:
    return bool(re.fullmatch(_NUMBER, text)) and bounds[0] <= float(text) <= bounds[1]


def _sized(text: str, sizes: Mapping[str, Sequence[float]]) -> bool:
    if text == "0":
        return any(low <= 0 for low, _ in sizes.values())
    found = _SIZE.fullmatch(text)
    return (
        found is not None
        and found.group(2) in sizes
        and _within(found.group(1), sizes[found.group(2)])
    )


def _track(text: str) -> bool:
    if found := re.fullmatch(r"minmax\((.*)\)", text):
        ends = [part.strip() for _, part in split_top(found.group(1), ",")]
        return (
            len(ends) == 2
            and not any(end.startswith("minmax") for end in ends)
            and (ends[0] == "0" or _track(ends[0]))
            and not ends[0].endswith("fr")
            and _track(ends[1])
        )
    if text.endswith("fr"):
        return _within(text[:-2], (1, 12))
    return text in ("auto", "min-content", "max-content") or _sized(
        text, {"px": (16, 640), "rem": (1, 40), "ch": (2, 80), "%": (5, 100)}
    )


def _fixed(track: str) -> float:
    """The least room a track takes, in px, one percent counted as the hundredth
    part of the 960px they may take together."""
    least = re.sub(r"^minmax\(([^,]*),.*", r"\1", track)
    found = _SIZE.fullmatch(least)
    if found is None:
        return 0
    return float(found.group(1)) * {"px": 1, "rem": 16, "ch": 8, "%": 9.6}.get(
        found.group(2), 0
    )


def _tracks(value: str) -> bool:
    count, room = 0, 0.0
    for word in _words(value):
        if found := re.fullmatch(r"repeat\(([^,]+),(.*)\)", word):
            times, inner = found.group(1).strip(), _words(found.group(2))
            if not inner or not all(_track(each) for each in inner):
                return False
            if times in ("auto-fit", "auto-fill"):
                count += len(inner)
            elif times.isdigit() and int(times) > 0:
                count += int(times) * len(inner)
                room += int(times) * sum(map(_fixed, inner))
            else:
                return False
        elif _track(word):
            count += 1
            room += _fixed(word)
        else:
            return False
    return 0 < count <= 12 and room <= 960


def _line(value: str) -> bool:
    """A width in columns and never a place, so no two boxes share a cell."""
    parts = [part.strip() for _, part in split_top(value, "/")]
    spans = [re.fullmatch(r"span (\d{1,2})", part) for part in parts]
    return len(parts) <= 2 and all(
        part == "auto" or (span is not None and 1 <= int(span.group(1)) <= 12)
        for part, span in zip(parts, spans, strict=True)
    )


def _flex(value: str) -> bool:
    words = _words(value)
    numbers = [word for word in words if _within(word, (0, 12))]
    basis = [word for word in words if word not in numbers]
    return (
        1 <= len(numbers) <= 2
        and words[: len(numbers)] == numbers
        and len(basis) <= 1
        # From nothing it has to grow, or it stays nothing.
        and (float(numbers[0]) >= 1 or basis not in ([], ["0%"]))
        and all(each in ("0%", *allowed()["flex-basis"]["words"]) for each in basis)
    )


def _gradient(value: str) -> list[str] | None:
    """The roles a linear-gradient() names, or None when it is not one."""
    found = re.fullmatch(r"linear-gradient\((.*)\)", value)
    if found is None:
        return None
    parts = [part.strip() for _, part in split_top(found.group(1), ",")]
    if re.fullmatch(
        r"to (?:top|bottom|left|right)(?: (?:left|right))?|\d{1,3}deg", parts[0]
    ):
        parts = parts[1:]
    roles = []
    for part in parts:
        stop = re.fullmatch(r"(var\(.*?\))(?: \d{1,3}%){0,2}", part)
        if stop is None or (role := _role_of(stop.group(1))) is None:
            return None
        roles.append(role)
    return roles if 2 <= len(roles) <= 6 else None


def _transition(name: str, value: str) -> bool:
    items = [part.strip() for _, part in split_top(value, ",")]
    known = {
        each
        for each in allowed()
        if not each.startswith(("--", "transition")) and each != "display"
    }
    if name == "transition-property":
        return all(item in known for item in items)
    for item in items:
        words = _words(item)
        rest = [word for word in words if word not in known]
        if len(words) - len(rest) != 1 or not rest:
            return False
        names = [_token_of(word) or "" for word in rest]
        durations = [each for each in names if each.startswith("duration-")]
        if not 1 <= len(durations) <= 2 or len(durations) + names.count("ease") != len(
            names
        ):
            return False
    return True


def _token_of(text: str) -> str | None:
    found = _VARIABLE.fullmatch(text)
    return found.group(1) if found and found.group(1) in _tokens() else None


def _role_of(text: str) -> str | None:
    found = _VARIABLE.fullmatch(text)
    return found.group(1) if found and found.group(1) in ROLE_PROPERTIES else None


def _fits(name: str, value: str) -> bool:
    """Whether value is one the property takes, every part of it known."""
    rule = allowed()[name]
    if value in map(str, rule.get("words", ())):
        return True
    if form := rule.get("form"):
        return {
            "gradient": lambda: _gradient(value) is not None,
            "tracks": lambda: _tracks(value),
            "line": lambda: _line(value),
            "flex": lambda: _flex(value),
            "transition": lambda: _transition(name, value),
        }[form]()
    words = _words(value)
    if len(words) > rule.get("terms", 1):
        return False

    def one(word: str) -> bool:
        if word in map(str, rule.get("words", ())):
            return True
        if "roles" in rule and _role_of(word) is not None:
            return True
        token = _token_of(word)
        if token is not None:
            return any(
                token == family or token.startswith(f"{family}-")
                for family in rule.get("tokens", ())
            )
        if "sizes" in rule and _sized(word, rule["sizes"]):
            return True
        return ("numbers" in rule and _within(word, rule["numbers"])) or (
            "integers" in rule
            and re.fullmatch(r"-?\d+", word) is not None
            and _within(word, rule["integers"])
        )

    return all(one(word) for word in words)


def _family(name: str) -> str:
    for family in ("background", "border", "outline"):
        if name.startswith(family):
            return family
    return "background" if name == "--mb-chip-ground" else "color"


def _declaration_problem(selector: str, each: Declaration) -> Problem | None:
    """The first rule one declaration breaks."""
    name, value = each.property, each.value

    def problem(code: str, said: str, rule: str, suggestion: str) -> Problem:
        return Problem(code, each.line, said, rule, suggestion, selector)

    whole = f"{name}: {value}"
    if "!" in value:
        return problem(
            codes.STYLES_IMPORTANT,
            whole,
            "No value is !important: it beats what the core holds for the filter "
            "chips and the sealed elements",
            "Remove it: a project class already wins over the kit",
        )
    if found := _LOADS.search(value):
        return problem(
            codes.STYLES_IMPORT,
            found.group(1) + "...)",
            "The file loads nothing, from anywhere",
            "Use a palette role, or linear-gradient() of roles",
        )
    if found := _MATH.search(value):
        return problem(
            codes.STYLES_MATH,
            whole,
            f"{found.group(1)}) reaches any size, off the screen or down to nothing",
            "Use the token itself, or a layout's rows and columns",
        )
    for refused in table()["refused"]:
        if value in refused.get("values", {}).get(name, ()) or any(
            fnmatchcase(name, pattern) for pattern in refused["names"]
        ):
            return problem(
                codes.STYLES_HIDES, whole, f"{name} {refused['why']}", refused["use"]
            )
    if name not in allowed():
        own = name.startswith("--")
        nearest = table()["instead"].get(name) or _near(name, allowed())
        return problem(
            codes.STYLES_PROPERTY,
            name,
            "A custom property is the core's to set, but for the filter chips' three"
            if own
            else "The property is one of the list mb help styles prints",
            _said([n for n in allowed() if n.startswith("--")])
            if own
            else f"{nearest}, or ask for {name} in the core with a security review",
        )
    rule = allowed()[name]
    literal = next(
        (word for word in _words(value) if _LITERAL_COLOUR.fullmatch(word)), None
    )
    if literal is not None and ("roles" in rule or rule.get("form") == "gradient"):
        role = FAMILY_ROLE.get(_family(name), "ink")
        return problem(
            codes.PALETTE_REPORT_COLOUR,
            literal,
            "A colour is a role of the palette",
            f"var(--mb-{role})",
        )
    kit = check_declaration(
        kit_css.Declaration(
            {"--mb-chip-ink": "color", "--mb-chip-ground": "background-color"}.get(
                name, name
            ),
            value,
            each.line,
            selector,
        )
    )
    if kit is not None and "-1 *" not in str(kit[1].suggestion):
        refusal = kit[1]
        return problem(
            refusal.code,
            str(refusal.value),
            refusal.rule,
            refusal.suggestion or takes(name),
        )
    if not _fits(name, value):
        negative = re.search(r"(?:^| )-[\d.]", value) and name.startswith("margin")
        return problem(
            codes.STYLES_VALUE,
            whole,
            f"{name} takes {takes(name)}",
            "Use gap, or the row's groups: a negative margin pulls a box over its "
            "neighbour"
            if negative
            else "Use one of these values, with no fallback inside var()",
        )
    return None


# Selectors


def _selector_problem(selector: str) -> tuple[str, str, str] | None:
    """What is wrong with one selector: the value, the rule and the suggestion."""
    own = own_class(selector)
    if own is None:
        if found := re.match(r"\.(mb-[\w-]+)", selector):
            return (
                found.group(1),
                "mb- is the core's: a selector starts with a class of your own",
                f".my-class {found.group()}",
            )
        return (
            selector,
            "A selector starts with a class of your own",
            f".my-class {selector}"
            if re.fullmatch(r"[\w\[]\S*", selector)
            else ".my-class",
        )
    if not NAME.fullmatch(own):
        return (
            f".{own}",
            "A class is a lower case letter and up to 31 letters, digits, _ or -",
            "."
            + (
                re.sub(r"[^a-z0-9_-]", "", own.lower()).lstrip("-_0123456789")[:32]
                or "my-class"
            ),
        )
    return _parts_problem(selector, start=True)


def _parts_problem(
    text: str, *, start: bool = False, depth: int = 0
) -> tuple[str, str, str] | None:
    known = table()
    at = 0
    # A combinator may stand between two compounds, or lead inside :has().
    expects = start or depth == 0
    while at < len(text):
        if combinator := re.compile(r" ?[>+~] ?| ").match(text, at):
            after = combinator.end()
            if expects or after >= len(text) or text[after] in " >+~,)":
                return text, "A combinator joins two parts", "Remove the extra one"
            at, expects = after, True
            continue
        part = _COMPOUND.match(text, at)
        assert part is not None
        at = part.end()
        expects = False
        if name := part.group("name"):
            if name.startswith("mb-") and name not in _kit_classes():
                near = _near(name, _kit_classes())
                return (
                    f".{name}",
                    "A kit class is one mb help components lists",
                    f".{near}",
                )
            if not name.startswith("mb-") and not NAME.fullmatch(name):
                return (
                    f".{name}",
                    "A class is written in lower case",
                    f".{name.lower()}",
                )
        elif attribute := part.group("attribute"):
            if wrong := _attribute_problem(attribute):
                return wrong
        elif pseudo := part.group("pseudo"):
            word = pseudo.lstrip(":")
            if pseudo.startswith("::") or word in ("before", "after", "first-line"):
                return (
                    pseudo,
                    "No pseudo-element: it adds text or a box the page does not hold",
                    "Use the page's hint, a section's title or the part's own option",
                )
            takes_one = word in (*known["counted"], *known["nesting"])
            if not takes_one and word not in known["states"]:
                listed = [*known["states"], *known["counted"], *known["nesting"]]
                return (
                    pseudo,
                    f"A state is one of: {_said(listed)}",
                    f":{_near(word, listed)}",
                )
            if takes_one != bool(part.group("opens")):
                return (
                    pseudo,
                    f"{pseudo} takes {'an argument' if takes_one else 'none'}",
                    f"{pseudo}(...)" if takes_one else pseudo,
                )
            if takes_one:
                close = _closing(text, at - 1)
                inside = text[at:close].strip()
                at = close + 1
                if word in known["counted"]:
                    if not inside or not _COUNT.fullmatch(inside):
                        return inside, f"{pseudo}() takes a count", f"{pseudo}(2n)"
                    continue
                if depth > 1:
                    return pseudo, "At most two of these inside another", "Split it"
                for _, each in split_top(inside, ","):
                    lead = (
                        re.sub(r"^[>+~] ?", "", each.strip())
                        if word == "has"
                        else (each.strip())
                    )
                    if not lead:
                        return pseudo, f"{pseudo}() names something", f"{pseudo}(p)"
                    if wrong := _parts_problem(lead, depth=depth + 1):
                        return wrong
        elif element := part.group("element"):
            if element != "*" and element not in known["elements"]:
                return (
                    element,
                    f"An element is one of: {_said(known['elements'])}",
                    _near(element.lower(), known["elements"]),
                )
        else:
            return (
                part.group(),
                "A selector is classes, elements, hooks and states, never an id",
                "Use a class of your own, given with class:",
            )
    return None


def _closing(text: str, opened: int) -> int:
    depth = 0
    for index in range(opened, len(text)):
        depth += {"(": 1, ")": -1}.get(text[index], 0)
        if depth == 0:
            return index
    raise ValueError("the reader pairs every bracket")


def _attribute_problem(text: str) -> tuple[str, str, str] | None:
    known = table()
    given = {**hooks(), **known["aria"]}
    listed = [
        *(f"[{name}]" for name in known["flags"]),
        *(f'[{name}="{(values or ["name"])[0]}"]' for name, values in given.items()),
    ]
    found = _ATTRIBUTE.fullmatch(text)
    name = found.group("name") if found else ""
    value = found.group("value") if found else None
    if name in known["flags"] and value is None:
        return None
    if name not in given or value is None:
        return (
            text,
            "An attribute is a public hook with its whole value: " + _said(listed),
            _near(text, listed),
        )
    values = given[name]
    if values and value not in values:
        return (
            text,
            f"{name} is one of: {_said(values)}",
            f'[{name}="{_near(value, values)}"]',
        )
    return None


# Contrast


def _grounds(each: Declaration) -> set[str]:
    """What a ground shows behind text; nothing of its own is the page's."""
    if roles := _gradient(each.value):
        return set(roles)
    role = _role_of(each.value)
    return {role} if role else set(CORE_GROUNDS)


def _inks(each: Declaration) -> set[str]:
    """The ink a colour is; a parent's is one of the core's."""
    role = _role_of(each.value)
    return {role} if role else set(CORE_INKS)


def _passing_ink(palette: Palette, grounds: Iterable[str]) -> str | None:
    for ink in (*CORE_INKS[1:], "ink", "accent-ink", "badge-ink"):
        if all(
            contrast(colours[ink], colours[ground]) >= READABLE
            for colours in palette.values()
            for ground in grounds
        ):
            return ink
    return None


def _last(selector: str) -> str:
    """The part of a selector that names what it styles, with what stands in its
    brackets."""
    flat, depth = [], 0
    for char in selector:
        depth -= char == ")"
        flat.append("_" if depth else char)
        depth += char == "("
    ends = re.split(r" ?[>+~] ?| ", "".join(flat))[-1]
    return selector[len(selector) - len(ends) :]


def _is_box(selector: str) -> bool:
    """Whether the selector ends on something that holds the core's own words, not
    on one run of text. What is not known to be such a run is a box."""
    last = _last(selector)
    return (
        _TEXT.match(last) is None or re.search(r":(?:is|where|has)\(", last) is not None
    )


def _on_its_own(selector: str) -> bool:
    """Whether the selector may end on what the kit draws on a ground of its own."""
    last = _last(selector)
    return (
        _ON_ITS_OWN.match(last) is not None
        or _ANYTHING.match(last) is not None
        or any(
            _ON_ITS_OWN.search(each) is not None
            for each in re.findall(r":(?:is|where)\(.*", last)
        )
    )


@dataclass
class _Look:
    """What the rules of one element give it, whatever its state and the window."""

    inks: set[str] = field(default_factory=set)
    grounds: set[str] = field(default_factory=set)
    # What it has at rest at every width, which a state and a width start from.
    resting_ink: bool = False
    resting_grounds: set[str] = field(default_factory=set)


def _contrast_problems(rules: Sequence[Rule], palette: Palette) -> Iterator[Problem]:
    def fails(ink: str, ground: str) -> tuple[str, float] | None:
        measured = [
            (contrast(colours[ink], colours[ground]), mode)
            for mode, colours in palette.items()
            if ink in colours and ground in colours
        ]
        low = min(measured, default=(READABLE, ""))
        return (low[1], low[0]) if low[0] < READABLE else None

    def problem(rule: Rule, line: int, ink: str, ground: str) -> Problem | None:
        failed = fails(ink, ground)
        if failed is None:
            return None
        passing = _passing_ink(palette, [ground])
        return Problem(
            codes.STYLES_CONTRAST,
            line,
            f"{ink} on {ground} is {failed[1]:.1f}:1 in {failed[0]}",
            f"Text stands on its ground at {READABLE}:1 or better, light and dark",
            f"var(--mb-{passing}) on var(--mb-{ground})"
            if passing and passing != ink and ink not in CORE_INKS
            else "Use a quiet ground: var(--mb-sunken) or var(--mb-accent-soft)",
            rule.selector,
        )

    looks: dict[str, _Look] = {}
    boxes: set[str] = set()
    keys = {
        selector: _STATES.sub("", selector)
        for rule in rules
        for selector in rule.selectors
    }
    for rule in rules:
        inks = {
            ink
            for each in rule.declarations
            if each.property == "color"
            for ink in _inks(each)
        }
        grounds = {
            ground
            for each in rule.declarations
            if each.property in GROUNDS
            for ground in _grounds(each)
        }
        if not inks and not grounds:
            continue
        for selector in rule.selectors:
            look = looks.setdefault(keys[selector], _Look())
            look.inks |= inks
            look.grounds |= grounds
            if rule.media is None and selector == keys[selector]:
                look.resting_ink |= bool(inks)
                look.resting_grounds |= grounds
            if _is_box(keys[selector]):
                boxes |= grounds
    page = {*CORE_GROUNDS, *boxes}

    def behind(rule: Rule, selector: str, ink: str) -> set[str]:
        """What an ink with no ground in its rule may stand on."""
        look = looks[keys[selector]]
        resting = rule.media is None and selector == keys[selector]
        held = bool(look.resting_grounds) and not look.resting_grounds & set(
            CORE_GROUNDS
        )
        if held and not resting:
            return look.grounds
        # The palette measures the core's own inks on the page.
        return look.grounds | (page if ink not in CORE_INKS else set())

    for rule in rules:
        said: set[tuple[int, str, str]] = set()
        paired_inks = {
            ink
            for each in rule.declarations
            if each.property == "color"
            for ink in _inks(each)
        }
        paired_grounds = any(each.property in GROUNDS for each in rule.declarations)
        for each in rule.declarations:
            pairs: set[tuple[str, str]] = set()
            if each.property == "color" and not paired_grounds:
                pairs = {
                    (ink, ground)
                    for selector in rule.selectors
                    for ink in _inks(each)
                    for ground in behind(rule, selector, ink)
                }
            elif each.property in GROUNDS:
                for selector in rule.selectors:
                    look = looks[keys[selector]]
                    own = paired_inks or look.inks
                    if _is_box(selector) or not (paired_inks or look.resting_ink):
                        own = {*own, *CORE_INKS}
                    pairs |= {
                        (ink, ground)
                        for ground in _grounds(each)
                        for ink in own
                        if not (ink in CORE_INKS and ground in CORE_GROUNDS)
                    }
            elif each.property == CHIP_PAIR[0]:
                pairs = {
                    (ink, ground)
                    for other in rule.declarations
                    if other.property == CHIP_PAIR[1]
                    and (ink := _role_of(each.value))
                    and (ground := _role_of(other.value))
                }
            for ink, ground in sorted(pairs):
                if (each.line, ink, ground) in said:
                    continue
                said.add((each.line, ink, ground))
                if found_problem := problem(rule, each.line, ink, ground):
                    yield found_problem
                    break
        held = {each.property: each for each in rule.declarations}
        painted = next((held[name] for name in GROUNDS if name in held), None)
        written = held.get("color")
        if (written is None) != (painted is None) and any(
            _on_its_own(selector) for selector in rule.selectors
        ):
            alone = written or painted
            assert alone is not None
            yield Problem(
                codes.STYLES_CONTRAST,
                alone.line,
                alone.property,
                "A button, a change and a status have a ground and an ink of their "
                "own, so a rule that sets one on them, or on whatever it finds, "
                "sets both",
                "Add color: var(--mb-ink);"
                if written is None
                else "Add background: var(--mb-surface);",
                rule.selector,
            )
        lone = [name for name in CHIP_PAIR if name in held]
        if len(lone) == 1:
            other = CHIP_PAIR[1 - CHIP_PAIR.index(lone[0])]
            yield Problem(
                codes.STYLES_CONTRAST,
                held[lone[0]].line,
                lone[0],
                "A rule that sets one of a chip's ink and ground sets both, so the "
                "pair is measured",
                f"Add {other}: var(--mb-"
                f"{'surface' if other == CHIP_PAIR[1] else 'ink'});",
                rule.selector,
            )


# The file


def sheet_problems(sheet: Sheet, palette: Palette) -> list[Problem]:
    """Everything the file's rules get wrong, in the file's order."""
    found = list(sheet.problems)
    media = table()["media"]
    sound = True
    for rule in sheet.rules:
        if rule.media is not None and rule.media not in media:
            found.append(
                Problem(
                    codes.STYLES_MEDIA,
                    rule.line,
                    f"@media {rule.media}",
                    "@media is print or one of the core's widths",
                    f"@media {_near(rule.media, media)}",
                    rule.selector,
                )
            )
        for most, held, what in (
            (MOST_SELECTORS, len(rule.selectors), "selectors"),
            (MOST_DECLARATIONS, len(rule.declarations), "declarations"),
        ):
            if held > most:
                found.append(
                    Problem(
                        codes.STYLES_TOO_LARGE,
                        rule.line,
                        f"{held} {what}",
                        f"One rule has at most {most} {what}",
                        "Split the rule",
                        rule.selectors[0][:80],
                    )
                )
                sound = False
        for selector in rule.selectors:
            if wrong := _selector_problem(selector):
                found.append(
                    Problem(codes.STYLES_SELECTOR, rule.line, *wrong, rule.selector)
                )
                sound = False
        for each in rule.declarations:
            if refused := _declaration_problem(rule.selector, each):
                found.append(refused)
    if sound:
        found += _contrast_problems(sheet.rules, palette)
    return sorted(found, key=lambda each: each.line)


def stylesheet(root: Path, conventions: Conventions = DEFAULTS) -> str | Problem | None:
    """The file's text, what stops it being read, or None when there is none."""
    path = root / FILE

    def problem(code: str, value: str, rule: str, suggestion: str) -> Problem:
        return Problem(code, 1, value, rule, suggestion)

    if path.is_symlink() or (path.exists() and not path.is_file()):
        return problem(
            codes.STYLES_FILE,
            "a link" if path.is_symlink() else "not a file",
            f"{FILE} is a regular file at the project's root",
            f"Replace {FILE} with the file itself",
        )
    if not path.exists():
        return None
    limit = conventions.max_bytes
    size = path.stat().st_size
    if size > limit:
        highest = next(rule.maximum for rule in RULES if rule.id == "styles.max_bytes")
        assert highest is not None
        return problem(
            codes.STYLES_TOO_LARGE,
            f"{size} bytes",
            f"{FILE} is at most {limit} bytes, which is styles.max_bytes in "
            "conventions.yml",
            f"Raise styles.max_bytes, up to {highest}, or remove rules"
            if size <= highest
            else "Remove rules",
        )
    try:
        return path.read_bytes().decode("utf-8").replace("\r\n", "\n")
    except UnicodeDecodeError:
        return problem(
            codes.STYLES_FILE,
            "invalid UTF-8",
            f"{FILE} is UTF-8, so the check can read it",
            f"Save {FILE} as UTF-8",
        )


def check_styles(
    root: Path, palette: Palette, conventions: Conventions = DEFAULTS
) -> tuple[Sheet | None, list[Problem]]:
    """The project's stylesheet as read, and everything wrong with it."""
    text = stylesheet(root, conventions)
    if text is None:
        return None, []
    if isinstance(text, Problem):
        return Sheet(), [text]
    sheet = read(text)
    return sheet, sheet_problems(sheet, palette)


def refusal(problem: Problem) -> Refusal:
    where = f"{FILE}:{problem.line}"
    return Refusal(
        problem.code,
        f"{where} {problem.selector}" if problem.selector else where,
        problem.value,
        problem.rule,
        problem.suggestion,
    )


def built_styles(
    root: Path, palette: Palette, conventions: Conventions = DEFAULTS
) -> str | None:
    """The copy of styles.css the api serves, or None when the project has none.
    Raises RefusalError with everything mb check refuses in it."""
    sheet, problems = check_styles(root, palette, conventions)
    if problems:
        raise RefusalError([refusal(each) for each in problems])
    return None if sheet is None or not sheet.rules else served(sheet.rules)


# The classes a project's files name


def page_uses(file: str, document: Mapping[str, Any]) -> list[Use]:
    """Every `class:` of a page file."""
    found = [Use(file, ("class",), tuple(classes(document.get("class"))))]
    for i, section in enumerate(document.get("sections", [])):
        at = ("sections", i)
        found.append(Use(file, (*at, "class"), tuple(classes(section.get("class")))))
        for j, block in enumerate(section["blocks"]):
            for kind, inputs in block.items():
                found.append(
                    Use(
                        file,
                        (*at, "blocks", j, kind, "class"),
                        tuple(classes(inputs.get("class"))),
                    )
                )
    return [use for use in found if use.names]


def layout_uses(file: str, document: Mapping[str, Any]) -> list[Use]:
    """Every `class:` a layout file writes, not what it takes from the core's."""
    found: list[Use] = []
    for width in ((), ("tablet",), ("phone",)):
        level = document.get(width[0]) or {} if width else document
        rows = [
            Use(
                file,
                (*width, "top", i, "class"),
                tuple(classes(row.get("class"))),
                True,
            )
            for i, row in enumerate(level.get("top") or [])
        ]
        columns = [
            Use(
                file,
                (*width, "body", "columns", i, "class"),
                tuple(classes(column.get("class"))),
            )
            for i, column in enumerate((level.get("body") or {}).get("columns") or [])
        ]
        parts = [
            Use(
                file,
                (*width, "settings", part, "class"),
                tuple(classes(options.get("class"))),
            )
            for part, options in (level.get("settings") or {}).items()
            if isinstance(options, dict)
            and isinstance(options.get("class", ""), str | list)
        ]
        found += [*rows, *columns, *parts]
    return [use for use in found if use.names]


def class_problems(sheet: Sheet | None, uses: Iterable[Use]) -> list[Finding]:
    """Each class a page or a layout names that nothing defines."""
    defined = sheet.classes() if sheet else {}
    found = []
    for use in uses:
        boxes = (*BOXES, BAR) if use.row else BOXES
        known = [*defined, *boxes]
        for name in use.names:
            if name in known:
                continue
            near = get_close_matches(name, known, 1, 0.6)
            found.append(
                Finding(
                    use.file,
                    use.where,
                    codes.STYLES_CLASS_UNKNOWN,
                    name,
                    f"A class is one {FILE} defines, or a box of the kit: "
                    f"{_said(boxes)}",
                    near[0]
                    if near
                    else f"{_near(name, BOXES)}, one of the kit's boxes"
                    if name.startswith("mb-")
                    else f"Add a rule .{name} {{ ... }} to {FILE}",
                )
            )
    return found


def _same_look(ours: str, kits: Iterable[str]) -> bool:
    """Whether the kit sets the property too, by its own name or a shorthand's."""
    if ours.endswith("radius"):
        return any(kit.endswith("radius") for kit in kits)
    known = {table()["instead"].get(kit, kit) for kit in kits} | set(kits)
    return any(
        ours == kit or ours.startswith(f"{kit}-") or kit.startswith(f"{ours}-")
        for kit in known
        if not kit.endswith("radius")
    )


def class_notes(sheet: Sheet, uses: Iterable[Use]) -> list[Problem]:
    """What the check says and never fails: a class nothing uses, and a rule that
    sets what a kit class sets on the same element."""
    uses = list(uses)
    used = {name for use in uses for name in use.names}
    found = [
        Problem(
            codes.STYLES_CLASS_UNUSED,
            line,
            f".{name}",
            "A class is given to something with class:",
            f"class: {name} on a page, section, block, row, column or part, or "
            "remove its rules",
            f".{name}",
            "warning",
        )
        for name, line in sheet.classes().items()
        if name not in used
    ]
    for rule in sheet.rules:
        beside: set[str] = set()
        for selector in rule.selectors:
            last = re.split(r" ?[>+~] ?| ", selector)[-1]
            beside.update(re.findall(r"\.(mb-[\w-]+)", last))
            own = own_class(selector)
            if last.startswith(f".{own}"):
                beside.update(
                    name
                    for use in uses
                    if own in use.names
                    for name in use.names
                    if name.startswith("mb-")
                )
        for kit in sorted(beside):
            same = [
                each.property
                for each in rule.declarations
                if _same_look(each.property, _kit_classes().get(kit, ()))
            ]
            if same:
                found.append(
                    Problem(
                        codes.STYLES_OVERRIDES_KIT,
                        rule.line,
                        _said(same),
                        f"The kit's {kit} sets {_said(same)} too, and this rule wins",
                        "Keep it if you mean it; the note never fails the check",
                        rule.selector,
                        "warning",
                    )
                )
    return found
