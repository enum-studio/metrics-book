"""An action's own policy, read without running Cerbos.

`policy: refund` in an action names access/policies/actions/refund.yaml. Cerbos is
asked `submit` of it with what the action's `decide_on` lists. `mb check` reads the
file here to hold the two together, and the project's tests to see that both answers
are proven. Cerbos itself compiles the policy and runs those tests
(checks/cerbos.py).
"""

import re
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from metrics_book.project.policy_reads import (
    POLICIES,
    SUITE_SUFFIXES,
    cel_expressions,
    load_policy,
    policy_files,
)

FOLDER = f"{POLICIES}/actions"
TESTS = "access/tests"
ALLOW, DENY = "EFFECT_ALLOW", "EFFECT_DENY"
# A CEL string literal, or a comment: neither reads anything.
_TEXT = re.compile(r""""(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|//[^\n]*""")
_LITERAL = re.compile(r"""\s*(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')\s*""")
_RESOURCE = re.compile(r"(?<![\w.])(?:R|request\.resource)(?!\w)((?:\.\w+)*)")


@dataclass(frozen=True)
class PolicyFault:
    field: str
    value: str
    rule: str
    suggestion: str


@dataclass(frozen=True)
class ActionPolicy:
    # ("fields" or "row", name) for each value of the question a condition reads.
    reads: frozenset[tuple[str, str]] = frozenset()
    faults: tuple[PolicyFault, ...] = ()


def action_policy_files(root: Path) -> list[Path]:
    """Every file Cerbos compiles as a policy under access/policies/actions/."""
    folder = root / FOLDER
    return policy_files(folder) if folder.is_dir() else []


def _mapping(value: Any) -> dict[Any, Any]:
    return value if isinstance(value, dict) else {}


