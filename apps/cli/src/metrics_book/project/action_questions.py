"""The two questions the api asks Cerbos about an action, from the project's files.

The api puts them together itself: `run` in apps/api/src/access/authorize.ts and
`submit` in action-question.ts. These are the same two in Python, so `mb actions can`
needs no api. apps/api/test/action-questions.json holds both to the same questions.
"""

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from metrics_book.project.action_kinds import Does, action_connections

Door = Literal["browser", "cli", "assistant", "api"]
Value = str | float | bool
# What `roles:` says, as a word and never in a list, for every signed-in person.
EVERYONE = "everyone"
# A decimal number as the api reads one written as text.
_DECIMAL = re.compile(r"-?[0-9]+(\.[0-9]+)?")
# A whole number above this is rounded, and could equal another.
_SAFE_INTEGER = 2**53 - 1


@dataclass(frozen=True)
class Asker:
    id: str
    kind: Literal["person", "service_account"]
    roles: Sequence[str]
    # None where they were given none: the api then sends no attribute at all.
    assigned: Mapping[str, Sequence[str] | float | None] = field(default_factory=dict)
    # A person's address, as their sign-in verified it. Empty where it verified none.
    email: str | None = None
    via: Door = "browser"
    asked_via: Door = "browser"


def decimal(text: str) -> float | None:
    """A number written in full, or None."""
    number = float(text) if _DECIMAL.fullmatch(text) else math.nan
    return number if math.isfinite(number) else None


def safe_number(text: str) -> float | None:
    """A row's or an assigned number as a policy meets it: none that a double had to
    round."""
    number = decimal(text)
    if number is None or (number.is_integer() and abs(number) > _SAFE_INTEGER):
        return None
    return number


def for_everyone(action: Mapping[str, Any]) -> bool:
    return bool(action["roles"] == EVERYONE)


def _resource(action: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "kind": "action",
        "id": action["name"],
        "attr": {
            "name": action["name"],
            "roles": EVERYONE if for_everyone(action) else [*action["roles"]],
            "target_kind": (
                "records" if "records" in action["target"] else "connection"
            ),
        },
    }


def _given(values: Mapping[str, Any]) -> dict[str, Any]:
    return {name: value for name, value in values.items() if value is not None}


def run_question(action: Mapping[str, Any], asker: Asker) -> dict[str, Any]:
    """May they use the action at all? Answered by the policy all actions share."""
    return {
        "principal": {
            "id": asker.id,
            "roles": [*asker.roles],
            "attr": {**_given(asker.assigned), "principal_kind": asker.kind},
        },
        "resource": _resource(action),
        "action": "run",
    }


def _typed(kind: str, value: Any) -> Value | None:
    """A typed value as a policy meets it. None where the type is another."""
    if kind == "number":
        if isinstance(value, str):
            return decimal(value)
        number = isinstance(value, int | float) and not isinstance(value, bool)
        return value if number and math.isfinite(value) else None
    return value if isinstance(value, bool if kind == "bool" else str) else None


def unit_columns(action: Mapping[str, Any]) -> set[str]:
    """The columns of the row that say what a field counts."""
    return {
        each["unit"]["column"]
        for each in action["fields"]
        if isinstance(each.get("unit"), dict)
    }


def _row(action: Mapping[str, Any], row: Mapping[str, Value | None]) -> dict[str, Any]:
    """The row as the policy reads it: a unit trimmed and in capitals, an empty one
    missing."""
    units = unit_columns(action)
    return {
        name: read
        for name, value in _given(row).items()
        if (
            read := value.strip().upper()
            if name in units and isinstance(value, str)
            else value
        )
        != ""
        or name not in units
    }


def submit_question(
    action: Mapping[str, Any],
    does: Does,
    asker: Asker,
    typed: Mapping[str, Any],
    row: Mapping[str, Value | None],
    totals: Mapping[str, float | None],
) -> dict[str, Any]:
    """May they do it with these values, on this row and with this much in all?
    Answered by its own policy. `totals` has this press in them."""
    kinds = {each["name"]: each["type"] for each in action["fields"]}
    fields = {
        name: value
        for name in action.get("decide_on", {}).get("fields", [])
        if name in kinds
        and name in typed
        and (value := _typed(kinds[name], typed[name])) is not None
    }
    counted = {
        name: value
        for name in action.get("decide_on", {}).get("totals", [])
        if (value := totals.get(name)) is not None
    }
    resource = _resource(action)
    connections = action_connections(action)
    email = asker.email if asker.kind == "person" else None
    assigned = _given({**asker.assigned, "email": None})
    return {
        "principal": {
            "id": asker.id,
            "roles": [*asker.roles],
            "attr": {
                **assigned,
                "principal_kind": asker.kind,
                **({"email": email} if email else {}),
                "via": asker.via,
                "asked_via": asker.asked_via,
            },
        },
        "resource": {
            **resource,
            "policyVersion": action["policy"],
            "attr": {
                **resource["attr"],
                "does": does,
                **({"entity": action["entity"]} if "entity" in action else {}),
                **({"connection": connections[0]} if connections else {}),
                "fields": fields,
                "row": _row(action, row),
                **({"totals": counted} if "totals" in action else {}),
            },
        },
        "action": "submit",
    }
