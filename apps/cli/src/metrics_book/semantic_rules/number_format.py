"""Read a metric's number format the way the web renders it.

The twin of packages/charts/src/number-format.ts: Excel's sections, conditions
and quoted text, plus a status tag naming a kit colour
(docs/specs/2026-12-09-conditional-formats.md). This side parses, for mb check,
and writes the plain numbers of a list of rows in a terminal;
packages/charts/src/number-format-cases.json keeps the two in step.
"""

import re
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal, localcontext
from typing import Final

STATUSES: Final = ("better", "warning", "worse")
MAX_SECTIONS: Final = 4
# [0-9], not \d: \d also matches other scripts' digits, which the web refuses.
CONDITION = re.compile(r"(<>|<=|>=|=|<|>)\s*([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))")


@dataclass(frozen=True)
class Condition:
    operator: str
    number: float

    def matches(self, value: float) -> bool:
        number = self.number
        return {
            "=": value == number,
            "<>": value != number,
            "<": value < number,
            "<=": value <= number,
            ">": value > number,
            ">=": value >= number,
        }[self.operator]


@dataclass(frozen=True)
class Section:
    condition: Condition | None
    status: str | None
    body: str


@dataclass(frozen=True)
class FormatProblem:
    problem: str
    section: int  # 1-based

    @property
    def rule(self) -> str:
        return RULES[self.problem]

    @property
    def suggestion(self) -> str:
        return SUGGESTIONS[self.problem]


RULES: Final = {
    "unclosed_quote": "Every quote in a format is closed",
    "trailing_escape": "A backslash escapes the character after it",
    "too_many_sections": f"A format has at most {MAX_SECTIONS} sections",
    "unknown_bracket": (
        "A bracket is a condition such as [>=2], a status such as "
        "[status:worse] or a currency such as [$€]"
    ),
    "unknown_status": f"A status is one of {', '.join(STATUSES)}",
    "two_conditions": "A section has at most one condition",
    "two_statuses": "A section has at most one status",
    "text_condition": "The fourth section is for text and has no condition",
    "sign_with_parentheses": (
        "A negative section writes a sign or parentheses, not both"
    ),
    "unreachable_section": "Some value reaches every section",
}
SUGGESTIONS: Final = {
    "unclosed_quote": 'Close the quote, as in [>=2]"At risk";"Healthy"',
    "trailing_escape": "Drop the last backslash or put a character after it",
    "too_many_sections": "Keep at most 4 sections separated by ;",
    "unknown_bracket": (
        'Write [>=2][status:worse]"At risk"; colours are statuses, not [Red]'
    ),
    "unknown_status": "Use [status:better], [status:warning] or [status:worse]",
    "two_conditions": "Split the section in two, one condition each",
    "two_statuses": "Keep one status in the section",
    "text_condition": (
        'Drop the condition, as in [>=2]"At risk";[>=1]"Watch";"Healthy";@'
    ),
    "sign_with_parentheses": (
        "Drop the sign, as in #,##0;(#,##0), or the parentheses, as in #,##0;-#,##0"
    ),
    "unreachable_section": (
        "Order conditions from narrowest to widest and end with one fallback "
        'section without a condition, as in [>=2]"At risk";[>=1]"Watch";"Healthy"'
    ),
}


def _split(text: str) -> list[str] | FormatProblem:
    sections: list[str] = []
    current = ""
    quoted = False
    at = 0
    while at < len(text):
        character = text[at]
        if character == "\\":
            if at + 1 >= len(text):
                return FormatProblem("trailing_escape", len(sections) + 1)
            current += text[at : at + 2]
            at += 1
        elif character == '"':
            quoted = not quoted
            current += character
        elif character == ";" and not quoted:
            sections.append(current)
            current = ""
        else:
            current += character
        at += 1
    if quoted:
        return FormatProblem("unclosed_quote", len(sections) + 1)
    sections.append(current)
    return sections


def _unquoted(body: str) -> str:
    plain = ""
    quoted = False
    at = 0
    while at < len(body):
        character = body[at]
        if character == "\\":
            at += 1
        elif character == '"':
            quoted = not quoted
        elif not quoted:
            plain += character
        at += 1
    return plain


def _section(raw: str, index: int) -> Section | FormatProblem:
    condition: Condition | None = None
    status: str | None = None
    rest = raw
    while rest.startswith("["):
        end = rest.find("]")
        if end < 0:
            return FormatProblem("unknown_bracket", index + 1)
        inside = rest[1:end]
        if inside.startswith("$"):
            break
        if compared := CONDITION.fullmatch(inside):
            if condition is not None:
                return FormatProblem("two_conditions", index + 1)
            condition = Condition(compared[1], float(compared[2]))
        elif inside.startswith("status:"):
            if status is not None:
                return FormatProblem("two_statuses", index + 1)
            name = inside.removeprefix("status:")
            if name not in STATUSES:
                return FormatProblem("unknown_status", index + 1)
            status = name
        else:
            return FormatProblem("unknown_bracket", index + 1)
        rest = rest[end + 1 :]
    for bracket in re.finditer(r"\[([^\]]*)\]?", _unquoted(rest)):
        if not bracket[0].endswith("]") or not bracket[1].startswith("$"):
            return FormatProblem("unknown_bracket", index + 1)
    return Section(condition, status, rest)


