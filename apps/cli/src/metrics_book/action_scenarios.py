"""Who may run a project's actions: its tests as questions, and what the answers prove.

A test in `tests/actions/` names a person, a row and values. Here each becomes one case
for the api's own decision (`apps/api/src/decide.ts`), and so do the cases nobody
writes, each made from a test that ends done with one thing changed. Nothing here
decides anything: `checks/action_decisions.py` asks, and `verdicts` compares.
"""

import json
import re
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Any

from metrics_book.dataset_catalog import dataset_catalog
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.action_handlers import tests_path
from metrics_book.project.action_policies import FOLDER, refusal_proves, values_read
from metrics_book.project.action_questions import (
    SAFE_INTEGER,
    for_everyone,
    roles_that_run,
    runs_by_permission,
    unit_columns,
)
from metrics_book.project.action_tests import (
    PEOPLE,
    ends_done,
    key_of,
    person_of,
    place_of,
    read_people,
    read_tests,
    unknown_fields,
    unknown_name,
)
from metrics_book.project.app_files import named_roles
from metrics_book.project.policy_reads import CORE_ATTRIBUTES, policy_attributes
from metrics_book.semantic_roots import SEMANTIC_FOLDER
from metrics_book.semantic_rules.aml import AmlBlock, read_repo

# A role no project has: whoever holds it alone holds none of an action's own.
NO_ROLE = "holds_no_role_of_the_action"
SHARED_POLICY = "access/policies/actions.yaml"
# Refused before the action's policy is asked, so what it reads is not told.
_BEFORE_POLICY = ("role", "field", "within")
_DAY = re.compile(r"\d{4}-\d{2}-\d{2}(T.*)?")
_INSTANT = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?"
)
# The column types whose values a test's row is held to.
_ROW_TYPES = ("number", "truefalse", "text", "date", "datetime")
# A budget's amount, as checkBudgetValue takes it (budget-input.ts).
_DECIMAL = re.compile(r"-?[0-9]+(\.[0-9]+)?")
_BUDGET_DIGITS = 38


@dataclass(frozen=True)
class Scenario:
    action: str
    where: str
    # The case as decide.js takes it (apps/api/src/services/action-cases.ts).
    case: Mapping[str, Any]
    allowed: bool
    by: str | None = None
    rule: str | None = None
    # What the policy reads of a person and this one was not given.
    unassigned: tuple[str, ...] = ()
    # For a case nobody wrote: the id of the test it is made from, what is held and
    # what to do where it is not.
    made_from: str | None = None
    says: str = ""
    suggestion: str = ""
    warns: bool = False


@dataclass(frozen=True)
class Found:
    """A refusal of one action's tests. A warning stops nothing."""

    action: str
    refusal: Refusal
    warning: bool = False


