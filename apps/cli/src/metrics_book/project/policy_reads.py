"""What a project's access policies read, so the api knows when it may keep an answer.

The api keeps a Cerbos answer for a few seconds and gives it to a later request
that asks the same question (docs/decisions/access.md, "A few seconds of answers
across requests"). That is only Cerbos's decision while a condition reads
nothing but the question: the principal's id, roles and attributes and the
resource's kind, id and attributes. A condition that reads the clock, the
request, runtime values or auxiliary data can answer differently to the same
question, so `mb build` writes what each policy reads, and the api keeps no
answer when any does.

The rule is a list of what a condition may name, never a list of what it may
not: an unknown function is refused too. Every string under a key that holds
CEL (a condition, an output, a variable or constant) is read as an expression,
so a literal that looks like a call is refused as well, which only ever turns
the store off.
"""

import json
import re
from pathlib import Path
from typing import Any

import yaml

POLICIES = "access/policies"
SUFFIXES = (".yaml", ".yml", ".json")
# A file Cerbos reads as a test suite is named exactly so, in lower case.
SUITE_SUFFIXES = ("_test.yaml", "_test.yml", "_test.json")
# The principal and resource fields a condition may read: the question itself.
FIELDS = frozenset({"P.id", "P.roles", "P.attr", "R.id", "R.kind", "R.attr"})
# Functions whose value depends on their arguments alone.
PURE = frozenset(
    {
        "type",
        "has",
        "size",
        "hasIntersection",
        "exists",
        "all",
        "filter",
        "map",
        "substring",
        "startsWith",
        "endsWith",
        "contains",
        "matches",
        "replace",
    }
)
# Where a policy holds CEL: the strings under these keys, however deep.
HOLDERS = frozenset(
    {
        "condition",
        "output",
        "variables",
        "constants",
        "expr",
        "ruleActivated",
        "conditionNotMet",
        "exportVariables",
        "exportConstants",
        "definitions",
    }
)
_ROOT = re.compile(r"(?<![\w.])(P|R|request|runtime|globals|G|auxData|aux_data)\.(\w+)")
_CALL = re.compile(r"\b([A-Za-z_]\w*)\s*\(")
_ASSIGNED = re.compile(
    r"(?<![\w.])(?:P|request\s*\.\s*principal)\s*\.\s*attr\s*\.\s*([A-Za-z_]\w*)"
)
# What the api itself says of every person, so nobody is assigned one.
CORE_ATTRIBUTES = frozenset({"principal_kind", "email", "via", "asked_via"})
_OUTSIDE = re.compile(r"\b(request|runtime|auxData|aux_data|globals)\b")
# The functions Cerbos answers from its own clock while it plans, so a plan does
# not show them. A comment can sit before the bracket and hide a call.
_CLOCK = re.compile(r"\b(?:now|timeSince)\s*\(|//")


class _Strict(yaml.SafeLoader):
    """A loader that refuses a key written twice: which one Cerbos keeps is its
    parser's choice, so the walk must not guess."""


def _no_duplicates(loader: _Strict, node: yaml.MappingNode, deep: bool = False) -> Any:
    seen: set[Any] = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in seen:
            raise yaml.YAMLError(f"duplicate key {key!r}")
        seen.add(key)
    return loader.construct_mapping(node, deep=deep)


_Strict.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _no_duplicates)


def load_policy(path: Path) -> Any:
    """A policy or suite as written, refusing a key written twice."""
    return parse_policy(path.read_text())


def parse_policy(text: str) -> Any:
    return yaml.load(text, Loader=_Strict)


def decides_by_default(policy: dict[Any, Any]) -> bool:
    """Whether a resource policy answers a question that names no version and no
    scope, as the api asks about assistants."""
    return policy.get("version") == "default" and not policy.get("scope")


