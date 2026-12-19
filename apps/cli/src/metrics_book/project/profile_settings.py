"""The `meta.metrics_book` profile settings of a dbt model and its columns.

`mb check` (dbt_rules) and the runner read them by this one rule, from the
manifest alone. The check refuses what is wrong; a run publishes, leaves it out
and reports it.
"""

import re
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from typing import Any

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


@dataclass(frozen=True)
class ColumnProfile:
    """How one column is profiled: its role, the categories it may list and
    what was left out of its settings."""

    role: str | None
    categories: tuple[str, ...] | None
    problems: list[SettingProblem]


def tested_profile_roles(
    manifest: Mapping[str, Any], models: Collection[str]
) -> dict[str, dict[str, str]]:
    """The role dbt's own tests give a column, by model unique_id and column."""
    roles: dict[str, dict[str, str]] = {}
    for test in manifest["nodes"].values():
        if (
            test.get("resource_type") != "test"
            or test.get("package_name") != manifest["metadata"]["project_name"]
        ):
            continue
        model = test.get("attached_node")
        metadata = test.get("test_metadata")
        if (
            not isinstance(model, str)
            or model not in models
            or not isinstance(metadata, dict)
        ):
            continue
        if metadata.get("namespace") not in (None, "dbt"):
            continue
        args = metadata.get("kwargs")
        if not isinstance(args, dict) or not isinstance(
            column := args.get("column_name"), str
        ):
            continue
        name = metadata.get("name")
        if name in {"relationships", "unique"}:
            roles.setdefault(model, {})[column] = "identifier"
        elif name == "accepted_values":
            roles.setdefault(model, {}).setdefault(column, "category")
    return roles


def column_profile(
    declared: Mapping[str, Any] | None, tested: str | None, *, model_pii: bool
) -> ColumnProfile:
    """The profile of a column as yml declares it and dbt's tests describe it."""
    if declared is None:
        return ColumnProfile(tested, None, [])
    meta = declared.get("meta") or {}
    keyed = any(
        isinstance(constraint, dict)
        and constraint.get("type") in ("primary_key", "foreign_key")
        for constraint in declared.get("constraints") or []
    )
    role = "identifier" if keyed else tested
    settings = meta.get("metrics_book")
    if not isinstance(settings, dict):
        return ColumnProfile(role, None, [])
    problems = column_setting_problems(settings)
    unusable = any(problem.key == "profile_role" for problem in problems)
    if not unusable:
        role = settings.get("profile_role", role)
    labels = approved_category_labels(settings.get("profile_categories"))
    if labels is None:
        return ColumnProfile(role, None, problems)
    pii = model_pii or meta.get("pii") is True
    if unusable:
        # The role it was meant to have could forbid them.
        rule = "needs a usable profile_role beside it"
    elif pii or role not in {None, "category"}:
        rule = (
            f"needs a non-PII category column, and this one is {'pii' if pii else role}"
        )
    else:
        return ColumnProfile("category", labels, problems)
    problems.append(SettingProblem("profile_categories", len(labels), rule))
    return ColumnProfile(role, None, problems)