class _Project:
    """What the project's files say, read once for all its tests."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self._reads: dict[tuple[str, frozenset[str]], set[tuple[str, str]]] = {}
        catalog = json.loads(page_catalog_json(root))
        self.actions = {each["name"]: each for each in catalog["actions"]}
        self.types = {each["name"]: each for each in catalog["record_types"]}
        semantic = root / SEMANTIC_FOLDER
        self.blocks: Sequence[AmlBlock] = (
            read_repo(semantic) if semantic.is_dir() else ()
        )
        self.datasets = {str(each["name"]): each for each in dataset_catalog(root)}
        self.people = read_people(root)
        self.roles = named_roles(root) | {
            role
            for app in catalog.get("apps", ())
            for permission in app["permissions"].values()
            for role in permission["roles"]
        }
        self.assigned = (
            policy_attributes(root)
            | {
                field["within"]
                for action in self.actions.values()
                for field in action["fields"]
                if "within" in field
            }
            | {rule for block in self.blocks for _, rule in block.row_rules}
        ) - CORE_ATTRIBUTES

    def record_types(self, action: Mapping[str, Any]) -> dict[str, Any]:
        """The type it writes, and the one its fields are written to."""
        target = action["target"]
        if "records" not in target:
            return {}
        written = target.get("explanation", target["records"])
        return {"type": self.types[target["records"]], "written": self.types[written]}

    def entity(self, action: Mapping[str, Any]) -> str | None:
        record = self.record_types(action).get("type")
        entity = (record or action).get("entity")
        return None if entity is None else str(entity)

    def datasets_of(
        self, action: Mapping[str, Any], metric: str | None
    ) -> list[dict[str, Any]]:
        """What the action is about, with what Cerbos reads of each dataset. The api
        reads the names from the published catalog (recordDatasets in records.ts)."""
        entity = self.entity(action)
        model = None if entity is None else entity.partition(".")[0]
        names = [
            block.name
            for block in self.blocks
            if block.kind == "dataset"
            and (
                model in (block.name, *block.models)
                if model is not None
                else any(
                    each.kind == "metric" and each.name == metric
                    for each in block.fields
                )
            )
        ]
        return [
            {
                "name": name,
                # As the api sends it (apps/api/src/access/catalog.ts).
                "attr": {
                    "tags": found["tags"],
                    "template": found["template"],
                    "domain": found["domain"] or "",
                    "restricted": found["domain"] is None or found["restricted"],
                    "declared": found["domain"] is not None,
                },
            }
            for name in sorted(names)
            if (found := self.datasets.get(name)) is not None
        ]

    def columns(self, action: Mapping[str, Any]) -> dict[str, str | None]:
        """The columns of the model the action's row is of, each with its AML type."""
        entity = self.entity(action)
        model = None if entity is None else entity.partition(".")[0]
        return {
            field.name: None if model is None else field.type
            for block in self.blocks
            for field in block.fields
            if field.kind == "dimension" and model in (field.owner, field.model)
        }

    def metrics(self, attach: Mapping[str, Any]) -> set[str]:
        """The names a press may give as its metric, each without its dataset: those
        the type attaches to, or any metric of a dataset (recordDatasets in
        records.ts)."""
        listed = attach.get("metrics")
        if isinstance(listed, list):
            return {
                str(each["metric"] if isinstance(each, dict) else each)
                for each in listed
            }
        return {
            field.name
            for block in self.blocks
            if block.kind == "dataset"
            for field in block.fields
            if field.kind == "metric"
        }

    def reads(
        self, action: Mapping[str, Any], roles: Iterable[str]
    ) -> set[tuple[str, str]]:
        """What the action's policy reads of a press by somebody with these roles."""
        asked = (str(action["name"]), frozenset(roles))
        if asked not in self._reads:
            self._reads[asked] = self._policy_reads(action, asked[1])
        return self._reads[asked]

    def _policy_reads(
        self, action: Mapping[str, Any], roles: Iterable[str]
    ) -> set[tuple[str, str]]:
        if "policy" not in action:
            return set()
        path = self.root / FOLDER / f"{action['policy']}.yaml"
        if not path.is_file():
            return set()  # semantic_rules says so.
        return values_read(self.root, path, roles) | {
            ("row", column) for column in unit_columns(action)
        }


def people_faults(project: _Project) -> list[Refusal]:
    """The roles and assigned values of the people that no file of the project names,
    and a number where a `within` reads a list."""
    listed = {
        field["within"]
        for action in project.actions.values()
        if "records" not in action["target"]
        for field in action["fields"]
        if "within" in field
    }
    found = []
    for name, person in project.people.items():
        found += [
            unknown_name(
                f"{PEOPLE}:{name}.roles",
                role,
                project.roles,
                "A person's roles are ones the project's files name",
            )
            for role in person["roles"]
            if role not in project.roles
        ]
        found += [
            unknown_name(
                f"{PEOPLE}:{name}.assigned",
                value,
                project.assigned,
                "An assigned value is one that a policy, a row rule or a within reads",
            )
            for value in person.get("assigned", {})
            if value not in project.assigned
        ]
        found += [
            Refusal(
                codes.ACTIONS_TEST_INVALID,
                f"{PEOPLE}:{name}.assigned.{value}",
                str(held),
                f"A within reads {value} as a list of text, and holds nothing with a "
                "number",
                f'Write {value}: ["{held}"].',
            )
            for value, held in person.get("assigned", {}).items()
            if value in listed and not isinstance(held, list)
        ]
    return found


