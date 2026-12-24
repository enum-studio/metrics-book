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
from decimal import Decimal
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
    shipped_image_refusal,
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
    EVERYONE_LINES,
    FOLDER,
    everyone_fault,
    named_rules,
    read_action_policy,
    read_as_lists_only,
    values_read,
)
from metrics_book.project.action_questions import (
    Asker,
    Value,
    decimal,
    for_everyone,
    permission_question,
    run_question,
    runs_by_permission,
    safe_number,
    submit_question,
    unit_columns,
)
from metrics_book.project.app_operations import app_documents, permission_action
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
    "what counts in each total by now",
    "whether access/policies/assistant.yaml lets a person's assistant do it",
)


@dataclass(frozen=True)
class Rule:
    name: str
    says: object


@dataclass(frozen=True)
class Answer:
    # None where a value the answer rests on was not given.
    allowed: bool | None
    # "roles", "permission", "within" or "policy": what said no, or said yes last.
    # "fields" where only a required field was left out.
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
    if fault := everyone_fault(name, action):
        # The api does not start on such an action, so no answer of it is a yes.
        raise refuse(
            codes.ACTIONS_EVERYONE_INVALID,
            fault.rule,
            field=fault.field,
            value=fault.value,
            suggestion=fault.suggestion,
        )
    if action.get("owners"):
        from metrics_book.page_catalog import page_catalog_json

        # Whoever owns a record of the type may run it too, and mb build says who.
        built = json.loads(page_catalog_json(root))["actions"]
        action["roles"] = next(e["roles"] for e in built if e["name"] == name)
    if runs_by_permission(action):
        action |= permission_action(action["target"], app_documents(root))
    connections = {e.name: e.document for e in read_writes(root, "connections")}
    return action, action_facts(action, connections).get("does")


def record_does(root: Path, action: Mapping[str, Any]) -> Does:
    """What a new record does. A budget's period may hold one, which it replaces."""
    records = {each.name: each.document for each in read_writes(root, "records")}
    record = records.get(action["target"]["records"], {})
    return "update" if record.get("attach", {}).get("date") == "period" else "create"


def typed_fields(
    action: Mapping[str, Any], given: Mapping[str, str]
) -> dict[str, Value | None]:
    """Each --field in the type the action declares for it. None where nothing
    follows the =, which says that there is none."""
    declared = {each["name"]: each["type"] for each in action["fields"]}
    found: dict[str, Value | None] = {}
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


def _value(option: str, name: str, kind: str, text: str) -> Value | None:
    if text == "":
        return None
    if kind == "list":
        return _choices(option, name, text)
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


def _choices(option: str, name: str, text: str) -> list[str]:
    """A list as `_named_values` joins it: each value once given, as JSON."""
    try:
        found = json.loads(text)
    except ValueError:
        found = None
    if isinstance(found, list) and all(isinstance(each, str) for each in found):
        return found
    return [text]


def row_values(
    root: Path, action: Mapping[str, Any], given: Mapping[str, str]
) -> dict[str, Value | None]:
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
    found: dict[str, Value | None] = {}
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
        found[column] = str(value)[:10] if kind == "date" and value else value
    return found


def totals_before(
    action: Mapping[str, Any], given: Mapping[str, str]
) -> dict[str, Decimal]:
    """Each --total: what counted before this press, as exact text."""
    declared = action.get("totals", {})
    found: dict[str, Decimal] = {}
    for name, text in given.items():
        if name not in declared:
            raise _used_wrongly(
                "--total",
                name,
                f"{action['name']} has no total {name}",
                nearest(name, declared, "Leave it out: the action has no totals."),
            )
        number = decimal(text)
        if number is None or number < 0:
            raise _used_wrongly(
                "--total",
                text,
                f"{name} is what counted before this press, a number of at least 0",
                f"--total {name}=0 where nothing counts yet.",
            )
        found[name] = Decimal(text)
    return found


