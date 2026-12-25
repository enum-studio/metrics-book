"""An action's own policy, read without running Cerbos.

`policy: refund` in an action names access/policies/actions/refund.yaml. Cerbos is
asked `submit` of it with what the action's `decide_on` lists. `mb check` reads the
file here to hold the two together, and the project's tests to see that both answers
are proven. Cerbos itself compiles the policy and runs those tests
(checks/cerbos.py).
"""

import ast
import functools
import re
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from metrics_book.project.action_questions import EVERYONE, for_everyone
from metrics_book.project.policy_reads import (
    CORE_ATTRIBUTES,
    POLICIES,
    SUITE_SUFFIXES,
    cel_expressions,
    load_policy,
    parse_policy,
    policy_files,
)

FOLDER = f"{POLICIES}/actions"
TESTS = "access/tests"
ALLOW, DENY = "EFFECT_ALLOW", "EFFECT_DENY"
# The sentence of a rule `mb access policies new` wrote and nobody finished.
PLACEHOLDER = "Write here what the rule allows."
# A CEL string literal, or a comment: neither reads anything.
_TEXT = re.compile(r""""(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|//[^\n]*""")
# A raw or triple-quoted string ends elsewhere than _TEXT thinks, so what follows it
# could be read as text. These files do without them.
_TOKEN = re.compile(
    r"""(?P<other>(?<!\w)(?:[rR][bB]?|[bB][rR])["']|\"{3}|'{3})|""" + _TEXT.pattern
)
_LITERAL = re.compile(r"""\s*(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')\s*""")
_RESOURCE = re.compile(r"(?<![\w.])(?:R|request\.resource)(?!\w)((?:\.\w+)*)")
# `.R` with nothing before the dot is R itself, and `request` alone holds it.
_LEADING_DOT = re.compile(
    r"""(?:(?<![\w\s)\]}"])|(?<!\w)in)\s*\.\s*(?:R|P|request)(?!\w)"""
)
_WHOLE_REQUEST = re.compile(
    r"(?<![\w.])request(?!\w)(?!\.(?:resource|principal)(?!\w))"
)

_PRINCIPAL = re.compile(
    r"(?<![\w.])(?:P|request\.principal)\.(?:attr\.([A-Za-z_]\w*)|id(?!\w))"
)
# The person, to hold every read of their values to one that names the value.
_PERSON = re.compile(r"(?<![\w.])(?:P|request\.principal)(?!\w)((?:\.\w+)*)")
_ASKED = r"(?:R|request\.resource)\.attr\.(?:fields|row|totals)\.\w+"
_HELD = r"(?:P|request\.principal)\.attr\.(\w+)"
# A typed value, a column or a total against an assigned value, by which one stands
# first.
_ASKED_FIRST = re.compile(rf"{_ASKED}\s*([<>])=?\s*{_HELD}")
# What a rule of the shared policy asks where it lets an action for everyone run.
EVERYONE_RULE = ('R.attr.roles == "everyone"', 'P.attr.principal_kind == "person"')
EVERYONE_LINES = (
    "- {actions: [run], effect: EFFECT_ALLOW, roles: ['*'], condition: {match: "
    f"{{all: {{of: [{{expr: '{EVERYONE_RULE[0]}'}}, "
    f"{{expr: '{EVERYONE_RULE[1]}'}}]}}}}}}}}"
)
_HELD_FIRST = re.compile(rf"{_HELD}\s*([<>])=?\s*{_ASKED}")
# An assigned value compared by its order with anything, on either side.
_ORDERED = re.compile(rf"{_HELD}\s*[<>]|[<>]=?\s*{_HELD}(?![\w.(\[])")
# A person's value that a rule indexes: an empty list has no item to read.
_INDEXED = re.compile(rf"{_HELD}\s*\[")
# A person's value that a rule reads as a list. Cerbos refuses any other value there.
_AS_LIST = re.compile(
    rf"\bin\s+{_HELD}(?![\w.(\[])"
    rf"|{_HELD}\s*(?:\[|\.\s*(?:all|exists|exists_one|filter|map)\s*\()"
)
# A column against text, where each text stands as its number in quotes. A value that
# something is done to, by a call or a +, is not the column or the text itself.
_COLUMN = r"(?<![\w.+])(?:R|request\.resource)\.attr\.row\.(\w+)(?![\w.(\[]|\s*\+)"
_SAID = r""""(\d+)"(?!\s*[.+\[])"""
_BRACKETED = re.compile(rf"(?<![\w)\]])\(\s*({_COLUMN}|{_SAID})\s*\)")
_COLUMN_FIRST = re.compile(rf"{_COLUMN}\s*[!=]=\s*{_SAID}")
_SAID_FIRST = re.compile(rf"{_SAID}\s*[!=]=\s*{_COLUMN}")
_LISTED = re.compile(rf"{_COLUMN}\s*in\s*\[([^\[\]]*)\]")