def scenarios(
    root: Path, names: Sequence[str]
) -> tuple[list[Scenario], list[Found], list[Refusal]]:
    """The cases of these actions' tests, what is wrong with the tests themselves, and
    what is wrong with the people. Raises what an unreadable project raises."""
    project = _Project(root)
    cases: list[Scenario] = []
    faults: list[Found] = []
    for name in names:
        if (action := project.actions.get(name)) is None:
            continue
        try:
            tests = read_tests(root, name)
        except RefusalError as error:
            faults += [Found(name, each) for each in error.refusals]
            continue
        written = [each for each in tests if "who" in each]
        if "records" in action["target"] and len(written) < len(tests):
            rule = f"{name} writes a record and sends nothing, so a test asks who may"
            fix = f"Add who: with a name from {PEOPLE}."
            faults += [
                Found(
                    name,
                    Refusal(
                        codes.ACTIONS_TEST_INVALID,
                        f"{place_of(name, each)}.who",
                        "missing",
                        rule,
                        fix,
                    ),
                )
                for each in tests
                if "who" not in each
            ]
        # One per set of roles: a rule for other roles is never asked by these.
        bases: dict[frozenset[str], tuple[Scenario, Mapping[str, Any]]] = {}
        for test in written:
            wrong = list(_test_faults(project, action, test))
            if wrong:
                faults += [Found(name, each) for each in wrong]
                continue
            asked = _written(project, action, test, f"{name}:{len(cases)}")
            cases.append(asked)
            if ends_done(test):
                roles = frozenset(asked.case["person"]["roles"])
                bases.setdefault(roles, (asked, test))
        for base in bases.values():
            cases += _unwritten(project, action, *base)
    return cases, faults, people_faults(project)


def _test_faults(
    project: _Project, action: Mapping[str, Any], test: Mapping[str, Any]
) -> Iterator[Refusal]:
    """Names no file has, and values the policy reads and the test says nothing of."""
    name = str(action["name"])
    where = place_of(name, test)
    if "records" in action["target"]:
        # The database writes a record, so there is no call that could be lost.
        if test["expect"].get("outcome") not in ("done", "refused"):
            yield Refusal(
                codes.ACTIONS_TEST_INVALID,
                f"{where}.expect",
                str(test["expect"].get("outcome", "no outcome")),
                f"{name} writes a record, so a press is done or refused",
                "{outcome: done}",
            )
        if sent := {
            "responses",
            "wakes",
            "continues",
            "requests",
            "steps",
            "waits",
        } & {
            *test,
            *test["expect"],
        }:
            yield Refusal(
                codes.ACTIONS_TEST_INVALID,
                f"{where}.{min(sent)}",
                name,
                f"{name} writes a record and calls no service",
                f"Remove {min(sent)}.",
            )
    try:
        person = person_of(project.people, name, test)
    except RefusalError as error:
        yield from error.refusals
        return
    declared = [field["name"] for field in action["fields"]]
    yield from unknown_fields(name, declared, test)
    yield from _start_faults(project, action, test)
    written = project.record_types(action).get("written", {})
    for field in action["fields"]:
        if (key := field["name"]) not in test.get("fields", {}):
            continue
        value = test["fields"][key]
        budget = written.get("name") == "budget"
        if (form := _field_misfit(field["type"], value, budget)) is not None:
            yield Refusal(
                codes.ACTIONS_TEST_INVALID,
                f"{where}.fields.{key}",
                str(value),
                f"{key} is a {field['type']} field, and a press with another kind of "
                "value is refused whatever the policy says",
                f"Write {key}: {form}",
            )
    columns = project.columns(action)
    row = {key for key in test.get("row", {}) if key != "key"}
    leaving = {name.rpartition(".")[2] for name in action.get("from_row", ())}
    missing = set(test.get("missing", ()))
    for column in sorted(row - columns.keys()):
        rule = f"A test's row has key and the columns of {project.entity(action)}"
        yield unknown_name(f"{where}.row", column, {*columns, "key"}, rule)
    for column in sorted(row & columns.keys()):
        value, kind = test["row"][column], columns[column]
        if value is None and column in leaving:
            continue  # An empty value, which the handler is given as None.
        if kind is None or kind not in _ROW_TYPES:
            yield Refusal(
                codes.ACTIONS_TEST_INVALID,
                f"{where}.row.{column}",
                str(value),
                f"A value in row is held to its column's type on the model, one of "
                f"{', '.join(_ROW_TYPES)}, and {column} has none of them",
                f"Give {column} one of those types on the model, or remove it from "
                "row.",
            )
        elif (form := _misfit(kind, value)) is not None:
            yield Refusal(
                codes.ACTIONS_TEST_INVALID,
                f"{where}.row.{column}",
                str(value),
                f"{column} is {kind} on the model, and the api hands the "
                "policy a value of that type",
                f"Write {column}: {form}",
            )
    known = {*declared, *columns}
    for each in sorted(missing - known):
        rule = "missing: names a column of the row or a field of the action"
        yield unknown_name(f"{where}.missing", each, known, rule)
    totals = action.get("totals", {})
    for each in sorted(test.get("so_far", {}).keys() - totals.keys()):
        rule = f"so_far: names the totals of {name}"
        yield unknown_name(f"{where}.so_far", each, totals, rule)
    if both := sorted(missing & (row | test.get("fields", {}).keys())):
        yield Refusal(
            codes.ACTIONS_TEST_INVALID,
            f"{where}.missing",
            both[0],
            "A value is given or it is missing",
            f"Remove {both[0]} from missing, or from the values.",
        )
    if test["expect"].get("by") in _BEFORE_POLICY:
        return
    for kind, value in sorted(project.reads(action, person["roles"])):
        given = {
            "fields": test.get("fields", {}),
            "row": test.get("row", {}),
            "totals": test.get("so_far", {}),
        }.get(kind)
        if given is None or value in given or value in missing:
            continue
        key = {"fields": "fields", "row": "row", "totals": "so_far"}[kind]
        yield Refusal(
            codes.SCENARIOS_VALUE_MISSING,
            f"{where}.{key}",
            value,
            f"The policy {action['policy']} reads {value}, and the test does not say "
            "what it holds. Cerbos refuses without it, whatever the rule says",
            f"Add so_far: {{{value}: 0}}, or what counted before."
            if kind == "totals"
            else f"Add {value} under {key}, or say missing: [{value}] if you mean it.",
        )


