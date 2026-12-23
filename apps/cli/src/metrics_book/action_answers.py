"""Whether a person may run an action, answered by the pinned Cerbos with no stack.

It asks what the api asks (project/action_questions.py): `run` of the policy all
actions share, whether each `within` value is the person's own, then `submit` of the
action's own policy. Cerbos answers through `cerbos compile`, as in `mb check`: each
question is a test that expects yes and one that expects no, and the one that passes
is the answer, with the outputs of the rules.
"""

import json
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from shutil import copytree
from typing import Any

from metrics_book.checks.cerbos import (
    ACCESS_FOLDER,
    COMPILE_FAILED,
    DOCKER_FAILED,
    MOUNTED,
    PASSED,
    TESTS_FAILED,
    UnreadableError,
    cerbos_image,
    compile_folder,
    docker_refusal,
    policy_layout_refusal,
    report_actions,
)
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import ProjectError, as_refusal, validate
from metrics_book.project.action_kinds import (
    Does,
    action_facts,
)
from metrics_book.project.action_policies import (
    ALLOW,
    DENY,
    FOLDER,
    named_rules,
    read_action_policy,
    values_read,
)
from metrics_book.project.action_questions import (
    Asker,
    Value,
    decimal,
    run_question,
    safe_number,
    submit_question,
)
from metrics_book.project.policy_reads import CORE_ATTRIBUTES, policy_attributes
from metrics_book.project.writes import SCHEMAS, read_writes
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.writes import nearest

SUITE = "question_test.json"
SHARED_POLICY = "access/policies/actions.yaml"
# Who asks where nobody said: Cerbos takes no question without an id.
UNNAMED = "someone"
# What the api checks besides, which no file here can answer.
NOT_ASKED = (
    "whether the person may query the action's dataset",
    "whether their row rules show them the row, and which columns are masked",
    "the type and limits of each field, beyond its number or bool",
)


@dataclass(frozen=True)
class Rule:
    name: str
    says: object


@dataclass(frozen=True)
class Answer:
    # None where a value the answer rests on was not given.
    allowed: bool | None
    # "roles", "within" or "policy": what said no, or said yes last.
    decided_by: str
    policy: str | None = None
    rules: tuple[Rule, ...] = ()
    says: str | None = None
    # Each option that would give a missing value.
    missing: tuple[str, ...] = ()
    refusals: tuple[Refusal, ...] = ()
    questions: tuple[dict[str, Any], ...] = field(default=())


def _used_wrongly(option: str, value: str, rule: str, suggestion: str) -> RefusalError:
    return refuse(
        codes.USAGE,
        rule,
        field=option,
        value=value,
        suggestion=suggestion,
        exit_code=2,
    )


def load_action(root: Path, name: str) -> tuple[dict[str, Any], Does | None]:
    """The action as the api has it, and what it does; None for a record's."""
    declared = {each.name: each for each in read_writes(root, "actions")}
    if name not in declared:
        raise refuse(
            codes.ACTIONS_UNKNOWN,
            f"No action is named {name}",
            field="name",
            value=name,
            suggestion=nearest(name, declared, "Add actions/<name>.yml."),
        )
    definition = declared[name]
    validate(str(definition.path), definition.document, SCHEMAS["actions"])
    action = {"name": name, **definition.document}
    if action.get("owners"):
        from metrics_book.page_catalog import page_catalog_json

        # Whoever owns a record of the type may run it too, and mb build says who.
        built = json.loads(page_catalog_json(root))["actions"]
        action["roles"] = next(e["roles"] for e in built if e["name"] == name)
    connections = {e.name: e.document for e in read_writes(root, "connections")}
    return action, action_facts(action, connections).get("does")


def record_does(root: Path, action: Mapping[str, Any]) -> Does:
    """What a new record does. A budget's period may hold one, which it replaces."""
    records = {each.name: each.document for each in read_writes(root, "records")}
    record = records.get(action["target"]["records"], {})
    return "update" if record.get("attach", {}).get("date") == "period" else "create"


def typed_fields(
    action: Mapping[str, Any], given: Mapping[str, str]
) -> dict[str, Value]:
    """Each --field in the type the action declares for it."""
    declared = {each["name"]: each["type"] for each in action["fields"]}
    found: dict[str, Value] = {}
    for name, text in given.items():
        if name not in declared:
            raise _used_wrongly(
                "--field",
                name,
                f"{action['name']} has no field {name}",
                nearest(name, declared, "Leave it out: the action has no fields."),
            )
        found[name] = _value("--field", name, declared[name], text)
    return found


