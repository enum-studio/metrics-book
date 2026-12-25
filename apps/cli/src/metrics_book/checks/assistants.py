"""Refuse a project whose ceiling on assistants would not do what it says.

The api asks Cerbos a second question for a person's assistant, of the resource
`assistant` (docs/specs/2026-12-23-what-an-assistant-may-do.md). Without a policy for
it the answer is no and every assistant is cut off, so a project needs one. A rule
that withholds a metric by its name, trusts a client nobody registered, denies to a
role it lists, or is about something the api never asks, looks as if it protects
something and does not. Whether the policy
compiles and what it answers is
`cerbos_compile`'s to say, with the project's own tests.

It also reads the level each action and each read of an app gives an assistant, and the
tools those make (project/assistant_tools.py).
"""

import argparse
import json
import re
import sys
from collections.abc import Collection, Iterable, Iterator
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any, NamedTuple

import yaml

from metrics_book.checks.files import project_root
from metrics_book.checks.policy_tags import tagged_fields
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.apps import FILE as APPS
from metrics_book.project.assistant_tools import assistant_tools, tool_problems
from metrics_book.project.policy_reads import (
    POLICIES,
    cel_expressions,
    decides_by_default,
    load_policy,
    policy_files,
)
from metrics_book.project.policy_tags import dbt_columns
from metrics_book.project.writes import read_writes
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.tagged_fields import TaggedFields
from metrics_book.semantic_rules.terms import Document, read_document

KIND = "assistant"
SHIPPED = f"{POLICIES}/{KIND}.yaml"
LEVELS = frozenset({"look", "ask"})
LOOK, ASK = frozenset({"look"}), frozenset({"ask"})
# The kinds the api asks about, and which of the two questions it can ask of each, as
# LEVELS of apps/api/src/access/assistant-ceiling.ts has them.
KINDS: dict[str, frozenset[str]] = {
    "action": LEVELS,
    "admin": LEVELS,
    "app": LOOK,
    "app_permission": LEVELS,
    "app_service": LEVELS,
    "ask_in_search": ASK,
    "dataset": LOOK,
    "metric": ASK,
    "ops": LEVELS,
    "page": LOOK,
    "policy_tag": LOOK,
    "record_type": LEVELS,
    "report": LOOK,
    "secret": LOOK,
    "sync": LEVELS,
    "team_alert": LEVELS,
}

_TEXT = r"""(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')"""
_LITERAL = re.compile(_TEXT)


def _attribute(name: str) -> str:
    return (
        rf"""(?<![\w.])(?:R|request\.resource)\.attr(?:\.{name}|\[["']{name}["']\])"""
        r"(?!\w)"
    )


_ID = re.compile(r"(?<![\w.])(?:R|request\.resource)\.id(?!\w)")
_NAME = re.compile(rf"{_attribute('name')}|{_ID.pattern}")
_KIND = _attribute("kind")
# What the kind is compared with, where that is written out.
_KIND_COMPARED = re.compile(
    rf"{_KIND}\s*[!=]=\s*({_TEXT})|({_TEXT})\s*[!=]=\s*{_KIND}"
    rf"|{_KIND}\s+in\s*\[((?:\s*{_TEXT}\s*,?)*)\s*\]"
)
_CLIENT = _attribute("client")
_READS_CLIENT = re.compile(_CLIENT)
# A client compared with names written out. Anything done to either side is no such
# comparison, so it stays behind and is refused.
_COMPARED = re.compile(
    rf"{_CLIENT}\s*[!=]=\s*({_TEXT})(?!\s*[.+\[])"
    rf"|(?<![+.])\s*({_TEXT})\s*[!=]=\s*{_CLIENT}(?!\s*[.+\[(])"
    rf"|{_CLIENT}\s+in\s*\[((?:\s*{_TEXT}\s*,?)*)\s*\]"
)
_KIND_READ = re.compile(_KIND)
_READS_ACTION = re.compile(_attribute("action"))
_READS_NAME = re.compile(_attribute("name"))
_SHARED = re.compile(r"(?<![\w.])(?:V|C|variables|constants)\.")
# A rule that says which kinds it is not about.
_KIND_NEGATED = re.compile(
    rf"""{_attribute("kind")}\s*!=|!=\s*{_attribute("kind")}|!\s*\("""
)