def _start_faults(
    project: _Project, action: Mapping[str, Any], test: Mapping[str, Any]
) -> Iterator[Refusal]:
    """A row's key or a metric that the route refuses the press without, or with."""
    name = str(action["name"])
    where = place_of(name, test)
    record = project.record_types(action).get("type")
    attach = None if record is None else record.get("attach")
    if record is None:
        from_row = action.get("starts_from") != "nothing"
    else:
        from_row = attach is None
    key = key_of(test)
    # The route takes no empty key.
    if key == "" or (key is None) == from_row:
        yield Refusal(
            codes.ACTIONS_TEST_INVALID,
            f"{where}.row.key",
            key or "missing",
            f"{name} starts from a row" if from_row else f"{name} starts from no row",
            'row: {key: "1001"}' if from_row else "Remove row.key.",
        )
    metric = test.get("metric")
    if attach is None:
        if metric is not None:
            yield Refusal(
                codes.ACTIONS_TEST_INVALID,
                f"{where}.metric",
                str(metric),
                f"{name} writes on no metric, and the route takes none",
                "Remove metric.",
            )
        return
    known = project.metrics(attach)
    if metric is None:
        yield Refusal(
            codes.ACTIONS_TEST_INVALID,
            f"{where}.metric",
            "missing",
            f"{name} writes on a metric, so a press says which",
            f"Add metric: {min(known, default='<metric>')}.",
        )
    elif metric not in known:
        rule = "metric: is a metric's name, without its dataset, that the press takes"
        yield unknown_name(f"{where}.metric", metric, known, rule)


def _field_misfit(kind: str, value: object, budget: bool) -> str | None:
    """How to write a field's value, where this one does not fit the field's type, as
    Postgres holds it (record_fields_problem). A budget's number is exact decimal
    text, never a JSON number. None where it fits."""
    if kind == "number" and budget:
        if (
            isinstance(value, str)
            and _DECIMAL.fullmatch(value)
            and sum(map(str.isdigit, value)) <= _BUDGET_DIGITS
        ):
            return None
        return (
            f'"120000.25", a budget as exact decimal text in quotes, at most '
            f"{_BUDGET_DIGITS} digits."
        )
    if kind == "number":
        if isinstance(value, int | float) and not isinstance(value, bool):
            return None
        return "500, a number without quotes."
    if kind == "date":
        day = isinstance(value, str) and len(value) == 10 and _DAY.fullmatch(value)
        if day and _reads_as(date, day[0]):
            return None
        return '"2026-01-31", a date in quotes.'
    return _misfit("truefalse" if kind == "bool" else "text", value)


