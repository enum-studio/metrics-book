"""The `meta.metrics_book` profile settings of a dbt model and its columns.

`mb check` (dbt_rules) and the chain's catalog step read their values by this
one rule, so a value that passes the check does not fail after the numbers are
published. Whether a column may list categories at all also depends on its
tests, constraints and `pii`, which the catalog step alone decides.
"""

import re
from collections.abc import Mapping
from dataclasses import dataclass

EVERY_HOURS_MIN = 1
EVERY_HOURS_MAX = 720
CATEGORY_BUCKETS = 8
CATEGORY_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ./_-]{0,23}")
PROFILE_ROLES = frozenset(
    {
        "boolean",
        "category",
        "text",
        "structured_text",
        "identifier",
        "integer",
        "decimal",
        "float",
        "date",
        "timestamp",
    }
)


@dataclass(frozen=True)
class SettingProblem:
    """One refused value: the key under meta.metrics_book, what it is, the rule."""

    key: str
    value: str | int
    rule: str


def approved_category_labels(value: object) -> tuple[str, ...] | None:
    if (
        not isinstance(value, (list, tuple))
        or not 1 <= len(value) <= CATEGORY_BUCKETS
        or not all(
            isinstance(label, str) and CATEGORY_LABEL.fullmatch(label)
            for label in value
        )
        or len(set(value)) != len(value)
    ):
        return None
    return tuple(value)


def model_setting_problems(settings: Mapping[str, object]) -> list[SettingProblem]:
    found = []
    if "profile_every_hours" in settings:
        hours = settings["profile_every_hours"]
        if type(hours) is not int or not EVERY_HOURS_MIN <= hours <= EVERY_HOURS_MAX:
            found.append(
                SettingProblem(
                    "profile_every_hours",
                    hours if type(hours) is int else type(hours).__name__,
                    f"must be an integer from {EVERY_HOURS_MIN} to {EVERY_HOURS_MAX}",
                )
            )
    if "profile_on_publish" in settings:
        enabled = settings["profile_on_publish"]
        if type(enabled) is not bool:
            found.append(
                SettingProblem(
                    "profile_on_publish",
                    type(enabled).__name__,
                    "must be a boolean",
                )
            )
    return found


def column_setting_problems(settings: Mapping[str, object]) -> list[SettingProblem]:
    found = []
    if "profile_role" in settings:
        role = settings["profile_role"]
        if not isinstance(role, str) or role not in PROFILE_ROLES:
            found.append(
                SettingProblem(
                    "profile_role",
                    role[:64] if isinstance(role, str) else type(role).__name__,
                    f"must name a supported role: {', '.join(sorted(PROFILE_ROLES))}",
                )
            )
    if "profile_categories" in settings:
        labels = settings["profile_categories"]
        if approved_category_labels(labels) is None:
            found.append(
                SettingProblem(
                    "profile_categories",
                    len(labels)
                    if isinstance(labels, (list, tuple))
                    else type(labels).__name__,
                    f"needs 1 to {CATEGORY_BUCKETS} unique short labels: each at "
                    "most 24 letters, digits, spaces or . / _ -",
                )
            )
    return found