def _totals(
    action: Mapping[str, Any],
    does: Does,
    typed: Mapping[str, Value | None],
    before: Mapping[str, Decimal],
) -> dict[str, float | None]:
    """Each total with this press in it, as the api asks it (action-totals.ts)."""
    hides = "records" in action["target"] and does == "delete"
    found: dict[str, float | None] = {}
    for name, held in before.items():
        total = action["totals"][name]
        if "sum" not in total:
            adds: Decimal | None = Decimal(1)
        elif hides:
            adds = Decimal(0)
        else:
            amount = typed.get(total["sum"])
            adds = None if amount is None else Decimal(str(amount))
        found[name] = None if adds is None else float(held + adds)
    return found


def assigned_values(
    root: Path,
    action: Mapping[str, Any],
    lists: Mapping[str, str],
    numbers: Mapping[str, str],
) -> dict[str, list[str] | float | None]:
    """The person's assigned values: --attr as lists of text, --number as numbers.
    None where nothing follows the =: they were given none. --attr name=[] is a list
    with nothing in it, which somebody may hold and a policy can tell apart."""
    known = policy_attributes(root) | {
        each["within"] for each in action["fields"] if "within" in each
    }
    found: dict[str, list[str] | float | None] = {}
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
                listed = [e.strip() for e in text.split(",") if e.strip()]
                found[name] = [] if text.strip() == "[]" else listed or None
                continue
            if text == "":
                found[name] = None
                continue
            number = safe_number(text)
            if number is None:
                raise _used_wrongly(
                    option,
                    text,
                    f"{name} is a number, written in full and at most 9007199254740991 "
                    "either way",
                    f"--number {name}=1000, or --attr {name}={text} for text.",
                )
            found[name] = number
    return found


def answer(
    root: Path,
    action: Mapping[str, Any],
    does: Does,
    asker: Asker,
    typed: Mapping[str, Value | None],
    row: Mapping[str, Value | None],
    before: Mapping[str, Decimal],
) -> Answer:
    """What the api would answer this press, as far as the project's files decide."""
    policy = action.get("policy")
    path = root / FOLDER / f"{policy}.yaml"
    if policy is not None:
        _check_policy(root, policy, path)
    questions = [run_question(action, asker)]
    narrowed = permission_question(action, asker)
    if narrowed is not None:
        own = narrowed["resource"]["policyVersion"]
        _check_policy(root, own, root / FOLDER / f"{own}.yaml")
        questions.append(narrowed)
    if policy is not None:
        totals = _totals(action, does, typed, before)
        questions.append(submit_question(action, does, asker, typed, row, totals))
    asked = tuple(questions)
    answers = ask(root, asked)
    allowed, _ = answers[0]
    if runs_by_permission(action) and not (allowed and asker.kind == "person"):
        no = _not_held(action["target"], asker)
        return Answer(False, "permission", refusals=(no,), questions=asked)
    if narrowed is not None:
        unsaid = _unheard(root, root / FOLDER / f"{own}.yaml", asker, {}, {}, {})
        if unsaid:
            return _missing(unsaid, [], "permission", own, asked)
        if not answers[1][0]:
            no = _narrowed_away(action["target"], asker)
            return Answer(False, "permission", own, refusals=(no,), questions=asked)
    if for_everyone(action) and not (allowed and asker.kind == "person"):
        return Answer(False, "roles", refusals=(_no_person(asker),), questions=asked)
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
    unheld, outside = _within(action, asker, typed)
    if outside is not None:
        return Answer(False, "within", refusals=(outside,), questions=asked)
    required = _required(action, does, typed)
    missing = [*unheld, *required]
    if policy is None:
        if missing:
            by = "within" if unheld else "fields"
            return _missing(missing, required, by, None, asked)
        return Answer(True, "roles", questions=asked)
    # On a yes too: a rule may guard a value with has(), and the api would send it.
    named = {each.partition("=")[0] for each in missing}
    missing += [
        each
        for each in _unheard(root, path, asker, typed, row, before)
        if each.partition("=")[0] not in named
    ]
    if missing:
        return _missing(missing, required, "policy", policy, asked)
    allowed, outputs = answers[-1]
    rules = _rules(path, outputs, allowed=allowed)
    heard = asked[-1]["resource"]["attr"]["row"]
    if allowed and (unsaid := sorted(unit_columns(action) - heard.keys())):
        refusal = Refusal(
            codes.ACTIONS_REFUSED,
            "--row",
            unsaid[0],
            f"The row says in {unsaid[0]} what the number counts, and this one says "
            "nothing",
            f"--row {unsaid[0]}=EUR",
        )
        return Answer(False, "policy", policy, (), None, (), (refusal,), asked)
    if allowed:
        return Answer(True, "policy", policy, rules, questions=asked)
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


