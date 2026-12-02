"""Whether a project's own policies can decide a type whose owners come from a tag.

`mb init` copies the policies and the project owns them, so a project made
before owner-edited types keeps a writers rule that lets an action's roles write
every budget, and has no budget_owner role. The api refuses an owner write
whose allow names no owner or admin role, so such a project fails closed, and
`mb check` names what its policies lack (`budgets.policies_outdated`).
"""

from collections.abc import Mapping
from pathlib import Path

from metrics_book.project.domain_exposure import (
    POLICIES,
    _expressions,
    _read_policy,
)

OWNERS = "record_owners.yaml"
RECORD_TYPE = "record_type.yaml"
# What the shipped budget_owner role's condition must test: a team's tag names
# the role, and only a person holds it.
OWNER_CONDITIONS = ('+ "_budget_owner" in P.roles', 'P.attr.principal_kind == "person"')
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


def _owner_gaps(document: object) -> list[str]:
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
    return [
        f"{OWNERS} budget_owner: {wanted}"
        for wanted in OWNER_CONDITIONS
        if not any(wanted in expression for expression in conditions)
    ]


def _record_type_gaps(document: object) -> list[str]:
    rules = _rules(document)
    missing: list[str] = []
    if not any(
        _listed(rule, "derivedRoles", "budget_owner") and "output" in rule
        for rule in rules
    ):
        missing.append(f"{RECORD_TYPE} write rule for budget_owner with an output")
    if not any(_listed(rule, "roles", "admin") and "output" in rule for rule in rules):
        missing.append(f"{RECORD_TYPE} write rule for admin with an output")
    for rule in rules:
        expressions = list(_expressions(rule.get("condition")))
        if any("R.attr.writers" in each for each in expressions) and not any(
            EXCLUSION in each for each in expressions
        ):
            missing.append(f"{RECORD_TYPE} writers rule: {EXCLUSION} excluded")
    return missing


def owner_policy_gaps(project: Path) -> list[str]:
    """What the project's policies lack to decide an owner write, as the
    shipped ones do. The YAML is parsed: text in a comment does not count."""
    folder = project / POLICIES
    return [
        *_owner_gaps(_read_policy(folder / OWNERS, f"{POLICIES}/{OWNERS}")),
        *_record_type_gaps(
            _read_policy(folder / RECORD_TYPE, f"{POLICIES}/{RECORD_TYPE}")
        ),
    ]