def _writes_sign_and_parentheses(body: str) -> bool:
    """Whether a negative section's body writes a `+` or `-` before its number
    and parentheses, the twin of bodyParts and parenthesised in the web."""
    pattern = ""
    sign = False
    number = False
    quoted = False
    at = 0
    while at < len(body):
        character = body[at]
        following = body[at + 1] if at + 1 < len(body) else ""
        if character == "\\":
            if quoted:
                pass
            elif not number and following in ("+", "-"):
                sign = True
            at += 1
        elif character == '"':
            quoted = not quoted
        elif quoted:
            pass
        elif character == "[":
            end = body.find("]", at)
            close = len(body) if end < 0 else end + 1
            pattern += body[at:close]
            at = close - 1
        elif character in "_*":
            pattern += character + following
            at += 1
        else:
            if character in "0#?":
                number = True
            if not number and character in "+-":
                sign = True
            pattern += character
        at += 1
    return sign and "(" in re.sub(r"[_*].", "", pattern, flags=re.DOTALL)


def _unreachable(sections: list[Section]) -> int | None:
    """The first section no value reaches, 1-based. Every condition is constant
    between two of their numbers, so the numbers, the midpoints and one past
    each end stand for every value."""
    numbers = sorted(
        {each.condition.number for each in sections if each.condition is not None}
    )
    if not numbers:
        return None
    points = [numbers[0] - 1]
    for at, number in enumerate(numbers):
        points.append(number)
        if at + 1 < len(numbers):
            points.append((number + numbers[at + 1]) / 2)
    points.append(numbers[-1] + 1)

    def matches(section: Section, point: float) -> bool:
        return section.condition is None or section.condition.matches(point)

    for at, section in enumerate(sections):
        if not any(matches(section, point) for point in points):
            return at + 1
        points = [point for point in points if not matches(section, point)]
    return None


def parse_format(text: str) -> list[Section] | FormatProblem:
    """A format's sections, or the first problem and the section it is in."""
    raw = _split(text)
    if isinstance(raw, FormatProblem):
        return raw
    if len(raw) > MAX_SECTIONS:
        return FormatProblem("too_many_sections", MAX_SECTIONS + 1)
    sections: list[Section] = []
    for index, part in enumerate(raw):
        read = _section(part, index)
        if isinstance(read, FormatProblem):
            return read
        sections.append(read)
    # Excel keeps the fourth section for text, with conditions or without.
    if len(sections) == MAX_SECTIONS and sections[-1].condition is not None:
        return FormatProblem("text_condition", MAX_SECTIONS)
    numbers = sections[: MAX_SECTIONS - 1]
    conditional = any(each.condition is not None for each in numbers)
    if (
        not conditional
        and len(numbers) > 1
        and _writes_sign_and_parentheses(numbers[1].body)
    ):
        return FormatProblem("sign_with_parentheses", 2)
    if conditional:
        at = _unreachable(numbers)
        if at is not None:
            return FormatProblem("unreachable_section", at)
    return sections


# A currency, the digits and a percent sign: what nearly every field declares.
PLAIN = re.compile(r"(?:\[\$([^\]\s-]+)\])?(?:#,##)?0(?:\.(0+))?(%?)")
DECIMAL = re.compile(r"[+-]?[0-9]+(?:\.[0-9]+)?")


def number_text(value: str, text: str | None) -> str:
    """A stored number for a person to read, as the web writes it. Without a format,
    or with one that holds more than PLAIN, its digits without the zeros a decimal
    type adds."""
    if not DECIMAL.fullmatch(value):
        return value
    plain = PLAIN.fullmatch(text) if text is not None else None
    if plain is None:
        return re.sub(r"\.?0+$", "", value) if "." in value else value
    currency, decimals, percent = plain[1] or "", len(plain[2] or ""), plain[3]
    # More digits than any warehouse's decimal holds, so none is lost.
    with localcontext(prec=100):
        number = Decimal(value) * (100 if percent else 1)
        shown = f"{abs(number).quantize(Decimal(1).scaleb(-decimals), ROUND_HALF_UP):,}"
    space = " " if currency.isalpha() else ""
    return f"{'-' if number < 0 else ''}{currency}{space}{shown}{percent}"