def _value(option: str, name: str, kind: str, text: str) -> Value:
    if kind == "number":
        number = (safe_number if option == "--row" else decimal)(text)
        if number is not None:
            return number
        rule, example = "a number, written in full", "1000.50"
    elif kind == "bool":
        if text in ("true", "false"):
            return text == "true"
        rule, example = "true or false", "true"
    else:
        return text
    raise _used_wrongly(option, text, f"{name} is {rule}", f"{option} {name}={example}")


def row_values(
    root: Path, action: Mapping[str, Any], given: Mapping[str, str]
) -> dict[str, Value]:
    """Each --row in the type its dimension has, under its name without the model."""
    if not given:
        return {}
    listed = {
        name.partition(".")[2]: name
        for name in action.get("decide_on", {}).get("row", [])
    }
    try:
        types = {
            f"{block.name}.{each.name}": each.type
            for block in read_repo(root / "semantic")
            for each in block.fields
            if each.kind == "dimension"
        }
    except AmlReadError as error:
        raise as_refusal(ProjectError(str(error)), "semantic") from error
    kinds = {"number": "number", "truefalse": "bool"}
    found: dict[str, Value] = {}
    for name, text in given.items():
        column = name.rpartition(".")[2]
        if column not in listed or name not in (column, listed[column]):
            raise _used_wrongly(
                "--row",
                name,
                f"The policy of {action['name']} hears only the columns under "
                "decide_on.row",
                nearest(name, listed, "Leave it out: decide_on lists no column."),
            )
        if column in found:
            raise _used_wrongly(
                "--row", name, f"{column} is given twice", "Give it once."
            )
        kind = types.get(listed[column]) or "text"
        value = _value("--row", column, kinds.get(kind, "text"), text)
        # A date is its day, as the api reads one.
        found[column] = str(value)[:10] if kind == "date" else value
    return found


def assigned_values(
    root: Path,
    action: Mapping[str, Any],
    lists: Mapping[str, str],
    numbers: Mapping[str, str],
) -> dict[str, list[str] | float]:
    """The person's assigned values: --attr as lists of text, --number as numbers."""
    known = policy_attributes(root) | {
        each["within"] for each in action["fields"] if "within" in each
    }
    found: dict[str, list[str] | float] = {}
    for option, given in (("--attr", lists), ("--number", numbers)):
        for name, text in given.items():
            if name in CORE_ATTRIBUTES:
                raise _used_wrongly(
                    option,
                    name,
                    f"The api says {name} of everyone, so nobody is assigned one",
                    "Use --email, --via or --service-account.",
                )
            if name not in known:
                raise _used_wrongly(
                    option,
                    name,
                    f"No policy and no field of {action['name']} reads {name}",
                    nearest(name, known, "Leave it out."),
                )
            if name in found:
                raise _used_wrongly(
                    option, name, f"{name} is a list or a number", "Give it once."
                )
            if option == "--attr":
                found[name] = [e.strip() for e in text.split(",") if e.strip()]
                continue
            number = decimal(text)
            if number is None:
                raise _used_wrongly(
                    option,
                    text,
                    f"{name} is a number, written in full",
                    f"--number {name}=1000, or --attr {name}={text} for text.",
                )
            found[name] = number
    return found