def _misfit(kind: str, value: Any) -> str | None:
    """How to write a row's value, where this one is not what the api would hand the
    policy for a column of this type, one of _ROW_TYPES (columnValue in
    action-row-scope.ts). None where it is."""
    text = value if isinstance(value, str) else None
    if kind == "number":
        if isinstance(value, bool) or not isinstance(value, int | float):
            return "500, a number without quotes."
        if abs(value) > SAFE_INTEGER and float(value).is_integer():
            return (
                "nothing, and list it under missing: the api leaves out a whole "
                "number this large."
            )
        return None
    if kind == "truefalse":
        return None if isinstance(value, bool) else "true or false, without quotes."
    if kind == "text":
        return None if text is not None else f'"{value}", as text in quotes.'
    if kind == "date":
        if text is not None and _DAY.fullmatch(text) and _reads_as(date, text[:10]):
            return None
        return '"2026-01-31", a date in quotes.'
    if text is not None and _INSTANT.fullmatch(text) and _reads_as(datetime, text):
        return None
    return '"2026-01-31T13:45:00Z", a time as the warehouse answers it.'


def _reads_as(kind: type[date], text: str) -> bool:
    try:
        kind.fromisoformat(text)
    except ValueError:
        return False
    return True


def _written(
    project: _Project, action: Mapping[str, Any], test: Mapping[str, Any], number: str
) -> Scenario:
    name = str(action["name"])
    person = person_of(project.people, name, test)
    assigned = person.get("assigned", {})
    listed = {
        column.rpartition(".")[2]
        for column in action.get("decide_on", {}).get("row", [])
    }
    key = key_of(test)
    metric = test.get("metric")
    types = project.columns(action)
    expect = test["expect"]
    return Scenario(
        name,
        place_of(name, test),
        {
            "id": number,
            "action": action,
            **project.record_types(action),
            "person": {
                "id": person["id"],
                "kind": person.get("kind", "person"),
                "roles": person["roles"],
                "assigned": assigned,
                # The api sends no address of a service account.
                "email": None
                if person.get("kind") == "service_account"
                else person.get("email"),
            },
            "via": test.get("via", "browser"),
            "datasets": project.datasets_of(action, metric),
            **({} if key is None else {"entity_key": key}),
            **({} if metric is None else {"attach_metric": metric}),
            "fields": test.get("fields", {}),
            # A date is its day, as the api reads one. A time is as written.
            "row": {
                column: value[:10] if types.get(column) == "date" else value
                for column, value in test.get("row", {}).items()
                # An empty value and one that is left out are the same to a policy.
                if column in listed and value is not None
            },
            "so_far": test.get("so_far", {}),
        },
        expect.get("outcome") != "refused",
        expect.get("by"),
        expect.get("rule"),
        tuple(
            sorted(
                value
                for kind, value in project.reads(action, person["roles"])
                if kind == "assigned"
                and value not in assigned
                and value not in CORE_ATTRIBUTES
            )
        ),
    )