Finding = dict[str, object]


class Policy(NamedTuple):
    """A policy file about assistants, with the rules it holds."""

    document: Document
    policy: dict[Any, Any]

    def rules(self) -> Iterator[tuple[int, dict[Any, Any]]]:
        rules = self.policy.get("rules")
        for index, rule in enumerate(rules if isinstance(rules, list) else []):
            if isinstance(rule, dict):
                yield index, rule

    def finding(
        self,
        where: Collection[str | int],
        code: str,
        value: object,
        rule: str,
        suggestion: str,
        **more: str,
    ) -> Finding:
        place = ("resourcePolicy", *where)
        return {
            "file": str(self.document.path),
            "line": self.document.problem(place, rule).line,
            "what": rule,
            "code": code,
            "field": ".".join(map(str, place)),
            "value": value,
            "rule": rule,
            "suggestion": suggestion,
            **more,
        }


def _policies(root: Path) -> Iterator[Policy]:
    """The policies about assistants, in a file of any name. One that does not read
    is cerbos_compile's to report."""
    folder = root / POLICIES
    for path in policy_files(folder) if folder.is_dir() else []:
        try:
            loaded = load_policy(path)
            policy = loaded.get("resourcePolicy") if isinstance(loaded, dict) else None
            if isinstance(policy, dict) and policy.get("resource") == KIND:
                yield Policy(read_document(path, path.read_text()), policy)
        except (yaml.YAMLError, UnicodeDecodeError, OSError):
            continue


def _texts(expression: str) -> list[str]:
    return [found[1:-1] for found in _LITERAL.findall(expression)]


def _levels(rule: dict[Any, Any]) -> frozenset[str]:
    """Which of the two questions a rule is about."""
    actions = rule.get("actions")
    patterns = [str(each) for each in actions] if isinstance(actions, list) else []
    return frozenset(
        level for level in LEVELS if any(fnmatchcase(level, each) for each in patterns)
    )


def _covers(wide: dict[Any, Any], rule: dict[Any, Any]) -> bool:
    """Whether whatever rule allows, wide allows for everybody already."""
    roles = wide.get("roles")
    return (
        wide.get("effect") == rule.get("effect") == "EFFECT_ALLOW"
        and not wide.get("condition")
        and isinstance(roles, list)
        and "*" in roles
        and _levels(wide) >= _levels(rule)
    )


def _allows_without_effect(policy: Policy) -> Iterator[Finding]:
    rules = list(policy.rules())
    for index, rule in rules:
        # Of two rules that are the same, the second is the one too many.
        if not any(
            other != index
            and _covers(wide, rule)
            and (other < index or not _covers(rule, wide))
            for other, wide in rules
        ):
            continue
        yield policy.finding(
            ("rules", index, "effect"),
            codes.ASSISTANTS_ALLOW_WITHOUT_EFFECT,
            "EFFECT_ALLOW",
            "This rule allows what another rule of the policy allows everybody "
            "already, so it changes nothing. It narrows no assistant either",
            "Remove it. To take something away from assistants, write the rule with "
            "EFFECT_DENY and say in its condition what is withheld",
            severity="warning",
        )


def _declared_apps(root: Path) -> frozenset[str]:
    try:
        document = parse_yaml(APPS, (root / APPS).read_text(newline=""))
    except (ProjectError, OSError, UnicodeDecodeError):
        return frozenset()
    apps = document.get("apps") if isinstance(document, dict) else None
    return frozenset(
        str(app["name"])
        for app in (apps if isinstance(apps, list) else [])
        if isinstance(app, dict) and "name" in app
    )


def _expressions(policy: Policy) -> Iterator[tuple[tuple[str | int, ...], str]]:
    """Every condition of the policy, and where it stands."""
    for index, rule in policy.rules():
        for each in cel_expressions({"condition": rule.get("condition")}):
            yield ("rules", index, "condition"), each
    for each in cel_expressions({"variables": policy.policy.get("variables")}):
        yield ("variables",), each