def cel_expressions(value: Any, inside: bool = False) -> list[str]:
    if isinstance(value, str):
        return [value] if inside else []
    if isinstance(value, list):
        return [each for item in value for each in cel_expressions(item, inside)]
    if isinstance(value, dict):
        return [
            each
            for key, item in value.items()
            for each in cel_expressions(item, inside or key in HOLDERS)
        ]
    return []


def expression_reads(expression: str) -> str | None:
    """Why a condition reads more than the question, or None when it does not."""
    if "//" in expression:
        # A CEL line comment can sit between a function's name and its bracket,
        # so a call would hide from the match below: refuse the comment.
        return "contains a comment, which can hide a call"
    for root, field in _ROOT.findall(expression):
        if f"{root}.{field}" not in FIELDS:
            return f"reads {root}.{field}, which is not part of the question"
    for name in _CALL.findall(expression):
        if name not in PURE:
            return f"calls {name}(), which is not on the list of pure functions"
    found = _OUTSIDE.search(expression)
    if found:
        return f"names {found.group(1)}, which is outside the question"
    return None


def policy_files(folder: Path) -> list[Path]:
    """The files Cerbos compiles as policies: not a suite, nothing in testdata/."""
    return sorted(
        path
        for path in folder.rglob("*")
        if path.is_file()
        and path.suffix.lower() in SUFFIXES
        and "testdata" not in path.relative_to(folder).parts
        and not path.stem.endswith("_test")
    )


def policy_expressions(root: Path) -> int:
    """How many expressions the walk reads in the project's policies, so a test
    can tell a policy set with nothing to read from a walk that finds nothing."""
    total = 0
    folder = root / POLICIES
    for path in policy_files(folder) if folder.is_dir() else []:
        try:
            total += len(cel_expressions(yaml.load(path.read_text(), Loader=_Strict)))
        except (yaml.YAMLError, UnicodeDecodeError, OSError):
            continue
    return total


def policy_attributes(root: Path) -> set[str]:
    """The assigned values the project's policies read of a person, by name. A
    file that does not parse has none here; the access check names it."""
    folder = root / POLICIES
    names: set[str] = set()
    for path in policy_files(folder) if folder.is_dir() else []:
        try:
            document = yaml.load(path.read_text(), Loader=_Strict)
        except (yaml.YAMLError, UnicodeDecodeError, OSError):
            continue
        for expression in cel_expressions(document):
            names.update(_ASSIGNED.findall(expression))
    return names - CORE_ATTRIBUTES


def policy_reads(root: Path) -> list[dict[str, str | bool]]:
    """Each policy file of the project with a condition that reads more than the
    question, as {"file", "reason", "clock"}; empty when none does. `clock` says
    that the file may read the clock, so what Cerbos plans for it may be another
    answer a moment later. A folder that is missing, or a file that does not
    parse, is a read too, of the clock also: nothing is known."""
    folder = root / POLICIES
    if not folder.is_dir():
        return [
            {
                "file": POLICIES,
                "reason": "the policies folder is missing",
                "clock": True,
            }
        ]
    found: list[dict[str, str | bool]] = []
    for path in policy_files(folder):
        name = f"{POLICIES}/{path.relative_to(folder).as_posix()}"
        try:
            document = yaml.load(path.read_text(), Loader=_Strict)
        except (yaml.YAMLError, UnicodeDecodeError, OSError):
            found.append(
                {"file": name, "reason": "the file cannot be read", "clock": True}
            )
            continue
        expressions = cel_expressions(document)
        reason = next(filter(None, map(expression_reads, expressions)), None)
        if reason is not None:
            clock = any(map(_CLOCK.search, expressions))
            found.append({"file": name, "reason": reason, "clock": clock})
    return found


def policy_reads_document(root: Path) -> str:
    """The file `mb build` bakes into the api image: version 1 and the reads."""
    return json.dumps(
        {"version": 1, "reads": policy_reads(root)}, separators=(",", ":")
    )