@dataclass(frozen=True)
class PolicyFault:
    field: str
    value: str
    rule: str
    suggestion: str


@dataclass(frozen=True)
class ActionPolicy:
    # ("fields", "row" or "totals", name) for each value of the question a condition
    # reads.
    reads: frozenset[tuple[str, str]] = frozenset()
    faults: tuple[PolicyFault, ...] = ()
    # Each comparison that takes an assigned number as the least somebody may.
    minimums: tuple[str, ...] = ()
    # Each column of the row that a condition compares with fixed text, and the text.
    texts: frozenset[tuple[str, str]] = frozenset()
    # Whether a rule still says the sentence it was written with.
    unfinished: bool = False
    # Whether a condition tells an assistant apart, which no press is yet.
    names_assistant: bool = False
    # The names a condition reads under R.attr and under P.attr, for a caller
    # that tells Cerbos less than an action's press does (project/app_files.py).
    resource_reads: frozenset[str] = frozenset()
    person_reads: frozenset[str] = frozenset()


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


def _camel(value: Any) -> Any:
    if isinstance(value, list):
        return [_camel(each) for each in value]
    if not isinstance(value, dict):
        return value
    named = {
        re.sub(r"_(\w)", lambda found: found[1].upper(), str(key)): _camel(each)
        for key, each in value.items()
    }
    if len(named) != len(value):
        raise yaml.YAMLError("a key written in two spellings")
    return named


def _policy(path: Path) -> dict[Any, Any] | None:
    """A policy with its keys as Cerbos's JSON names them, since a protobuf field may
    be written resource_policy too. None where it cannot be read."""
    try:
        document = _parsed(path.read_text())
    except (yaml.YAMLError, UnicodeDecodeError, OSError):
        return None
    return document if isinstance(document, dict) else None


@functools.lru_cache(maxsize=1024)
def _parsed(text: str) -> Any:
    """Kept by what the file says: each action's policy is read beside every other, so
    50 actions would parse 50 files 50 times. Whoever reads it changes nothing in it."""
    return _camel(parse_policy(text))


def _may_match(pattern: Any, name: str) -> bool:
    """Whether a pattern of a policy can match the name. A class, a set of choices
    or an escape is taken to match, so a doubt refuses."""
    if not isinstance(pattern, str):
        return True
    fixed = re.split(r"[*?\[\]{}\\]", pattern, maxsplit=1)[0]
    if not name.startswith(fixed):
        return False
    if re.search(r"[\[\]{}\\]", pattern):
        return True
    glob = re.escape(pattern).replace(r"\*", ".*").replace(r"\?", ".")
    return re.fullmatch(glob, name) is not None