def _clients_unproven(policy: Policy, apps: frozenset[str]) -> Iterator[Finding]:
    for where, expression in _expressions(policy):
        names = [
            name
            for found in _COMPARED.finditer(expression)
            for part in found.groups()
            for name in _texts(part or "")
        ]
        unknown = sorted({name for name in names if name} - apps)
        if _READS_CLIENT.search(_COMPARED.sub("", expression)):
            unknown.append(expression)
        for value in unknown:
            yield policy.finding(
                where,
                codes.ASSISTANTS_CLIENT_UNPROVEN,
                value,
                "A rule about a client names an app of access/apps.yml, written out. "
                "Any other client chooses its own name, so a rule on it proves "
                'nothing, and it is asked about with client ""',
                "Compare R.attr.client with "
                + (" or ".join(f'"{app}"' for app in sorted(apps)) or "a declared app")
                + ", or declare the client in access/apps.yml. To hold every other "
                'client, compare it with ""',
            )


def _keys(value: object) -> list[str]:
    """Every key of a condition, at any depth."""
    if isinstance(value, list):
        return [key for each in value for key in _keys(each)]
    if not isinstance(value, dict):
        return []
    return [*map(str, value), *_keys(list(value.values()))]


def _derived_roles(root: Path) -> dict[str, dict[Any, Any]]:
    """Each derived role the project defines, by name."""
    folder = root / POLICIES
    found: dict[str, dict[Any, Any]] = {}
    for path in policy_files(folder) if folder.is_dir() else []:
        try:
            loaded = load_policy(path)
        except (yaml.YAMLError, UnicodeDecodeError, OSError):
            continue
        derived = loaded.get("derivedRoles") if isinstance(loaded, dict) else None
        definitions = derived.get("definitions") if isinstance(derived, dict) else None
        for each in definitions if isinstance(definitions, list) else []:
            if isinstance(each, dict):
                found[str(each.get("name"))] = each
    return found


def _listed(value: object) -> list[str]:
    return [str(each) for each in value] if isinstance(value, list) else []


def _any_of(roles: Collection[str]) -> str:
    return " || ".join(f"{json.dumps(role)} in P.roles" for role in roles)


def _rewritten(rule: dict[Any, Any], derived: dict[str, dict[Any, Any]]) -> str:
    """The rule with the same meaning for a person with several roles, as YAML."""
    condition = rule.get("condition")
    match = condition.get("match") if isinstance(condition, dict) else None
    named = _listed(rule.get("roles"))
    holders: list[dict[Any, Any]] = []
    if "*" not in named:
        if named:
            holders.append({"expr": _any_of(named)})
        for name in _listed(rule.get("derivedRoles")):
            definition = derived.get(name, {})
            parents = _listed(definition.get("parentRoles"))
            own = definition.get("condition")
            parts: list[dict[Any, Any]] = []
            if "*" not in parents:
                parts.append(
                    {"expr": _any_of(parents)}
                    if parents
                    else {"expr": f"<who holds {name}> in P.roles"}
                )
            if isinstance(own, dict) and "match" in own:
                parts.append(own["match"])
            if parts:
                holders.append(parts[0] if len(parts) == 1 else {"all": {"of": parts}})
            else:
                holders.append({"expr": "true"})
    matches = (
        [holders[0] if len(holders) == 1 else {"any": {"of": holders}}]
        if holders
        else []
    )
    if match is not None:
        matches.append(match)
    written = {
        key: value
        for key, value in rule.items()
        if key not in ("roles", "derivedRoles", "condition")
    }
    written["roles"] = ["*"]
    if matches:
        written["condition"] = {
            "match": matches[0] if len(matches) == 1 else {"all": {"of": matches}}
        }
    return json.dumps(written, default=str)


def _denies_by_role(policy: Policy, root: Path) -> Iterator[Finding]:
    derived: dict[str, dict[Any, Any]] | None = None
    for index, rule in policy.rules():
        if rule.get("effect") != "EFFECT_DENY" or (
            rule.get("roles") == ["*"] and "derivedRoles" not in rule
        ):
            continue
        derived = _derived_roles(root) if derived is None else derived
        where = "derivedRoles" if "derivedRoles" in rule else "roles"
        yield policy.finding(
            ("rules", index, where),
            codes.ASSISTANTS_DENY_BY_ROLE,
            ", ".join(_listed(rule.get(where))),
            "A rule that denies says roles: ['*'] and names the role in its "
            "condition. Cerbos decides each role of a person by itself and takes "
            "the first that allows, so a deny for a named role does nothing for "
            "somebody who holds a second one",
            f"Write the rule as: {_rewritten(rule, derived)}",
        )