def _unwritten(
    project: _Project,
    action: Mapping[str, Any],
    base: Scenario,
    test: Mapping[str, Any],
) -> Iterator[Scenario]:
    """What can be known from the files, made from a test that ends done: each changes
    one thing of it."""
    case = base.case
    person = case["person"]
    file = f"actions/{base.action}.yml"
    number = 0

    def made(
        what: str,
        by: str | None,
        says: str,
        suggestion: str,
        *,
        warns: bool = False,
        who: Mapping[str, Any] | None = None,
        **changes: Any,
    ) -> Scenario:
        nonlocal number
        number += 1
        if who is not None:
            changes["person"] = {**person, **who}
        return Scenario(
            base.action,
            f"{base.where} ({what})",
            {**case, **changes, "id": f"{case['id']}.{number}"},
            False,
            by,
            made_from=str(case["id"]),
            says=says,
            suggestion=suggestion,
            warns=warns,
        )

    # `everyone` asks no role, and the core refuses its service accounts itself.
    if not for_everyone(action):
        opening = roles_that_run(action)
        where, decides = f"roles: in {file}", SHARED_POLICY
        if runs_by_permission(action):
            app = action["target"]["app"]
            where = f"permissions.{action['target']['permission']} in apps/{app}.yml"
            decides = "access/policies/app_permission.yaml"
            yield made(
                "by a service account with its roles",
                "role",
                "Only a person runs an action on an app's operation",
                "Report it: the core refuses a service account itself.",
                who={"kind": "service_account", "email": None},
            )
        yield made(
            "by somebody with none of its roles",
            "role",
            f"Only the roles under {where} may run it",
            f"Correct {decides}, which decides who may.",
            # What else they hold stays, so only the action's roles are what they
            # lack. Without them the refusal could be for the dataset.
            who={
                "roles": [
                    *(
                        role
                        for role in person["roles"]
                        if role not in {*opening, "admin"}
                    ),
                    NO_ROLE,
                ]
            },
        )
        if "admin" not in opening:
            yield made(
                "by an administrator without its roles",
                "role",
                "An administrator without one of its roles may run it too, which is "
                "wider than its file says",
                f"Add admin under {where} if that is meant, or correct {decides}.",
                warns=True,
                who={"roles": ["admin"]},
            )
    if "records" not in action["target"]:
        for field in action["fields"]:
            within, value = field.get("within"), case["fields"].get(field["name"])
            if within is None or value is None:
                continue
            held = person["assigned"].get(within)
            # A number is a fault of the person, and holds no text.
            others = [
                each
                for each in (held if isinstance(held, list) else [])
                if each != value
            ]
            rule = f"{field['name']} is one of the person's own {within}"
            fix = f"Report it: the core holds {field['name']} to within: {within}."
            yield made(
                f"with a {field['name']} that is not theirs",
                "within",
                rule,
                fix,
                who={
                    "assigned": {
                        **person["assigned"],
                        within: others or [f"not_{value}"],
                    }
                },
            )
            left = {k: v for k, v in person["assigned"].items() if k != within}
            yield made(
                f"by somebody who was given no {within}",
                "within",
                rule,
                fix,
                who={"assigned": left},
            )
    reads = project.reads(action, person["roles"])
    for column in sorted(value for kind, value in reads if kind == "row"):
        if column not in case["row"]:
            continue
        yield made(
            f"with {column} masked",
            "missing_value",
            f"The policy reads {column}, and somebody it is masked for is refused",
            f"Take the guard on {column} out of {FOLDER}/{action['policy']}.yaml: "
            "a rule never says yes because it may not see.",
            row={key: value for key, value in case["row"].items() if key != column},
        )
    for field in action["fields"]:
        name = field["name"]
        if (
            field["type"] != "number"
            or "min" in field
            or ("fields", name) not in reads
            or name not in case["fields"]
        ):
            continue
        for number_typed in (0, -1):
            yield made(
                f"with {name}: {number_typed}",
                None,
                f"The policy limits {name} only from above, so {number_typed} passes",
                f"Give {name} a min: in {file}, such as min: 1.",
                fields={**case["fields"], name: number_typed},
            )


def missing_sides(
    root: Path, name: str, document: Mapping[str, Any]
) -> Iterator[Refusal]:
    """Which of its tests an action with a policy or a handler has not. Each case
    nobody writes starts from one that ends done."""
    policy = document.get("policy")
    if policy is None and "handler" not in document["target"]:
        return
    try:
        tests = read_tests(root, name)
        people = read_people(root)
    except RefusalError as error:
        if policy is None or error.refusals[0].code != codes.ACTIONS_TEST_MISSING:
            return  # Said where the file is read, or by actions.handler_untested.
        tests, people = [], {}
    path = root / FOLDER / f"{policy}.yaml"
    if policy is None:
        sides = {"done": any(map(ends_done, tests))}
    else:
        sides = {
            "done": any("who" in test and ends_done(test) for test in tests),
            "refused": any(
                "who" in test
                and test["who"] in people
                and (
                    # semantic_rules says where the policy is not there.
                    not path.is_file()
                    or refusal_proves(root, path, people[test["who"]], test)
                )
                # An action for everyone refuses a service account without its policy.
                and (
                    not for_everyone(document)
                    or people[test["who"]].get("kind", "person") == "person"
                )
                for test in tests
            ),
        }
    expect = {"done": "{outcome: done}", "refused": "{outcome: refused, by: policy}"}
    for side, there in sides.items():
        if there:
            continue
        yield Refusal(
            codes.SCENARIOS_MISSING,
            tests_path(name),
            f"no test ends {side}" if side == "done" else "no test is refused",
            f"The policy {policy} has a test for both answers, and none is "
            + ("allowed" if side == "done" else "refused by it")
            if policy is not None
            else f"{name} has a test in which its handler ends done",
            f"Add one with expect: {expect[side]}"
            + (f" and a who: from {PEOPLE}" if policy is not None else "")
            + (
                " that has every value the policy reads"
                if policy is not None and side == "refused"
                else ""
            )
            + "; mb help actions has an example.",
        )