def _items(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _load(path: Path) -> dict[Any, Any]:
    try:
        return _mapping(load_policy(path))
    except (yaml.YAMLError, UnicodeDecodeError, OSError):
        return {}


def _imported(root: Path, policy: dict[Any, Any]) -> list[Any]:
    """What a policy imports, where a condition may read the question too."""
    shared = {
        (kind, _mapping(block).get("name")): _mapping(block)
        for path in policy_files(root / POLICIES)
        for kind, block in _load(path).items()
        if kind in ("derivedRoles", "exportVariables")
    }
    used = {
        role
        for rule in _items(policy.get("rules"))
        for role in _items(_mapping(rule).get("derivedRoles"))
    }
    holders = [policy]
    found: list[Any] = []
    for name in _items(policy.get("importDerivedRoles")):
        block = shared.get(("derivedRoles", name), {})
        holders.append(block)
        definitions = [
            each
            for each in _items(block.get("definitions"))
            if _mapping(each).get("name") in used
        ]
        found.append({"variables": block.get("variables"), "definitions": definitions})
    for holder in holders:
        for name in _items(_mapping(holder.get("variables")).get("import")):
            found.append(shared.get(("exportVariables", name), {}))
    return found


def _reads(expressions: Iterable[str]) -> tuple[set[tuple[str, str]], list[str]]:
    """The values of the question the conditions read, and each read that names
    none of them: the resource, its attributes, or all of fields or row."""
    reads: set[tuple[str, str]] = set()
    unnamed: list[str] = []
    for expression in expressions:
        code = _TEXT.sub(
            lambda found: " " if found[0].startswith("//") else '""', expression
        )
        for found in _RESOURCE.finditer(re.sub(r"\s*\.\s*", ".", code)):
            parts = found[1].split(".")[1:]
            if parts[:1] not in ([], ["attr"]):
                continue  # R.id and R.kind say nothing of what was typed or the row.
            if len(parts) > 1 and parts[1] not in ("fields", "row"):
                continue
            if len(parts) < 3:
                unnamed.append(found[0])
            else:
                reads.add((parts[1], parts[2]))
    return reads, unnamed


def read_action_policy(root: Path, path: Path) -> ActionPolicy:
    """What one file under access/policies/actions/ reads, and what is wrong with
    its shape."""
    name = path.stem
    example = "mb help actions has an example."
    faults: list[PolicyFault] = []

    def fault(field: str, value: object, rule: str, suggestion: str) -> None:
        faults.append(PolicyFault(field, str(value), rule, suggestion))

    if path.parent != root / FOLDER or path.suffix != ".yaml" or name == "default":
        fault(
            "file",
            path.relative_to(root).as_posix(),
            f"An action's policy is {FOLDER}/<policy>.yaml",
            f"Rename it to {FOLDER}/<policy>.yaml, or move it to {POLICIES}/ when "
            "it is not the policy of one action.",
        )
        return ActionPolicy(faults=tuple(faults))
    document = _load(path)
    policy = document.get("resourcePolicy")
    if not isinstance(policy, dict):
        fault(
            "resourcePolicy",
            "missing",
            "An action's policy is one readable resourcePolicy",
            f"Write resourcePolicy with resource: action, version: {name} and "
            f"rules on submit. {example}",
        )
        return ActionPolicy(faults=tuple(faults))
    for key, wanted in (("resource", "action"), ("version", name)):
        if policy.get(key) != wanted:
            fault(
                f"resourcePolicy.{key}",
                policy.get(key, "missing"),
                f"The policy in {name}.yaml is of resource: action and version: {name}",
                f"Set {key}: {wanted}.",
            )
    for rule in map(_mapping, _items(policy.get("rules"))):
        actions = _items(rule.get("actions"))
        if not actions or any(each != "submit" for each in actions):
            fault(
                "resourcePolicy.rules.actions",
                actions,
                "An action's policy rules on submit alone; who may see the button "
                "is roles: in the action",
                "Write actions: [submit].",
            )
        for said in cel_expressions(rule.get("output"), True):
            if not _LITERAL.fullmatch(said):
                fault(
                    "resourcePolicy.rules.output",
                    said,
                    "A rule's output is a fixed sentence, since a built one could "
                    "tell what the person may not see",
                    "Write the sentence as a CEL string, such as "
                    """'"Over 1,000 needs a team lead."'.""",
                )
    reads, unnamed = _reads(
        [*cel_expressions(document), *cel_expressions(_imported(root, policy), True)]
    )
    for read in unnamed:
        fault(
            "condition",
            read,
            "A condition names each value it reads, so mb check can hold it to "
            "decide_on",
            "Write R.attr.fields.<field> or R.attr.row.<column>, not the whole "
            "resource and not an index.",
        )
    return ActionPolicy(frozenset(reads), tuple(faults))


def _named(path: Path, key: str) -> dict[Any, Any]:
    """The fixtures Cerbos reads from testdata/ beside a suite."""
    found: dict[Any, Any] = {}
    for suffix in (".yaml", ".yml", ".json"):
        found |= _mapping(_load(path / f"testdata/{key}{suffix}").get(key))
    return found


def tested_answers(root: Path, policy: str) -> set[str]:
    """The answers to submit that a test in access/tests expects of this policy."""
    tests = root / TESTS
    found: set[str] = set()
    for path in sorted(tests.rglob("*")):
        inside = path.relative_to(tests).parts
        if not path.name.endswith(SUITE_SUFFIXES) or "testdata" in inside:
            continue
        suite = _load(path)
        if suite.get("skip"):
            continue
        resources = _named(path.parent, "resources")
        resources |= _mapping(suite.get("resources"))
        groups = _mapping(suite.get("resourceGroups"))

        def members(names: Any, groups: dict[Any, Any] = groups) -> set[str]:
            return {
                str(each)
                for name in _items(names)
                for each in _items(_mapping(groups.get(name)).get("resources"))
            }

        ours = {
            str(alias)
            for alias, resource in resources.items()
            if _mapping(resource).get("kind") == "action"
            and _mapping(resource).get("policyVersion") == policy
        }
        for test in map(_mapping, _items(suite.get("tests"))):
            asked = _mapping(test.get("input"))
            if test.get("skip") or "submit" not in _items(asked.get("actions")):
                continue
            used = ours & (
                set(map(str, _items(asked.get("resources"))))
                | members(asked.get("resourceGroups"))
            )
            for expected in map(_mapping, _items(test.get("expected"))):
                named = {str(expected.get("resource"))}
                named |= set(map(str, _items(expected.get("resources"))))
                named |= members(expected.get("resourceGroups"))
                if used & named:
                    answer = _mapping(expected.get("actions")).get("submit")
                    found.add(str(answer))
    return found
