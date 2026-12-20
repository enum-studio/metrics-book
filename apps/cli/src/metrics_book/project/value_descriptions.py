"""What a categorical value means, written once and read everywhere.

A dbt column declares it where the value is made, in its YAML:
`meta: {value_descriptions: {<stored value>: "<one or two sentences>"}}`. A
semantic dimension that passes that column through reads the same text. One that
is worked out declares its own in `semantic/metric_values.yml`, under
`value_descriptions`. The keys are stored values, never display names: a page
shows the name (`value_names`) with the description beside it.
"""

import re
from collections.abc import Mapping
from typing import Any

# The key in a dbt column's meta, and in metric_values.yml.
KEY = "value_descriptions"
# The longest text one value has. A hover is for a sentence or two.
MAX_LENGTH = 300
# Controls, and the invisible marks that reorder or hide text.
CONTROL = re.compile(
    "[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]"
)

_TEMPLATE = re.compile(r"^\{\{\s*(.+?)\s*\}\}$", re.DOTALL)
_COLUMN = re.compile(r'^(?:\{\{\s*)?#SOURCE\."?(\w+)"?(?:\s*\}\})?$')
_SHORT_CAST = re.compile(r"^(.+?)::\s*\w+(?:\(\d+(?:,\s*\d+)?\))?$", re.DOTALL)
_HEAD = re.compile(r"^(lower|upper|trim|cast|coalesce)\s*\(", re.I)
_CAST_TYPE = re.compile(r"^(.*?)\s+as\s+\w+(?:\(\d+(?:,\s*\d+)?\))?$", re.DOTALL | re.I)
_LITERAL = re.compile(r"^(?:'[^']*'|-?\d+(?:\.\d+)?|true|false|null)$", re.I)


def meta_value_descriptions(meta: Mapping[str, Any]) -> Any:
    """The `value_descriptions` a column's meta holds as written, or None."""
    return meta.get(KEY)


# YAML 1.1 reads yes, no, on, off, true and false as booleans, not as text.
UNQUOTED = "A key that YAML reads as true or false is not the text it looks like"

# The most values one field describes, as value_names does.
MAX_VALUES = 200


def text_problem(text: object) -> str | None:
    """Why a description is not usable, or None. The text is plain: no control
    characters, and not empty after trimming."""
    if not isinstance(text, str):
        return "A description is text"
    if not text.strip():
        return "A description is not empty"
    if len(text) > MAX_LENGTH:
        return f"A description is at most {MAX_LENGTH} characters, this has {len(text)}"
    if CONTROL.search(text):
        return "A description holds no control characters or line breaks"
    if text != text.strip():
        return "A description has no space around it"
    return None


def problems(declared: object) -> list[tuple[object, str, str]]:
    """Each key of a declaration with what is wrong with it: (key, kind, reason),
    where kind is `shape`, `text` or `unquoted`. The key `""` stands for the
    declaration itself."""
    if not isinstance(declared, Mapping):
        return [
            ("", "shape", "value_descriptions is a map of stored value to description")
        ]
    found: list[tuple[object, str, str]] = []
    if len(declared) > MAX_VALUES:
        found.append(("", "shape", f"A column describes at most {MAX_VALUES} values"))
    for key, text in declared.items():
        if isinstance(key, bool):
            found.append((key, "unquoted", UNQUOTED))
        elif not isinstance(key, str) or not key:
            found.append((key, "shape", "A stored value is a non-empty text key"))
        elif (reason := text_problem(text)) is not None:
            found.append((key, "text", reason))
    return found


def usable(declared: object) -> dict[str, str]:
    """The entries of a declaration that `mb check` accepts. Anything else is
    left out here: it is refused there."""
    if not isinstance(declared, Mapping):
        return {}
    if len(declared) > MAX_VALUES:
        return {}
    return {
        key: text
        for key, text in declared.items()
        if isinstance(key, str) and key and text_problem(text) is None
    }


def _split(arguments: str) -> list[str]:
    """Top-level comma parts."""
    parts, depth, quoted, start = [], 0, False, 0
    for index, char in enumerate(arguments):
        if char == "'":
            quoted = not quoted
        elif not quoted and char == "(":
            depth += 1
        elif not quoted and char == ")":
            depth -= 1
        elif not quoted and depth == 0 and char == ",":
            parts.append(arguments[start:index].strip())
            start = index + 1
    parts.append(arguments[start:].strip())
    return parts


def _call(expression: str) -> tuple[str, str] | None:
    """The function and the argument text of an expression that is one call of
    an allowed function, closed by its last character; None otherwise."""
    head = _HEAD.match(expression)
    if head is None:
        return None
    depth, quoted = 1, False
    for index in range(head.end(), len(expression)):
        char = expression[index]
        if char == "'":
            quoted = not quoted
        elif not quoted and char == "(":
            depth += 1
        elif not quoted and char == ")":
            depth -= 1
            if depth == 0:
                if index != len(expression) - 1:
                    return None
                return head.group(1).lower(), expression[head.end() : index].strip()
    return None


def passes_through(definition: str | None, name: str) -> tuple[str, list[str]] | None:
    """The column a dimension passes through unchanged but for `lower`, `upper`,
    `trim`, `cast` and `coalesce` with literals, and the case changes to apply to
    a value written for it; None for anything computed. A dimension with no
    definition reads the column of its own name."""
    if definition is None:
        return name, []
    template = _TEMPLATE.match(definition.strip())
    expression = (template.group(1) if template else definition).strip()
    changes: list[str] = []
    while True:
        casted = _SHORT_CAST.match(expression)
        if casted is not None:
            expression = casted.group(1).strip()
            continue
        call = _call(expression)
        if call is None:
            break
        function, inner = call
        if function == "cast":
            cast = _CAST_TYPE.match(inner)
            if cast is None:
                return None
            expression = cast.group(1).strip()
        elif function == "coalesce":
            first, *rest = _split(inner)
            if not rest or not all(_LITERAL.match(each) for each in rest):
                return None
            expression = first
        else:
            if len(_split(inner)) != 1:
                return None
            changes.append(function)
            expression = inner
    column = _COLUMN.match(expression)
    return (column.group(1), changes) if column else None


def _stored(value: str, changes: list[str]) -> str:
    for change in reversed(changes):
        value = (
            value.lower()
            if change == "lower"
            else value.upper()
            if change == "upper"
            else value.strip()
        )
    return value


def as_stored(declared: Mapping[str, str], changes: list[str]) -> dict[str, str]:
    """A column's descriptions keyed by the values a dimension over it stores:
    `changes` is applied innermost first."""
    result: dict[str, str] = {}
    for value, text in declared.items():
        result.setdefault(_stored(value, changes), text)
    return result


def collisions(
    declared: Mapping[str, str], changes: list[str]
) -> list[tuple[str, str]]:
    """Pairs of keys that read the same once `changes` is applied and say
    different things: which one counts would be a guess."""
    first: dict[str, str] = {}
    found: list[tuple[str, str]] = []
    for value, text in declared.items():
        stored = _stored(value, changes)
        earlier = first.setdefault(stored, value)
        if earlier != value and declared[earlier] != text:
            found.append((earlier, value))
    return found
