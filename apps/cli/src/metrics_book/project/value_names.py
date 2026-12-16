"""What a person reads for a text dimension's stored value, in messages sent from
Python. `valueName` in packages/charts does the same on a page, and
value-name-cases.json keeps the two in step."""

import re
from collections.abc import Mapping

ValueNames = Mapping[str, Mapping[str, str]]

_CODE = re.compile(r"[a-z][a-z0-9]*(?:_[a-z0-9]+)*")
_NOT_A_CODE = re.compile(r"h_[0-9a-f]{16}|true|false|null")
_ID_FIELD = re.compile(r"(?:^|[._])(?:id|key|sk|sku)$")
_SMALL = re.compile(
    r"a|an|and|as|at|but|by|for|from|in|of|on|or|per|the|to|via|vs|with"
)
_ACRONYM = re.compile(
    r"abc|api|aov|cac|cli|cogs|cpc|cpm|csv|ctr|eur|gbp|id|ip|kpi|ltv|mcp|mer|rfm"
    r"|roas|sk|sku|url|usd|utm|vat"
)


def value_name(value: str, field: str, names: ValueNames) -> str:
    """The project's own name for the value, else a code in title case, else
    the value as it is, as an id and a masked value are."""
    own = names.get(field, {}).get(value)
    if own is not None:
        return own
    if (
        _ID_FIELD.search(field)
        or _NOT_A_CODE.fullmatch(value)
        or not _CODE.fullmatch(value)
    ):
        return value
    return " ".join(
        word.upper()
        if _ACRONYM.fullmatch(word)
        else word
        if at and _SMALL.fullmatch(word)
        else word[:1].upper() + word[1:]
        for at, word in enumerate(value.split("_"))
    )