def _check_policy(root: Path, policy: str, path: Path) -> None:
    file = path.relative_to(root).as_posix()
    if not path.is_file():
        raise refuse(
            codes.ACTIONS_POLICY_MISSING,
            f"policy: names {FOLDER}/<policy>.yaml",
            field="policy",
            value=policy,
            suggestion=f"Write {file} with mb access policies new {policy}.",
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


def _how_to_give(name: str, required: Sequence[str]) -> str:
    """What to add for a missing value, and how to say that there is none."""
    if name in required:
        return f"Add {name}. The api refuses a press without it."
    if name.startswith("--total"):
        return f"Add {name}: {name.partition('=')[0]}=0 where nothing counts yet."
    if name.startswith("--id"):
        return f"Add {name}."
    if name.startswith("--email"):
        return f"Add {name}, or --email '' where their sign-in verified none."
    return f"Add {name}, or {name.partition('=')[0]}= where there is none."


def _missing(
    names: Sequence[str],
    required: Sequence[str],
    decided_by: str,
    policy: str | None,
    asked: tuple[dict[str, Any], ...],
) -> Answer:
    return Answer(
        None,
        decided_by,
        policy,
        missing=tuple(names),
        refusals=tuple(
            Refusal(
                codes.ACTIONS_VALUE_MISSING,
                name.partition(" ")[0],
                name.partition(" ")[2].partition("=")[0] or None,
                "The answer rests on this value, and nothing was said of it",
                _how_to_give(name, required),
            )
            for name in names
        ),
        questions=asked,
    )


def _required(
    action: Mapping[str, Any], does: Does, typed: Mapping[str, Value | None]
) -> list[str]:
    """Each field a press must have and this one has not. Hiding a record types none."""
    if "records" in action["target"] and does == "delete":
        return []
    return [
        f"--field {each['name']}=<value>"
        for each in action["fields"]
        if each.get("required") and typed.get(each["name"]) is None
    ]


def _within(
    action: Mapping[str, Any], asker: Asker, typed: Mapping[str, Value | None]
) -> tuple[list[str], Refusal | None]:
    """The values a `within` needs that nothing was said of, or the typed value that
    is not theirs. The field itself is always a required one."""
    if "records" in action["target"]:
        return [], None
    missing: list[str] = []
    for each in action["fields"]:
        if (within := each.get("within")) is None:
            continue
        name = each["name"]
        if within not in asker.assigned:
            missing.append(f"--attr {within}=<values>")
            continue
        held = asker.assigned[within]
        # The api finds no text in a number.
        values = [] if held is None or isinstance(held, int | float) else held
        given = typed.get(name)
        if given is None:
            continue
        chosen = given if isinstance(given, list) else [given]
        if not chosen or any(one not in values for one in chosen):
            return [], Refusal(
                codes.ACTIONS_OUTSIDE_WITHIN,
                name,
                ", ".join(map(str, chosen)),
                f"one of their {within}: {', '.join(values) or 'they have none'}",
                "Ask with one of their own values.",
            )
    return list(dict.fromkeys(missing)), None


def _no_person(asker: Asker) -> Refusal:
    """Why an action for everyone does not run. The api refuses whoever is no person
    before it asks Cerbos, so no project's policy opens it to a service account."""
    if asker.kind != "person":
        return Refusal(
            codes.ACTIONS_REFUSED,
            "--service-account",
            "true",
            "roles: everyone is every signed-in person, and never a service account",
            "Ask for a person, or list the account's role under roles: in the action.",
        )
    return Refusal(
        codes.ACTIONS_REFUSED,
        "--role",
        ", ".join(asker.roles),
        f"{SHARED_POLICY} lets nobody run an action that says roles: everyone",
        f"Add under rules: {EVERYONE_LINES}",
    )


def _not_held(target: Mapping[str, Any], asker: Asker) -> Refusal:
    """Why somebody may not run an app's operation. The api refuses whoever is no
    person before it asks Cerbos."""
    if asker.kind != "person":
        return Refusal(
            codes.ACTIONS_REFUSED,
            "--service-account",
            "true",
            "Only a person runs an action on an app's operation",
            "Ask for a person.",
        )
    app, permission = target["app"], target["permission"]
    return Refusal(
        codes.ACTIONS_REFUSED,
        "--role",
        ", ".join(asker.roles),
        f"The operation asks for the permission {permission}, which apps/{app}.yml "
        f"gives to: {', '.join(target['roles']) or 'nobody'}",
        "Ask with one of these roles, or give the permission another role in "
        f"apps/{app}.yml.",
    )


def _narrowed_away(target: Mapping[str, Any], asker: Asker) -> Refusal:
    """A role gives them the permission, and its own policy does not."""
    app, permission, policy = target["app"], target["permission"], target["policy"]
    return Refusal(
        codes.ACTIONS_REFUSED,
        "--role",
        ", ".join(asker.roles),
        f"The operation asks for the permission {permission} of apps/{app}.yml, and "
        f"its policy {FOLDER}/{policy}.yaml does not let this person hold it",
        "Ask with other assigned values, or change the rule in "
        f"{FOLDER}/{policy}.yaml with its tests.",
    )


def _unheard(
    root: Path,
    path: Path,
    asker: Asker,
    typed: Mapping[str, Value | None],
    row: Mapping[str, Value | None],
    before: Mapping[str, Decimal],
) -> list[str]:
    """Each value the rules for these roles read that nothing was said of, as an
    option."""
    found = []
    lists = read_as_lists_only(root, path, asker.roles)
    for kind, name in sorted(values_read(root, path, asker.roles)):
        if kind == "fields" and name not in typed:
            found.append(f"--field {name}=<value>")
        elif kind == "row" and name not in row:
            found.append(f"--row {name}=<value>")
        elif kind == "totals" and name not in before:
            found.append(f"--total {name}=<sum before this press>")
        elif kind == "assigned" and name == "email":
            # A service account never has one, so the policy's word is the answer.
            if asker.kind == "person" and asker.email is None:
                found.append("--email <address>")
        elif kind == "assigned" and name not in {*asker.assigned, *CORE_ATTRIBUTES}:
            as_number = "" if name in lists else f" or --number {name}=<number>"
            found.append(f"--attr {name}=<values>{as_number}")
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


def _names(questions: Sequence[Mapping[str, Any]]) -> list[str]:
    """Each question by its place: two may ask the same action, as `submit` of an
    action's own policy and of its permission's."""
    return [f"question{place}" for place in range(1, len(questions) + 1)]


def _suite(questions: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    named = dict(zip(_names(questions), questions, strict=True))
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
                    "actions": [each["action"]],
                },
                "expected": [
                    {
                        "principal": name,
                        "resource": name,
                        "actions": {each["action"]: effect},
                    }
                ],
            }
            for name, each in named.items()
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
    # Only the Cerbos mb pins is run, so no project names another image to start.
    if refused := shipped_image_refusal(root):
        raise _unavailable(refused)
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
    for _, _, _, resource, action in report_actions({"suites": [], **report}):
        details = action["details"]
        if "error" in details:
            errors.append(str(details["error"]))
        if details["result"] == PASSED:
            success = details["success"]
            found[resource["name"]] = (
                success["effect"] == ALLOW,
                success.get("outputs", []),
            )
    if errors or len(found) != len(questions):
        raise _unavailable("cerbos gave no answer: " + ("; ".join(errors) or "none"))
    return [found[name] for name in _names(questions)]


def _unavailable(said: str) -> RefusalError:
    return refuse(
        codes.ACTIONS_CERBOS_UNAVAILABLE,
        said,
        field="cerbos",
        suggestion="Start Docker and pull the image compose.yml pins, then ask again.",
    )
