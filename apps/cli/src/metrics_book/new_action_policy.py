"""Write an action's own policy and its test, for the maker to change into the rule.

Both pass `mb check` once an action names the policy. An action that names it already
decides what the policy reads, since `decide_on` and the policy list the same values;
each value it compares with is then a placeholder that lets little through. Without
one it reads none, and the rule lets in every person who passes `run`: it narrows
nothing yet, and the command says so. Until its sentence is written, `mb check` warns,
and refuses it for an action with `roles: everyone`, which nothing else narrows.
"""

import difflib
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result
from metrics_book.project import ProjectError, validate
from metrics_book.project.action_policies import FOLDER, PLACEHOLDER, TESTS
from metrics_book.project.action_questions import (
    EVERYONE,
    action_resource,
    for_everyone,
    roles_that_run,
    runs_by_permission,
)
from metrics_book.project.app_operations import app_documents, compiled_app_target
from metrics_book.project.writes import SCHEMAS, read_writes
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.upgrade.files import write_changes

# As `policy` in schemas/action.schema.json.
NAME = re.compile(r"(?!default$)[a-z][a-z0-9_]{0,62}(?<!_test)")


@dataclass(frozen=True)
class Condition:
    kind: str  # fields, row or totals
    name: str
    comparison: str
    allowed: str | float | bool
    refused: str | float | bool


def _condition(
    kind: str, name: str, type_: str | None, options: list[str]
) -> Condition:
    if type_ == "number":
        # At the limit and just past it.
        return Condition(kind, name, "<= 100.0", 100, 101)
    if type_ in ("bool", "truefalse"):
        return Condition(kind, name, "== true", True, False)
    if type_ == "date":
        return Condition(kind, name, '== "2026-01-31"', "2026-01-31", "2026-02-01")
    first = options[0] if options else "example"
    return Condition(kind, name, f"== {_json(first)}", first, "another")


def _conditions(root: Path, action: Mapping[str, Any]) -> list[Condition]:
    asked = action.get("decide_on", {})
    declared = {each["name"]: each for each in action["fields"]}
    found = [
        _condition("fields", name, field.get("type"), field.get("options", []))
        for name in asked.get("fields", [])
        for field in [declared.get(name, {})]
    ]
    if columns := asked.get("row", []):
        try:
            types = {
                f"{block.name}.{each.name}": each.type
                for block in read_repo(root / "semantic")
                for each in block.fields
                if each.kind == "dimension"
            }
        except AmlReadError as error:
            raise ProjectError(str(error)) from error
        found += [
            _condition("row", name.partition(".")[2], types.get(name), [])
            for name in columns
        ]
    found += [
        _condition("totals", name, "number", []) for name in asked.get("totals", [])
    ]
    return found


def _json(value: object) -> str:
    """A value as YAML and as CEL read it: neither joins the two halves in which JSON
    escapes a character such as an emoji."""
    return json.dumps(value, ensure_ascii=False)


def _expression(cel: str) -> str:
    """A CEL expression as one YAML string, whatever its text holds."""
    return "'" + cel.replace("'", "''") + "'"


def _roles(action: Mapping[str, Any]) -> list[str]:
    """Who a rule is for: any role where the action is for everyone."""
    return ["*"] if for_everyone(action) else roles_that_run(action)


def _policy(name: str, roles: list[str], conditions: list[Condition]) -> str:
    listed = ", ".join('"*"' if role == "*" else role for role in roles)
    match = (
        "".join(
            "              - expr: "
            + _expression(f"R.attr.{each.kind}.{each.name} {each.comparison}")
            + "\n"
            for each in conditions
        )
        or "              # Every person with the role: this narrows nothing yet.\n"
        "              - expr: 'P.attr.principal_kind == \"person\"'\n"
    )
    return f"""\
# Who may run an action that says `policy: {name}`, with which values and on which row.
# `roles` in the action decides who sees the button. This narrows it, and a missing
# value refuses. `mb help actions` lists what a condition may read. Change the
# conditions, the sentence and access/tests/{name}_test.yaml together.
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: {name}
  rules:
    - name: within_limits
      actions: [submit]
      effect: EFFECT_ALLOW
      roles: [{listed}]
      condition:
        match:
          all:
            of:
{match}\
      output:
        when:
          conditionNotMet: {_expression(_json(PLACEHOLDER))}
"""