def answer(
    root: Path,
    action: Mapping[str, Any],
    does: Does,
    asker: Asker,
    typed: Mapping[str, Value],
    row: Mapping[str, Value],
) -> Answer:
    """What the api would answer this press, as far as the project's files decide."""
    policy = action.get("policy")
    path = root / FOLDER / f"{policy}.yaml"
    if policy is not None:
        _check_policy(root, action, path)
    questions = [run_question(action, asker)]
    if policy is not None:
        questions.append(submit_question(action, does, asker, typed, row))
    asked = tuple(questions)
    answers = ask(root, asked)
    allowed, _ = answers[0]
    if not allowed:
        return Answer(
            False,
            "roles",
            refusals=(
                Refusal(
                    codes.ACTIONS_REFUSED,
                    "--role",
                    ", ".join(asker.roles),
                    f"{SHARED_POLICY} gives run to the roles of the action: "
                    + ", ".join(action["roles"]),
                    "Ask with one of those roles, or add the role under roles: in "
                    f"actions/{action['name']}.yml.",
                ),
            ),
            questions=asked,
        )
    missing, outside = _within(action, asker, typed)
    if outside is not None:
        return Answer(False, "within", refusals=(outside,), questions=asked)
    if policy is None:
        if missing:
            return _missing(missing, None, asked)
        return Answer(True, "roles", questions=asked)
    allowed, outputs = answers[1]
    if allowed and not missing:
        rules = _rules(path, outputs, allowed=True)
        return Answer(True, "policy", policy, rules, questions=asked)
    missing += [
        each
        for each in _unheard(root, action, path, asker, typed, row)
        if each not in missing
    ]
    if missing:
        return _missing(missing, policy, asked)
    rules = _rules(path, outputs, allowed=False)
    says = " ".join(dict.fromkeys(_sentences(outputs))) or None
    refusal = Refusal(
        codes.ACTIONS_REFUSED,
        "policy",
        policy,
        says or f"No rule of {FOLDER}/{policy}.yaml allows these values",
        f"Ask with other values, or change the rule in {FOLDER}/{policy}.yaml "
        "with its tests.",
    )
    return Answer(False, "policy", policy, rules, says, (), (refusal,), asked)


def _check_policy(root: Path, action: Mapping[str, Any], path: Path) -> None:
    file = path.relative_to(root).as_posix()
    if not path.is_file():
        raise refuse(
            codes.ACTIONS_POLICY_MISSING,
            f"policy: names {FOLDER}/<policy>.yaml",
            field="policy",
            value=action["policy"],
            suggestion=f"Write {file} with mb access policies new {action['policy']}.",
        )
    if faults := read_action_policy(root, path).faults:
        raise RefusalError(
            [
                Refusal(
                    codes.ACTIONS_POLICY_INVALID,
                    f"{file}:{each.field}",
                    each.value,
                    each.rule,
                    each.suggestion,
                )
                for each in faults
            ]
        )


def _missing(
    names: Sequence[str], policy: str | None, asked: tuple[dict[str, Any], ...]
) -> Answer:
    return Answer(
        None,
        "policy" if policy else "within",
        policy,
        missing=tuple(names),
        refusals=tuple(
            Refusal(
                codes.ACTIONS_VALUE_MISSING,
                name.partition(" ")[0],
                name.partition(" ")[2].partition("=")[0] or None,
                "The answer rests on this value, and none was given",
                f"Add {name}. The api refuses while it is missing.",
            )
            for name in names
        ),
        questions=asked,
    )


def _within(
    action: Mapping[str, Any], asker: Asker, typed: Mapping[str, Value]
) -> tuple[list[str], Refusal | None]:
    """What a `within` needs and was not given, or the value that is not theirs."""
    if "records" in action["target"]:
        return [], None
    missing: list[str] = []
    for each in action["fields"]:
        if (within := each.get("within")) is None:
            continue
        name = each["name"]
        held = asker.assigned.get(within)
        if held is None:
            missing.append(f"--attr {within}=<values>")
        if name not in typed:
            missing.append(f"--field {name}=<value>")
        if held is None or name not in typed:
            continue
        values = [] if isinstance(held, int | float) else held
        if typed[name] not in values:
            return [], Refusal(
                codes.ACTIONS_OUTSIDE_WITHIN,
                name,
                str(typed[name]),
                f"one of their {within}: {', '.join(values) or 'they have none'}",
                "Ask with one of their own values.",
            )
    return list(dict.fromkeys(missing)), None


def _unheard(
    root: Path,
    action: Mapping[str, Any],
    path: Path,
    asker: Asker,
    typed: Mapping[str, Value],
    row: Mapping[str, Value],
) -> list[str]:
    """Each value the rules for these roles read that nobody gave, as an option."""
    found = []
    for kind, name in sorted(values_read(root, path, asker.roles)):
        if kind == "fields" and name not in typed:
            found.append(f"--field {name}=<value>")
        elif kind == "row" and name not in row:
            found.append(f"--row {name}=<value>")
        elif kind == "assigned" and name == "email":
            # A service account never has one, so the policy's no is the answer.
            if asker.kind == "person" and asker.email is None:
                found.append("--email <address>")
        elif kind == "assigned" and name not in {*asker.assigned, *CORE_ATTRIBUTES}:
            found.append(f"--attr {name}=<values>")
        elif kind == "person" and asker.id == UNNAMED:
            found.append("--id <person id>")
    return found


