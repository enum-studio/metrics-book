"""Whether a project's own policies can decide a type whose owners come from a tag.

`mb init` copies the policies and the project owns them, so a project made
before owner-edited types keeps a writers rule that lets an action's roles write
every budget, and has no budget_owner role. The api refuses an owner write
whose allow names no owner or admin role, so such a project fails closed, and
`mb check` names what its policies lack (`budgets.policies_outdated`).
"""

import re
from collections.abc import Mapping
from pathlib import Path

from metrics_book.project.domain_exposure import (
    POLICIES,
    _expressions,
    _read_policy,
)

OWNERS = "record_owners.yaml"
RECORD_TYPE = "record_type.yaml"
OWNER_ROLE_SUFFIX = "_budget_owner"
# A team a tag names, as the shipped policies read it. A dot nests it, as the
# catalog's folders do, and becomes two underscores in a role's name. So a part
# never holds two underscores in a row or ends with one, or its role could be
# another folder's.
_PART = "[a-z][a-z0-9]*(?:_[a-z0-9]+)*"
TEAM = re.compile(rf"{_PART}(?:[.]{_PART})*")
# What the shipped budget_owner role's condition must test: a team's tag names
# the role, and only a person holds it. FOLDERS is how the current policies
# match a role on a folder; EXACT is how older ones match a team by its name
# alone, which decides every tag that does not nest.
FOLDERS = '.replace(".", "__")'
EXACT = '+ "_budget_owner" in P.roles'
PERSON = 'P.attr.principal_kind == "person"'
EXCLUSION = 'R.attr.edit == "owner"'


def _rules(document: object) -> list[Mapping[str, object]]:
    policy = document.get("resourcePolicy") if isinstance(document, Mapping) else None
    rules = policy.get("rules") if isinstance(policy, Mapping) else None
    return [
        rule
        for rule in (rules if isinstance(rules, list) else [])
        if isinstance(rule, Mapping)
        and isinstance(rule.get("actions"), list)
        and "write" in rule["actions"]
    ]


def _listed(rule: Mapping[str, object], key: str, value: str) -> bool:
    found = rule.get(key)
    return isinstance(found, list) and value in found


def owner_roles(team: str) -> list[str]:
    """The roles that write the records of a metric whose tag names this team,
    from the top folder to its own: sales.orders gives sales_budget_owner and
    sales__orders_budget_owner. A team the policies do not read names none."""
    if not TEAM.fullmatch(team):
        return []
    parts = team.split(".")
    return [
        "__".join(parts[: size + 1]) + OWNER_ROLE_SUFFIX for size in range(len(parts))
    ]


def _owner_gaps(document: object, nested: bool) -> list[str]:
    roles = document.get("derivedRoles") if isinstance(document, Mapping) else None
    found = roles.get("definitions") if isinstance(roles, Mapping) else None
    conditions = [
        expression
        for each in (found if isinstance(found, list) else [])
        if isinstance(each, Mapping) and each.get("name") == "budget_owner"
        for expression in _expressions(each.get("condition"))
    ]
    if not conditions:
        return [f"{OWNERS} derived role budget_owner"]
    gaps = []
    if not any(
        FOLDERS in each or (EXACT in each and not nested) for each in conditions
    ):
        gaps.append(f"{OWNERS} budget_owner: {FOLDERS if nested else EXACT}")
    if not any(PERSON in each for each in conditions):
        gaps.append(f"{OWNERS} budget_owner: {PERSON}")
    return gaps


def _record_type_gaps(document: object, nested: bool) -> list[str]:
    rules = _rules(document)
    missing: list[str] = []
    if not any(
        _listed(rule, "derivedRoles", "budget_owner") and "output" in rule
        for rule in rules
    ):
        missing.append(f"{RECORD_TYPE} write rule for budget_owner with an output")
    elif nested and not any(
        _listed(rule, "derivedRoles", "budget_owner")
        and FOLDERS in str(rule.get("output"))
        for rule in rules
    ):
        missing.append(f"{RECORD_TYPE} budget_owner output: {FOLDERS}")
    if not any(_listed(rule, "roles", "admin") and "output" in rule for rule in rules):
        missing.append(f"{RECORD_TYPE} write rule for admin with an output")
    for rule in rules:
        expressions = list(_expressions(rule.get("condition")))
        if any("R.attr.writers" in each for each in expressions) and not any(
            EXCLUSION in each for each in expressions
        ):
            missing.append(f"{RECORD_TYPE} writers rule: {EXCLUSION} excluded")
    return missing


def matches_folders(project: Path) -> bool:
    """Whether the project's policies give a folder's role the metrics below it.
    Ones from before folder roles match a team by its whole name alone."""
    document = _read_policy(project / POLICIES / OWNERS, f"{POLICIES}/{OWNERS}")
    return f"{OWNERS} budget_owner: {FOLDERS}" not in _owner_gaps(document, True)


def owner_policy_gaps(project: Path, nested: bool = False) -> list[str]:
    """What the project's policies lack to decide an owner write, as the
    shipped ones do. `nested` says a metric's tag names a team in a folder,
    which policies from before folder roles give to no one. The YAML is parsed:
    text in a comment does not count."""
    folder = project / POLICIES
    return [
        *_owner_gaps(_read_policy(folder / OWNERS, f"{POLICIES}/{OWNERS}"), nested),
        *_record_type_gaps(
            _read_policy(folder / RECORD_TYPE, f"{POLICIES}/{RECORD_TYPE}"), nested
        ),
    ]
