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
CONTROL = re.compile(r"[\x00-\x1f\x7f]")

_TEMPLATE = re.compile(r"^\{\{\s*(.+?)\s*\}\}$", re.DOTALL)
_COLUMN = re.compile(r'^#SOURCE\."?(\w+)"?$')
_CALL = re.compile(r"^(lower|upper|trim|cast|coalesce)\s*\((.*)\)$", re.DOTALL | re.I)
_CAST_TYPE = re.compile(r"^(.*?)\s+as\s+\w+(?:\(.*\))?$", re.DOTALL | re.I)
_LITERAL = re.compile(r"^(?:'[^']*'|-?\d+(?:\.\d+)?|true|false|null)$", re.I)


def meta_value_descriptions(meta: Mapping[str, Any]) -> Any:
    """The `value_descriptions` a column's meta holds as written, or None."""
    return meta.get(KEY)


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


def problems(declared: object) -> list[tuple[object, str]]:
    """Each key of a declaration with what is wrong with it: (key, reason). The
    key `""` stands for the declaration itself."""
    if not isinstance(declared, Mapping):
        return [("", "value_descriptions is a map of stored value to description")]
    found: list[tuple[object, str]] = []
    for key, text in declared.items():
        if not isinstance(key, str) or not key:
            found.append((key, "A stored value is a non-empty text key"))
        elif (reason := text_problem(text)) is not None:
            found.append((key, reason))
    return found


def usable(declared: object) -> dict[str, str]:
    """The entries of a declaration that `mb check` accepts. Anything else is
    left out here: it is refused there."""
    if not isinstance(declared, Mapping):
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
    while (call := _CALL.match(expression)) is not None:
        function, inner = call.group(1).lower(), call.group(2).strip()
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


def as_stored(declared: Mapping[str, str], changes: list[str]) -> dict[str, str]:
    """A column's descriptions keyed by the values a dimension over it stores:
    `changes` is applied innermost first."""
    result: dict[str, str] = {}
    for value, text in declared.items():
        stored = value
        for change in reversed(changes):
            stored = (
                stored.lower()
                if change == "lower"
                else stored.upper()
                if change == "upper"
                else stored.strip()
            )
        result.setdefault(stored, text)
    return result