def _sentences(outputs: Sequence[Mapping[str, Any]]) -> list[str]:
    return [
        said.strip()
        for each in outputs
        if isinstance(said := each.get("val"), str) and said.strip()
    ]


def _rules(
    path: Path, outputs: Sequence[Mapping[str, Any]], *, allowed: bool
) -> tuple[Rule, ...]:
    """The rules that gave an output and have a name. On a yes, one that only said
    its condition was not met allowed nothing, so it is left out."""
    named = {each.name: each.unmet for each in named_rules(path)}
    found = []
    for each in outputs:
        name = str(each.get("src", "")).rpartition("#")[2]
        said = each.get("val")
        if name not in named or (allowed and said == named[name]):
            continue
        found.append(Rule(name, said))
    return tuple(found)


def _suite(questions: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    named = {each["action"]: each for each in questions}
    now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "name": "Question",
        # A rule may read the clock, and a test without this has none.
        "options": {"now": now},
        "principals": {name: each["principal"] for name, each in named.items()},
        "resources": {name: each["resource"] for name, each in named.items()},
        "tests": [
            {
                "name": f"{name} {effect}",
                "input": {
                    "principals": [name],
                    "resources": [name],
                    "actions": [name],
                },
                "expected": [
                    {"principal": name, "resource": name, "actions": {name: effect}}
                ],
            }
            for name in named
            for effect in (ALLOW, DENY)
        ],
    }


def ask(
    root: Path, questions: Sequence[Mapping[str, Any]]
) -> list[tuple[bool, list[dict[str, Any]]]]:
    """Cerbos's answer to each question, with the outputs of its rules, in one run."""
    access = root / ACCESS_FOLDER
    folders = [access / name for name in MOUNTED]
    if refused := policy_layout_refusal(access, folders):
        raise refuse(
            codes.ACTIONS_POLICY_INVALID,
            refused,
            field=ACCESS_FOLDER,
            suggestion="Run mb check, and correct what it names.",
        )
    try:
        image = cerbos_image(root)
    except UnreadableError as error:
        raise _unavailable(str(error)) from error
    with tempfile.TemporaryDirectory(prefix="mb-cerbos-") as made:
        work = Path(made)
        copytree(access / "policies", work / "policies")
        # The project's own tests stay out: only the question is asked.
        (work / "tests").mkdir()
        (work / "tests" / SUITE).write_text(json.dumps(_suite(questions)))
        completed = compile_folder(image, work)
    code = completed.returncode
    said = (completed.stdout + completed.stderr).strip()
    if code == DOCKER_FAILED:
        raise _unavailable(docker_refusal(image, said))
    if code == COMPILE_FAILED:
        raise refuse(
            codes.ACTIONS_POLICY_INVALID,
            f"The policies in {ACCESS_FOLDER}/policies do not compile:\n{said}",
            field=f"{ACCESS_FOLDER}/policies",
            suggestion="Correct what Cerbos names.",
        )
    # One of the two tests of each question fails, whatever the answer is.
    if code != TESTS_FAILED:
        raise _unavailable(f"cerbos failed (cerbos exit {code}): {said}")
    return _read_answers(json.loads(completed.stdout), questions)


def _read_answers(
    report: Mapping[str, Any], questions: Sequence[Mapping[str, Any]]
) -> list[tuple[bool, list[dict[str, Any]]]]:
    found: dict[str, tuple[bool, list[dict[str, Any]]]] = {}
    errors = [str(s["error"]) for s in report.get("suites", []) if s.get("error")]
    for _, _, _, _, action in report_actions({"suites": [], **report}):
        details = action["details"]
        if "error" in details:
            errors.append(str(details["error"]))
        if details["result"] == PASSED:
            success = details["success"]
            found[action["name"]] = (
                success["effect"] == ALLOW,
                success.get("outputs", []),
            )
    if errors or len(found) != len(questions):
        raise _unavailable("cerbos gave no answer: " + ("; ".join(errors) or "none"))
    return [found[each["action"]] for each in questions]


def _unavailable(said: str) -> RefusalError:
    return refuse(
        codes.ACTIONS_CERBOS_UNAVAILABLE,
        said,
        field="cerbos",
        suggestion="Start Docker and pull the image compose.yml pins, then ask again.",
    )