def _imported(root: Path, policy: dict[Any, Any]) -> list[Any]:
    """What a policy imports, where a condition may read the question too."""
    shared = {
        (kind, _mapping(block).get("name")): _mapping(block)
        for path in policy_files(root / POLICIES)
        for kind, block in (_policy(path) or {}).items()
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


def _without_text(expression: str) -> str:
    """An expression without its comments and what its strings say."""
    return _TEXT.sub(
        lambda found: " " if found[0].startswith("//") else '""', expression
    )


def _close_dots(code: str) -> str:
    return re.sub(r"\s*\.\s*", ".", code)


def _joined(code: str) -> Iterator[str]:
    """What && and || join, also inside brackets that hold a whole side."""
    code = code.strip()
    depth = start = 0
    closed = None
    parts: list[str] = []
    for found in re.finditer(r"[(\[{]|[)\]}]|&&|\|\|", code):
        if found[0] in "([{":
            depth += 1
        elif found[0] in ")]}":
            depth -= 1
            if depth == 0 and closed is None:
                closed = found.end()
        elif depth == 0:
            parts.append(code[start : found.start()])
            start = found.end()
    if parts:
        for part in [*parts, code[start:]]:
            yield from _joined(part)
    elif code.startswith("(") and closed == len(code):
        yield from _joined(code[1:-1])
    else:
        yield code


def _matched(match: Any, holds: bool) -> Iterator[tuple[str, bool]]:
    """Each expression of a condition, and whether a yes needs it to hold."""
    block = _mapping(match)
    if isinstance(expression := block.get("expr"), str):
        yield expression, holds
    for key in ("all", "any", "none"):
        for each in _items(_mapping(block.get(key)).get("of")):
            yield from _matched(each, holds != (key == "none"))


def _minimums(policy: dict[Any, Any]) -> Iterator[str]:
    """The comparisons in the conditions of a policy's own rules by which a typed
    value or a column must be at least an assigned number. Only a plain comparison
    is read, alone or joined by && and ||: any other form could turn it round."""
    for rule in map(_mapping, _items(policy.get("rules"))):
        if (effect := rule.get("effect")) not in (ALLOW, DENY):
            continue
        match = _mapping(rule.get("condition")).get("match")
        for expression, holds in _matched(match, effect == ALLOW):
            if any(found["other"] for found in _TOKEN.finditer(expression)):
                continue
            code = _close_dots(_without_text(expression))
            if "?" in code:
                continue
            for part in _joined(code):
                if found := _ASKED_FIRST.fullmatch(part):
                    sign, held = found.groups()
                elif found := _HELD_FIRST.fullmatch(part):
                    held, sign = found.groups()
                    sign = "<" if sign == ">" else ">"
                else:
                    continue
                if held not in CORE_ATTRIBUTES and (sign == ">") == holds:
                    yield part


def _texts(expressions: Iterable[str]) -> Iterator[tuple[str, str]]:
    """Each column of the row beside each text that ==, != or in compares it with."""
    for expression in expressions:
        if any(found["other"] for found in _TOKEN.finditer(expression)):
            continue  # A fault of its own, and nothing here can be told apart.
        said: list[str] = []

        def numbered(found: re.Match[str], said: list[str] = said) -> str:
            if found[0].startswith("//"):
                return " "
            said.append(found[0])
            return f'"{len(said) - 1}"'

        code = _close_dots(_TEXT.sub(numbered, expression))
        code = _BRACKETED.sub(lambda found: f" {found[1]} ", code)
        pairs = [(each[1], each[2]) for each in _COLUMN_FIRST.finditer(code)]
        pairs += [(each[2], each[1]) for each in _SAID_FIRST.finditer(code)]
        pairs += [
            (each[1], text)
            for each in _LISTED.finditer(code)
            for text in re.findall(_SAID, each[2])
        ]
        for column, text in pairs:
            try:
                yield column, str(ast.literal_eval(said[int(text)]))
            except (SyntaxError, ValueError):
                continue  # An escape that only CEL has.


def _reads(expressions: Iterable[str]) -> tuple[set[tuple[str, str]], list[str]]:
    """The values of the question the conditions read, and each read that names
    none of them: the request, the resource, its attributes, all of fields, row or
    totals, or the person or their attributes whole or by index. A form that could
    hide a read from this is one of those too."""
    reads: set[tuple[str, str]] = set()
    unnamed: list[str] = []
    for expression in expressions:
        other = [found[0] for found in _TOKEN.finditer(expression) if found["other"]]
        if other:
            unnamed.append(other[0])
            continue
        spaced = _without_text(expression)
        unnamed += [found[0].strip() for found in _LEADING_DOT.finditer(spaced)]
        code = _close_dots(spaced)
        unnamed += [found[0] for found in _WHOLE_REQUEST.finditer(code)]
        for found in _PERSON.finditer(code):
            if found[1] in ("", ".attr"):
                unnamed.append(found[0])
        for found in _RESOURCE.finditer(code):
            parts = found[1].split(".")[1:]
            if parts[:1] not in ([], ["attr"]):
                continue  # R.id and R.kind say nothing of what was typed or the row.
            if len(parts) > 1 and parts[1] not in ("fields", "row", "totals"):
                continue
            if len(parts) < 3:
                unnamed.append(found[0])
            else:
                reads.add((parts[1], parts[2]))
    return reads, unnamed


def _attributes(expressions: list[str]) -> tuple[frozenset[str], frozenset[str]]:
    """The names read under R.attr and under P.attr."""
    codes = [_close_dots(_without_text(each)) for each in expressions]
    resource = {
        parts[1]
        for code in codes
        for found in _RESOURCE.finditer(code)
        if len(parts := found[1].split(".")[1:]) > 1 and parts[0] == "attr"
    }
    person = {
        found[1]
        for code in codes
        for found in _PRINCIPAL.finditer(code)
        if found[1] is not None
    }
    return frozenset(resource), frozenset(person)


_DOOR = re.compile(r"\.\s*(?:via|asked_via|principal_kind)\b")
_ASSISTANT = re.compile(r"""(["'])assistant\1""")


def _names_assistant(expressions: list[str]) -> bool:
    """Whether the conditions read the door or the kind and name the assistant.
    Taken together, since a variable may hold the one the condition compares."""
    return any(map(_DOOR.search, expressions)) and any(
        map(_ASSISTANT.search, expressions)
    )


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
    document = _policy(path) or {}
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
    for key, holder in (("resourcePolicy.scope", policy), ("disabled", document)):
        if (given := holder.get(key.rsplit(".", 1)[-1])) is not None:
            fault(
                key,
                given,
                "The policy of an action has no scope and is not disabled, since the "
                "api asks it without a scope and mb check takes it to answer",
                f"Remove {key.rsplit('.', 1)[-1]}.",
            )
    unfinished = False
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
        if "everyone" in _items(rule.get("roles")):
            fault(
                "resourcePolicy.rules.roles",
                "everyone",
                "everyone is a word of roles: in the action and no role, so a rule for "
                "it lets nobody in",
                'Write roles: ["*"] for whoever may run the action.',
            )
        for said in cel_expressions(rule.get("output"), True):
            unfinished = unfinished or PLACEHOLDER in said
            if not _LITERAL.fullmatch(said):
                fault(
                    "resourcePolicy.rules.output",
                    said,
                    "A rule's output is a fixed sentence, since a built one could "
                    "tell what the person may not see",
                    "Write the sentence as a CEL string, such as "
                    """'"Over 1,000 needs a team lead."'.""",
                )
    expressions = [
        *cel_expressions(document),
        *cel_expressions(_imported(root, policy), True),
    ]
    reads, unnamed = _reads(expressions)
    for read in unnamed:
        fault(
            "condition",
            read,
            "A condition names each value it reads, so mb check can hold it to "
            "decide_on",
            "Write R.attr.fields.<field>, R.attr.row.<column>, "
            "R.attr.totals.<total> or P.attr.<name>, not the whole request, resource "
            "or person, not an index and no dot in front. Write text in plain quotes, "
            "not as a raw or triple-quoted string.",
        )
    return ActionPolicy(
        frozenset(reads),
        tuple(faults),
        tuple(_minimums(policy)),
        frozenset(_texts(expressions)),
        unfinished,
        _names_assistant(expressions),
        *_attributes(expressions),
    )


def everyone_fault(name: str, action: Mapping[str, Any]) -> PolicyFault | None:
    """Why an action may not say `roles: everyone`, as the api starts on none."""
    if not for_everyone(action):
        return None
    if "records" in action["target"]:
        return PolicyFault(
            "roles",
            EVERYONE,
            "roles: everyone is for an action on a connection. The roles of an "
            "action on a record also say who may write that record type",
            "List the roles that may write it.",
        )
    if "policy" not in action:
        return PolicyFault(
            "roles",
            EVERYONE,
            "roles: everyone leaves the whole decision to the action's own policy, "
            "and this action has none, so any signed-in person could run it",
            f"Run mb access policies new {name} and say policy: {name}, or "
            "list the roles that may run it.",
        )
    return None


def _asks(match: dict[Any, Any]) -> set[str]:
    """Each thing a condition needs to hold, spelled one way. An `or` stays whole."""
    each = [match, *map(_mapping, _items(_mapping(match.get("all")).get("of")))]
    asked = [re.sub(r"\s+", "", str(one["expr"])) for one in each if "expr" in one]
    return {
        part.replace("'", '"')
        for one in asked
        for part in ([one] if "||" in one else one.split("&&"))
    }


def everyone_may_run(root: Path) -> bool:
    """Whether the policy all actions share lets a person run an action that says
    `roles: everyone`. A rule that asks it in other words is not known here."""
    folder = root / POLICIES
    wanted = {each.replace(" ", "") for each in EVERYONE_RULE}
    for path in policy_files(folder) if folder.is_dir() else []:
        policy = _mapping((_policy(path) or {}).get("resourcePolicy"))
        if policy.get("resource") != "action" or policy.get("version") != "default":
            continue
        for rule in map(_mapping, _items(policy.get("rules"))):
            match = _mapping(_mapping(rule.get("condition")).get("match"))
            if (
                rule.get("effect") == ALLOW
                and "run" in _items(rule.get("actions"))
                and "*" in _items(rule.get("roles"))
                and wanted <= _asks(match)
            ):
                return True
    return False


@dataclass(frozen=True)
class NamedRule:
    """A rule Cerbos can name in its answer: one with a `name` and an `output`."""

    name: str
    # The sentence it gives where its condition is not met, None without one.
    unmet: str | None


def named_rules(path: Path) -> list[NamedRule]:
    policy = _mapping((_policy(path) or {}).get("resourcePolicy"))
    found = []
    for rule in map(_mapping, _items(policy.get("rules"))):
        if not isinstance(rule.get("name"), str) or "output" not in rule:
            continue
        when = _mapping(_mapping(rule["output"]).get("when"))
        unmet = when.get("conditionNotMet")
        if isinstance(unmet, str) and _LITERAL.fullmatch(unmet):
            # A quoted CEL sentence is a quoted Python one.
            unmet = str(ast.literal_eval(unmet.strip()))
        found.append(NamedRule(rule["name"], unmet))
    return found


def _asked_of(root: Path, path: Path, roles: Iterable[str]) -> list[str]:
    """The expressions of the rules for these roles. A rule for other roles alone is
    never evaluated."""
    held = set(roles)
    policy = _mapping((_policy(path) or {}).get("resourcePolicy"))
    rules = [
        rule
        for rule in map(_mapping, _items(policy.get("rules")))
        if _items(rule.get("derivedRoles"))
        or any(
            str(each) in held or "*" in str(each) for each in _items(rule.get("roles"))
        )
    ]
    policy = {**policy, "rules": rules}
    return [
        *cel_expressions({"resourcePolicy": policy}),
        *cel_expressions(_imported(root, policy), True),
    ]


def values_read(root: Path, path: Path, roles: Iterable[str]) -> set[tuple[str, str]]:
    """What the rules for these roles read: ("fields", "row", "totals" or "assigned",
    name), and ("person", "id"). A value only a rule for other roles reads is not one
    the answer waits for."""
    expressions = _asked_of(root, path, roles)
    found, _ = _reads(expressions)
    for expression in expressions:
        for each in _PRINCIPAL.finditer(_close_dots(_without_text(expression))):
            found.add(("person", "id") if each[1] is None else ("assigned", each[1]))
    return found


def _read_as(
    root: Path, path: Path, roles: Iterable[str], *ways: re.Pattern[str]
) -> list[set[str]]:
    """The assigned values the rules for these roles read in each of these ways."""
    asked = [_close_dots(_without_text(each)) for each in _asked_of(root, path, roles)]
    return [
        {
            name
            for expression in asked
            for found in way.finditer(expression)
            for name in found.groups()
            if name
        }
        for way in ways
    ]


def read_as_lists_only(root: Path, path: Path, roles: Iterable[str]) -> set[str]:
    """The assigned values these rules read as a list and compare by no order, so a
    number is never one of them."""
    listed, ordered = _read_as(root, path, roles, _AS_LIST, _ORDERED)
    return listed - ordered


def refusal_proves(
    root: Path, path: Path, person: Mapping[str, Any], test: Mapping[str, Any]
) -> bool:
    """Whether a test refused by the policy says something of its rule. Cerbos also
    refuses, whatever the rule says, where a value the rule reads is not there, is a
    list the rule compares by order, is no list where the rule reads one, or is empty
    where the rule indexes it."""
    if _mapping(test.get("expect")).get("by") != "policy" or test.get("missing"):
        return False
    held = _mapping(person.get("assigned"))
    roles = [str(each) for each in _items(person.get("roles"))]
    # The api sends no address of a service account.
    email = None if person.get("kind") == "service_account" else person.get("email")
    ordered, listed, indexed = _read_as(root, path, roles, _ORDERED, _AS_LIST, _INDEXED)
    for kind, name in values_read(root, path, roles):
        if kind != "assigned" or name in CORE_ATTRIBUTES - {"email"}:
            continue
        value = email if name == "email" else held.get(name)
        if (
            value is None
            or (name in ordered and isinstance(value, list))
            or (name in listed and not isinstance(value, list))
            or (name in indexed and value == [])
        ):
            return False
    return True


def other_answers(root: Path) -> list[tuple[Path, PolicyFault]]:
    """What elsewhere in access/policies/ could answer `submit` of an action, where
    the reader above does not look. Cerbos asks a principal's policy before any
    other, so one could allow what the action's own policy refuses."""
    folder = root / POLICIES
    if not folder.is_dir():
        return []
    own = set(action_policy_files(root))
    found: list[tuple[Path, PolicyFault]] = []
    for path in policy_files(folder):
        # Cerbos keeps JSON schemas in this folder and compiles none of them.
        if path in own or path.relative_to(folder).parts[0] == "_schemas":
            continue

        def fault(
            field: str, value: object, suggestion: str, path: Path = path
        ) -> None:
            rule = (
                f"Only {FOLDER}/<policy>.yaml answers submit of an action, so that "
                "mb check reads every rule that decides it"
            )
            found.append((path, PolicyFault(field, str(value), rule, suggestion)))

        document = _policy(path)
        if document is None:
            fault("file", "unreadable", "Write it as one YAML or JSON document.")
            continue
        for kind, listed in (
            ("principalPolicy", "actions"),
            ("rolePolicy", "allowActions"),
        ):
            for rule in map(
                _mapping, _items(_mapping(document.get(kind)).get("rules"))
            ):
                asked = [
                    each.get("action") if isinstance(each, dict) else each
                    for each in _items(rule.get(listed))
                ]
                if _may_match(rule.get("resource"), "action") and any(
                    _may_match(each, "submit") for each in asked
                ):
                    fault(
                        f"{kind}.rules",
                        rule.get("resource"),
                        "Name the resources and actions the rule is for, without "
                        "submit of action.",
                    )
        policy = _mapping(document.get("resourcePolicy"))
        if not policy or not _may_match(policy.get("resource"), "action"):
            continue
        if policy.get("version") != "default":
            fault(
                "resourcePolicy.version",
                policy.get("version", "missing"),
                f"Move it to {FOLDER}/<version>.yaml, or set version: default.",
            )
        for rule in map(_mapping, _items(policy.get("rules"))):
            if any(_may_match(each, "submit") for each in _items(rule.get("actions"))):
                fault(
                    "resourcePolicy.rules.actions",
                    _items(rule.get("actions")),
                    "Write actions: [run]. A rule on submit goes in the action's own "
                    "policy.",
                )
    return found


def _named(path: Path, key: str) -> dict[Any, Any]:
    """The fixtures Cerbos reads from testdata/ beside a suite."""
    found: dict[Any, Any] = {}
    for suffix in (".yaml", ".yml", ".json"):
        found |= _mapping(_load(path / f"testdata/{key}{suffix}").get(key))
    return found


def written_answers(
    root: Path, action: str, policy: Path, *, refused_person: bool = False
) -> set[str]:
    """The answers to submit that the action's own tests expect of its policy, in
    tests/actions/<action>.yml. `refused_person` is as for `tested_answers`."""
    path = root / "tests/actions" / f"{action}.yml"
    try:
        tests = _items(load_policy(path)) if path.is_file() else []
    except (yaml.YAMLError, UnicodeDecodeError, OSError):
        return set()
    people = _load(root / "tests/people.yml")
    found: set[str] = set()
    for test in map(_mapping, tests):
        if "who" not in test:
            continue
        expect = _mapping(test.get("expect"))
        if expect.get("outcome") != "refused":
            found.add(ALLOW)
            continue
        person = _mapping(people.get(str(test["who"])))
        if refused_person and person.get("kind") == "service_account":
            continue
        if policy.is_file() and refusal_proves(root, policy, person, test):
            found.add(DENY)
    return found


def tested_answers(
    root: Path, policy: str, *, refused_person: bool = False
) -> set[str]:
    """The answers to submit that a test in access/tests expects of this policy. With
    `refused_person` a refusal counts only of a person: an action for everyone refuses
    a service account whatever its policy says, so that proves nothing of the rule."""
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
        principals = _named(path.parent, "principals")
        principals |= _mapping(suite.get("principals"))
        people = {
            str(alias)
            for alias, each in principals.items()
            if _mapping(_mapping(each).get("attr")).get("principal_kind") == "person"
        }

        def named_in(
            block: dict[Any, Any], kind: str, suite: dict[Any, Any] = suite
        ) -> set[str]:
            """The principals or resources a test names, one by one or by group."""
            groups = _mapping(suite.get(f"{kind}Groups"))
            return {
                *([str(block[kind])] if kind in block else []),
                *map(str, _items(block.get(f"{kind}s"))),
                *(
                    str(each)
                    for name in _items(block.get(f"{kind}Groups"))
                    for each in _items(_mapping(groups.get(name)).get(f"{kind}s"))
                ),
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
            used = ours & named_in(asked, "resource")
            asking = people & named_in(asked, "principal")
            for expected in map(_mapping, _items(test.get("expected"))):
                if not used & named_in(expected, "resource"):
                    continue
                answer = str(_mapping(expected.get("actions")).get("submit"))
                if (
                    refused_person
                    and answer == DENY
                    and not asking & named_in(expected, "principal")
                ):
                    continue
                found.add(answer)
    return found
