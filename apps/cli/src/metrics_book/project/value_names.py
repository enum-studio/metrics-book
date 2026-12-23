"""What a person reads for a text or true/false dimension's stored value, in
messages sent from Python. `valueName` in packages/charts does the same on a page, and
value-name-cases.json keeps the two in step."""

import re
from collections.abc import Mapping
from typing import Any

# By `model.field`: `names`, the project's own, and `key`, true for a primary key.
ValueNames = Mapping[str, Mapping[str, Any]]

_CODE = re.compile(r"[a-z][a-z0-9]*(?:_[a-z0-9]+)*")
_NOT_A_CODE = re.compile(r"h_[0-9a-f]{16}|null")
_YES_NO = {"true": "Yes", "false": "No"}
_ID_FIELD = re.compile(r"(?:^|[._])(?:id|key|sk|sku)$")
_SMALL = re.compile(
    r"a|an|and|as|at|but|by|for|from|in|of|on|or|per|the|to|via|vs|with"
)
_ACRONYM = re.compile(
    r"abc|api|aov|cac|cli|cogs|cpc|cpm|csv|ctr|id|ip|kpi|ltv|mcp|mer|rfm"
    r"|roas|sk|sku|url|utm|vat"
    # Currency codes that are no everyday word, the same as acronyms.ts.
    r"|aed|aud|bhd|cad|chf|cny|czk|dkk|eur|gbp|hkd|huf|inr|jod|jpy|kwd|nok"
    r"|nzd|omr|pln|qar|sar|sek|sgd|usd"
)


def split_names(
    entries: Mapping[str, Any],
) -> tuple[dict[str, str], dict[str, list[str]]]:
    """One field's `value_names` as the names a person reads and the other words
    people use for some of the values, each by stored value. An entry is a name,
    or {name, also_called}."""
    names: dict[str, str] = {}
    also_called: dict[str, list[str]] = {}
    for value, entry in entries.items():
        if isinstance(entry, str):
            names[value] = entry
            continue
        names[value] = entry["name"]
        also_called[value] = list(entry["also_called"])
    return names, also_called


def value_name(value: str, field: str, names: ValueNames) -> str:
    """The project's own name for the value, else Yes or No for true or false,
    else a code in title case, else the value as it is, as an id and a masked
    value are. A primary key's value is an id when it holds a digit."""
    about = names.get(field, {})
    own = about.get("names", {}).get(value)
    if isinstance(own, str):
        return own
    if value in _YES_NO:
        return _YES_NO[value]
    if (
        (about.get("key") is True and any(each.isdigit() for each in value))
        or _ID_FIELD.search(field)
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