def _test(name: str, action: Mapping[str, Any], conditions: list[Condition]) -> str:
    """The question of one case allowed and one refused, as the api asks it."""
    # An app's permission may be held by nobody yet.
    role = next(
        (each if each != "*" else "viewer" for each in _roles(action)), "viewer"
    )
    # One value past its limit, a number where there is one.
    past = next((c for c in conditions if isinstance(c.refused, int)), None)
    past = past or next(iter(conditions), None)
    attr = action_resource(action)["attr"]
    # As the api says it: the word, or the list.
    said = (
        EVERYONE
        if for_everyone(action)
        else f"[{', '.join(role if each == '*' else each for each in attr['roles'])}]"
    )

    def principal(kind: str) -> str:
        return f"""\
  {kind}:
    id: {kind}
    roles: [{role}]
    attr:
      principal_kind: {kind}
"""

    def resource(case: str) -> str:
        text = f"""\
  {case}:
    kind: action
    id: {action["name"]}
    policyVersion: {name}
    attr:
      name: {action["name"]}
      roles: {said}
      target_kind: {attr["target_kind"]}
"""
        for kind in ("fields", "row", "totals"):
            values = [each for each in conditions if each.kind == kind]
            text += f"      {kind}:\n" if values else ""
            for each in values:
                value = (
                    each.refused if case == "refused" and each is past else each.allowed
                )
                text += f"        {each.name}: {_json(value)}\n"
        return text

    people = ["person"] if conditions else ["person", "service_account"]
    cases = ["allowed", "refused"] if conditions else ["allowed"]
    expected = (
        [("person", "allowed", "ALLOW"), ("person", "refused", "DENY")]
        if conditions
        else [
            ("person", "allowed", "ALLOW"),
            ("service_account", "allowed", "DENY"),
        ]
    )
    return (
        f"name: {''.join(part.capitalize() for part in name.split('_'))}Rights\n"
        + "principals:\n"
        + "".join(map(principal, people))
        + "resources:\n"
        + "".join(map(resource, cases))
        + f"""\
tests:
  - name: One case is allowed and one is refused
    input:
      principals: [{", ".join(people)}]
      resources: [{", ".join(cases)}]
      actions: [submit]
    expected:
"""
        + "".join(
            f"      - principal: {who}\n"
            f"        resource: {case}\n"
            f"        actions: {{ submit: EFFECT_{effect} }}\n"
            for who, case, effect in expected
        )
    )


def write_policy(root: Path, name: str, *, dry_run: bool) -> Result:
    if not NAME.fullmatch(name):
        fixed = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")
        fixed = re.sub(r"(_test)+$", "", fixed)[:63]
        raise refuse(
            codes.ACCESS_POLICY_NAME,
            "A policy is named in snake_case, not default and not ending in _test, "
            "which Cerbos reads as a test",
            field="name",
            value=name,
            suggestion="mb access policies new "
            + (fixed if NAME.fullmatch(fixed) else "refund"),
            exit_code=2,
        )
    files = (f"{FOLDER}/{name}.yaml", f"{TESTS}/{name}_test.yaml")
    for file in files:
        if (root / file).exists() or (root / file).is_symlink():
            raise refuse(
                codes.ACCESS_POLICY_EXISTS,
                f"{file} exists, and nothing is overwritten",
                field="name",
                value=name,
                suggestion=f"Edit {file}, or choose another name.",
            )
    action: dict[str, Any] | None = None
    for each in read_writes(root, "actions"):
        if isinstance(each.document, dict) and each.document.get("policy") == name:
            validate(str(each.path), each.document, SCHEMAS["actions"])
            action = {"name": each.name, **each.document}
            if runs_by_permission(action):
                target = compiled_app_target(action["target"], app_documents(root))
                action |= {"roles": [], "target": target}
            break
    conditions = _conditions(root, action) if action else []
    # Until an action names it, whoever its roles: let in is who the rule is for.
    about = action or {"name": name, "roles": ["*"], "target": {"connection": ""}}
    contents = {
        files[0]: _policy(name, _roles(about), conditions),
        files[1]: _test(name, about, conditions),
    }
    write_changes(
        root,
        files,
        {file: text.encode() for file, text in contents.items()},
        dry_run=dry_run,
    )
    diff = "".join(
        line
        for file, text in contents.items()
        for line in difflib.unified_diff(
            [], text.splitlines(True), fromfile="/dev/null", tofile=file
        )
    )
    used_by = action["name"] if action else None
    # Without a value to compare with, everybody who passes `run` passes this too.
    narrows = bool(conditions)
    steps = [
        *(
            []
            if narrows
            else [
                "The rule narrows nothing yet: whoever may sign in passes it, and mb "
                "check refuses it until you write it and test that it refuses a person"
                if for_everyone(about)
                else "The rule narrows nothing yet: every person with the role passes "
                "it, as without a policy. Only service accounts are refused"
            ]
        ),
        f"Write the rule and its sentence in {files[0]}, and a case on each side of "
        f"every limit in {files[1]}",
        f"Keep decide_on in actions/{used_by}.yml to the values the rule reads"
        if used_by
        else f"Say policy: {name} in the action, and list under decide_on each field "
        "and column the rule reads",
        f"Ask it: mb actions can {used_by or '<action>'} --role <role>",
        "Run mb check, and have a person review the rule",
    ]
    return Result(
        changed=() if dry_run else files,
        details={
            "policy": name,
            "action": used_by,
            "narrows": narrows,
            "files": list(files),
            "dry_run": dry_run,
            "diff": diff,
            "next": steps,
        },
    )
