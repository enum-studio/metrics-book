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
_OUTSIDE = re.compile(r"\b(request|runtime|auxData|aux_data|globals)\b")


def _expressions(value: Any, inside: bool = False) -> list[str]:
    if isinstance(value, str):
        return [value] if inside else []
    if isinstance(value, list):
        return [each for item in value for each in _expressions(item, inside)]
    if isinstance(value, dict):
        return [
            each
            for key, item in value.items()
            for each in _expressions(item, inside or key in HOLDERS)
        ]
    return []


def expression_reads(expression: str) -> str | None:
    """Why a condition reads more than the question, or None when it does not."""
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


def _policy_files(folder: Path) -> list[Path]:
    """The files Cerbos compiles as policies: not a suite, nothing in testdata/."""
    return sorted(
        path
        for path in folder.rglob("*")
        if path.is_file()
        and path.suffix in SUFFIXES
        and "testdata" not in path.relative_to(folder).parts
        and not path.stem.endswith("_test")
    )


def policy_reads(root: Path) -> list[dict[str, str]]:
    """Each policy file of the project with a condition that reads more than the
    question, as {"file", "reason"}; empty when none does. A folder that is
    missing, or a file that does not parse, is a read too: nothing is known."""
    folder = root / POLICIES
    if not folder.is_dir():
        return [{"file": POLICIES, "reason": "the policies folder is missing"}]
    found: list[dict[str, str]] = []
    for path in _policy_files(folder):
        name = f"{POLICIES}/{path.relative_to(folder).as_posix()}"
        try:
            document = yaml.safe_load(path.read_text())
        except (yaml.YAMLError, UnicodeDecodeError, OSError):
            found.append({"file": name, "reason": "the file cannot be read"})
            continue
        for expression in _expressions(document):
            reason = expression_reads(expression)
            if reason is not None:
                found.append({"file": name, "reason": f"{reason}: {expression}"})
                break
    return found


def policy_reads_document(root: Path) -> str:
    """The file `mb build` bakes into the api image: version 1 and the reads."""
    return json.dumps(
        {"version": 1, "reads": policy_reads(root)}, separators=(",", ":")
    )