def verdicts(
    asked: Sequence[Scenario], answers: Mapping[str, Mapping[str, Any]]
) -> Iterator[Found]:
    """Where the api's decision differs from what a test says."""
    failed = set()
    for each in asked:
        # What is made from a test that fails says nothing new.
        if each.made_from in failed:
            continue
        refusal = _verdict(each, answers[each.case["id"]])
        if refusal is not None:
            failed.add(each.case["id"])
            yield Found(each.action, refusal, each.warns)


def _verdict(each: Scenario, answer: Mapping[str, Any]) -> Refusal | None:
    if "undecided" in answer:
        return Refusal(
            codes.SCENARIOS_FAILED,
            each.where,
            "undecided",
            f"Cerbos gave no answer to the question {answer['undecided']}, and the api "
            "refuses then too",
            "Run mb check, and correct the policy that cerbos_compile names.",
        )
    allowed = bool(answer["allowed"])
    by = None if allowed else str(answer["by"])
    if each.made_from is not None:
        # A role refuses by its own answer, not by a dataset they may not query.
        other = by == "role" and answer["reason"] != "run_not_allowed"
        if not allowed and each.by in (None, by) and not other:
            return None
        return Refusal(
            codes.SCENARIOS_WRONG_REASON
            if not allowed and not each.warns
            else codes.SCENARIOS_FAILED,
            each.where,
            "allowed" if allowed else f"refused by {by}",
            each.says,
            each.suggestion,
        )
    if allowed and each.allowed:
        return None
    if (
        allowed
        and each.by == "field"
        and "records" not in each.case["action"]["target"]
    ):
        return Refusal(
            codes.SCENARIOS_FAILED,
            f"{each.where}.expect.outcome",
            "allowed",
            "The test expects a field to be refused, and the decision allows it. A "
            "number outside min and max and an option not listed are refused by "
            "Postgres, after the decision",
            "Remove the test: no test here shows that refusal. Do not change the "
            "policy for it.",
        )
    if allowed:
        return Refusal(
            codes.SCENARIOS_FAILED,
            f"{each.where}.expect.outcome",
            "allowed",
            f"The test expects it to be refused by {each.by}",
            "Correct the rule, or what the test expects.",
        )
    said = _said(each, answer)
    if each.allowed:
        return Refusal(
            codes.SCENARIOS_FAILED,
            f"{each.where}.expect.outcome",
            f"refused by {by}",
            f"The test expects it to be allowed. {said}",
            "Correct the action, its policy or the test.",
        )
    if by != each.by:
        return Refusal(
            codes.SCENARIOS_WRONG_REASON,
            f"{each.where}.expect.by",
            by,
            f"The test says by: {each.by}, so it proves something else. {said}",
            f"Give the values that {each.by} refuses, or write by: {by}.",
        )
    if each.rule is not None and answer.get("rule") != each.rule:
        return Refusal(
            codes.SCENARIOS_WRONG_REASON,
            f"{each.where}.expect.rule",
            answer.get("rule") or "no named rule",
            f"The test says rule: {each.rule}. {said}",
            "Name the rule that refuses it: one with a name and an output.",
        )
    return None


def _said(each: Scenario, answer: Mapping[str, Any]) -> str:
    """What refused it, in the words the person gets, and what is known beside it."""
    if answer["reason"] == "dataset_not_queryable":
        about = ", ".join(str(one["name"]) for one in each.case["datasets"])
        return f"They may not query what the action is about: {about or 'no dataset'}."
    rule = f" ({answer['rule']})" if "rule" in answer else ""
    said = f"They read: {answer['message']}{rule}"
    if answer["by"] == "policy" and each.unassigned:
        # A fact and not the cause: the policy may have refused for another reason.
        said = (
            f"The policy said no. This person has no value for "
            f"{', '.join(each.unassigned)}. {said}"
        )
    return said