def _app_actions(root: Path) -> frozenset[str]:
    """The actions on an app's operation, which no question calls by their name but
    in R.attr.action."""
    try:
        return frozenset(
            each.name
            for each in read_writes(root, "actions")
            if isinstance(target := each.document.get("target"), dict)
            and "app" in target
        )
    except (ProjectError, OSError, yaml.YAMLError):
        # The checks of those files report them.
        return frozenset()


def _never_asked(policy: Policy, pressed: frozenset[str]) -> Iterator[Finding]:
    """A deny about something no question says, so that it stops nothing."""
    shared = cel_expressions({"variables": policy.policy.get("variables")})
    for index, rule in policy.rules():
        if rule.get("effect") != "EFFECT_DENY":
            continue
        expressions = cel_expressions({"condition": rule.get("condition")})
        if any(map(_SHARED.search, expressions)):
            expressions += shared
        text = "\n".join(expressions)
        kinds = {
            kind
            for found in _KIND_COMPARED.finditer(text)
            for part in found.groups()
            for kind in _texts(part or "")
        }
        where = ("rules", index, "condition")
        if "action" in kinds and "app_permission" not in kinds:
            yield policy.finding(
                where,
                codes.ASSISTANTS_NEVER_ASKED,
                "action",
                "An action on an app's operation is asked about as the app_permission "
                "it takes, so a rule on the kind action lets it through",
                'Write R.attr.action == "<name>" for one action, or R.attr.action != '
                '"" for all of them. It holds on every question of an action, '
                "whatever it is on",
            )
        if _KIND_READ.search(_KIND_COMPARED.sub("", text)):
            yield policy.finding(
                where,
                codes.ASSISTANTS_NEVER_ASKED,
                "R.attr.kind",
                "A rule compares the kind with names written out. In any other form "
                "nobody can tell whether the api asks about it",
                'Write R.attr.kind == "<kind>" or R.attr.kind in ["<kind>", ...]',
            )
        # One about other kinds means what has that name there.
        if (
            _READS_NAME.search(text)
            and not _READS_ACTION.search(text)
            and (not kinds or kinds & {"action", "app_permission"})
        ):
            for name in sorted(pressed & set(_texts(text))):
                yield policy.finding(
                    where,
                    codes.ASSISTANTS_NEVER_ASKED,
                    name,
                    "An action on an app's operation is asked about by the name of the "
                    "permission it takes, so a rule on its own name stops nothing",
                    f'Write R.attr.action == "{name}"',
                )
        known = [KINDS[kind] for kind in kinds if kind in KINDS]
        # A look at a metric is _metrics_by_name's to refuse, with what to write.
        if known and "metric" not in kinds and not _KIND_NEGATED.search(text):
            levels = _levels(rule)
            if levels.isdisjoint(frozenset().union(*known)):
                asked = "look" if levels == ASK else "ask"
                yield policy.finding(
                    where,
                    codes.ASSISTANTS_NEVER_ASKED,
                    ", ".join(sorted(levels)),
                    f"The api asks only `{asked}` of "
                    + ", ".join(sorted(kinds & KINDS.keys()))
                    + ", so the rule stops nothing",
                    'For everything of one app write R.attr.app == "<app>"'
                    if "app" in kinds
                    else f"Write actions: [{asked}]",
                )
        for kind in sorted(kinds - KINDS.keys()):
            yield policy.finding(
                where,
                codes.ASSISTANTS_NEVER_ASKED,
                kind,
                "The api asks about no such kind, so the rule stops nothing",
                "Name one of " + ", ".join(sorted(KINDS)),
            )
        if _ID.search(text):
            yield policy.finding(
                where,
                codes.ASSISTANTS_NEVER_ASKED,
                "R.id",
                "The id of a question also says which action it is for, so a rule on "
                "it misses some",
                "Compare R.attr.kind, R.attr.name and R.attr.action instead",
            )


def _columns(fields: TaggedFields, metric: str) -> list[str]:
    """The mart columns a metric takes its value from, or else any it reads."""
    dataset, _, name = metric.rpartition(".")
    reads = {
        read
        for field, block in fields.metrics(name)
        if dataset in ("", block.name)
        for read in fields.reads(field, block)
        if read.column
    }
    return sorted({r.column for r in reads if r.use == "value"}) or sorted(
        {r.column for r in reads}
    )


def _fields(root: Path) -> TaggedFields:
    try:
        return tagged_fields(
            (), dbt_columns(root)[0], read_repo(root / "semantic"), None
        )
    except (AmlReadError, ProjectError, OSError, yaml.YAMLError):
        # The checks of those files report them. The rule is refused all the same.
        return tagged_fields((), [], (), None)


def _metrics_by_name(root: Path, policy: Policy) -> Iterator[Finding]:
    shared = cel_expressions({"variables": policy.policy.get("variables")})
    fields: TaggedFields | None = None
    for index, rule in policy.rules():
        expressions = cel_expressions({"condition": rule.get("condition")})
        if any(map(_SHARED.search, expressions)):
            expressions += shared
        text = "\n".join(expressions)
        kinds = set(_texts(text)) & KINDS.keys()
        # A kind the rule excludes does not narrow it to that kind.
        negated = bool(_KIND_NEGATED.search(text)) or "'none'" in repr(
            _keys(rule.get("condition"))
        )
        # To keep an assistant from asking for a change to one metric is no withholding.
        if (
            "look" not in _levels(rule)
            or not _NAME.search(text)
            or (kinds and "metric" not in kinds and not negated)
        ):
            continue
        fields = fields or _fields(root)
        datasets = {block.name for block in fields.blocks}
        named = [
            each.removeprefix("metric:")
            for each in _texts(text)
            if each not in kinds and each not in datasets
        ]
        # Without a kind, a name counts when it is a metric's.
        metrics = [
            each for each in named if fields.metrics(each.rpartition(".")[2])
        ] or (named if kinds and not negated else [])
        for metric in dict.fromkeys(metrics):
            columns = _columns(fields, metric)
            yield policy.finding(
                ("rules", index, "condition"),
                codes.ASSISTANTS_METRIC_BY_NAME,
                metric,
                "A metric is withheld by the columns it is worked out from. A rule on "
                "its name stops nobody who can work it out from other metrics",
                "Give "
                + (", ".join(columns) or f"the columns {metric} reads")
                + " a policy tag (meta.policy_tags, declared in "
                "access/policy_tags.yml) and withhold the tag: "
                'R.attr.kind == "policy_tag" && R.attr.name == "<tag>"',
            )


def assistant_findings(root: Path) -> list[Finding]:
    policies = list(_policies(root))
    findings: list[Finding] = []
    if not any(decides_by_default(each.policy) for each in policies):
        rule = (
            "Cerbos decides what a person's assistant may do by the assistant policy, "
            "and without it refuses every connector and mb"
        )
        findings.append(
            {
                "file": str(root / SHIPPED),
                "line": 0,
                "what": rule,
                "code": codes.ASSISTANTS_POLICIES_OUTDATED,
                "field": "access.policies",
                "value": Path(SHIPPED).name,
                "rule": rule,
                "suggestion": f"Set version: default and no scope in {SHIPPED}"
                if (root / SHIPPED).is_file()
                else "Run mb upgrade, which adds it, or read "
                "mb access policies sync --dry-run and run it. As shipped it takes "
                "nothing from anybody",
            }
        )
    apps = _declared_apps(root)
    pressed = _app_actions(root)
    for policy in policies:
        findings += _denies_by_role(policy, root)
        findings += _never_asked(policy, pressed)
        findings += _metrics_by_name(root, policy)
        findings += _allows_without_effect(policy)
        findings += _clients_unproven(policy, apps)
    return findings + tool_problems(assistant_tools(root))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.checks.assistants", description=__doc__
    )
    parser.add_argument("paths", nargs="*", type=Path, default=[Path.cwd()])
    paths: Iterable[Path] = parser.parse_args(argv).paths
    homes = dict.fromkeys(
        home for path in paths if (home := project_root(path.absolute()))
    )
    findings = [finding for home in homes for finding in assistant_findings(home)]
    for finding in findings:
        print(json.dumps(finding))
    return int(any(finding.get("severity") != "warning" for finding in findings))


register(
    Check(
        "assistants",
        "access",
        words("{python} -m metrics_book.checks.assistants {files}"),
        lambda path: project_root(path) is not None,
        required=True,
    )
)

if __name__ == "__main__":
    sys.exit(main())
