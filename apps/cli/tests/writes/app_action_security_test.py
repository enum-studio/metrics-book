"""An action whose target is an app's operation: what `mb check` refuses, what `mb
build` writes for the api, and the one key it needs."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from testkit.cerbos import Cerbos
from testkit.projects import project
from typer.testing import CliRunner
from writes_support import write

from metrics_book.action_scenarios import scenarios
from metrics_book.cli import app as mb
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError, validate
from metrics_book.project.action_kinds import action_facts, load_declared_action
from metrics_book.project.action_sends import NoEnvelopeError, app_body
from metrics_book.project.app_operations import app_operation_digest, load_app_operation
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.writes import connection_names
from metrics_book.secrets import SecretsError, load_manifest
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.writes import check_writes

KEY = "CONNECTION__PURCHASING__SIGNING_KEY"
APP: dict[str, Any] = {
    "label": "Purchasing",
    "owner": "supply@example.com",
    "contract": "trial-1",
    "origin": "https://purchasing.example.com",
    "permissions": {
        "edit_orders": {"label": "Edit orders", "roles": ["buyer"], "writes": True},
        "close_books": {"label": "Close books", "roles": ["finance"], "writes": True},
    },
    "attributes": ["markets", "seniority"],
    "screens": {
        "orders": {"label": "Orders", "path": "/orders", "permission": "edit_orders"}
    },
    "operations": {
        "approve_order": {
            "path": "/metrics-book/operations/approve_order",
            "object": "purchase_order",
            "permission": "edit_orders",
        }
    },
    "actions": ["approve_order"],
}
ACTION: dict[str, Any] = {
    "label": "Approve order",
    "target": {"app": "purchasing", "operation": "approve_order"},
}


def secret(name: str) -> dict[str, Any]:
    return {
        "name": name,
        "used_by": ["jobs"],
        "description": "Made up for a test",
        "required": True,
        "rotate_days": 90,
    }


@pytest.fixture
def root(tmp_path: Path) -> Path:
    made: Path = project(tmp_path / "project", template="ecommerce")
    write(made, "apps/purchasing.yml", APP)
    write(made, "actions/approve_order.yml", ACTION)
    write(made, "secrets.yml", [secret(KEY)])
    return made


def codes(root: Path) -> list[str]:
    semantic = root / "semantic"
    return [each.code for each in check_writes(semantic, read_repo(semantic))]


def test_a_label_and_a_target_are_a_whole_action(root: Path) -> None:
    assert codes(root) == []


@pytest.mark.parametrize(
    ("key", "value", "says"),
    [
        ("roles", ["buyer"], "has no roles"),
        ("roles", "everyone", "has no roles"),
        ("entity", "orders.order_id", "has no entity"),
        ("reads", ["orders"], "reads is written from_row"),
        ("uses", ["approve_order"], "do not belong"),
        ("does", "read", "do not belong"),
        ("limits", {"calls": 3}, "do not belong"),
        ("owners", True, "do not belong"),
        ("result", [{"name": "ok", "type": "bool"}], "do not belong"),
        ("target", {**ACTION["target"], "handler": "approve"}, "no handler"),
        ("target", {**ACTION["target"], "connection": "crm"}, "no connection"),
    ],
)
def test_a_key_that_an_app_answers_for_itself_is_refused(
    key: str, value: object, says: str
) -> None:
    with pytest.raises(ProjectError, match=says):
        validate("actions/approve_order.yml", {**ACTION, key: value}, "action")


def test_a_policy_decides_on_fields_and_never_on_a_row() -> None:
    fields = [{"name": "amount", "type": "number", "required": True, "min": 0}]
    known = {**ACTION, "fields": fields, "policy": "approve"}
    validate("a.yml", {**known, "decide_on": {"fields": ["amount"]}}, "action")
    with pytest.raises(ProjectError, match="decide_on has no row"):
        validate("a.yml", {**known, "decide_on": {"row": ["a.b"]}}, "action")


def test_every_other_action_still_names_its_roles_and_fields() -> None:
    target = {"connection": "crm", "operation": "create_task"}
    whole = {"label": "x", "entity": "a.b", "target": target}
    whole |= {"roles": ["a"], "fields": []}
    validate("a.yml", whole, "action")
    for key in ("roles", "fields", "entity"):
        with pytest.raises(ProjectError):
            validate("a.yml", {k: v for k, v in whole.items() if k != key}, "action")


@pytest.mark.parametrize(
    ("target", "code"),
    [
        ({"app": "purchasin", "operation": "approve_order"}, "actions.unknown_app"),
        ({"app": "purchasing", "operation": "aprove"}, "actions.unknown_operation"),
    ],
)
def test_an_unknown_app_or_operation_is_named(
    root: Path, target: dict[str, str], code: str
) -> None:
    write(root, "actions/approve_order.yml", {**ACTION, "target": target})
    assert code in codes(root)


def test_an_app_that_lists_actions_lists_this_one(root: Path) -> None:
    write(root, "apps/purchasing.yml", {**APP, "actions": []})
    assert codes(root) == ["actions.app_unlisted"]
    unlisted = {key: value for key, value in APP.items() if key != "actions"}
    write(root, "apps/purchasing.yml", unlisted)
    assert codes(root) == []


def test_the_key_is_declared_and_no_other_name_of_an_app_is(root: Path) -> None:
    assert connection_names(root) == (KEY,)
    assert has_connection_actions(root)
    grant = "SYNC_GRANT_DATABASE_URL"
    assert next(s for s in load_manifest(root).secrets if s.name == grant).required
    write(root, "secrets.yml", [])
    assert codes(root) == ["actions.secret_undeclared"]
    write(root, "secrets.yml", [secret("CONNECTION__PURCHASING__TOKEN")])
    with pytest.raises(SecretsError):
        load_manifest(root)
    # Without the action nothing is signed, so nothing holds the key.
    (root / "actions/approve_order.yml").unlink()
    write(root, "secrets.yml", [secret(KEY)])
    with pytest.raises(SecretsError):
        load_manifest(root)


def test_the_build_writes_who_may_run_it_from_the_permission(root: Path) -> None:
    catalog = json.loads(page_catalog_json(root))
    [action] = [each for each in catalog["actions"] if each["name"] == "approve_order"]
    assert action == {
        "name": "approve_order",
        "label": "Approve order",
        "fields": [],
        "roles": [],
        "target": {
            "app": "purchasing",
            "operation": "approve_order",
            "label": "Purchasing",
            "object": "purchase_order",
            "permission": "edit_orders",
            "roles": ["buyer"],
            "sensitive": False,
            "digest": app_operation_digest("purchasing", APP, "approve_order"),
        },
    }
    declared = load_declared_action(root, "approve_order")
    assert (
        declared.operation("purchasing", "approve_order").digest
        == (action["target"]["digest"])
    )
    assert action_facts(ACTION, {}) == {
        "does": "update",
        "starts_from": "key",
        "uses": ["purchasing.approve_order"],
    }


@pytest.mark.parametrize(
    "change",
    [
        {"origin": "https://other.example.com"},
        {"attributes": ["markets"]},
        *(
            {"operations": {"approve_order": {**APP["operations"][name], key: value}}}
            for name in ("approve_order",)
            for key, value in (("path", "/other"), ("permission", "close_books"))
        ),
    ],
)
def test_any_change_to_the_operation_is_another_digest(change: dict[str, Any]) -> None:
    before = app_operation_digest("purchasing", APP, "approve_order")
    assert app_operation_digest("purchasing", {**APP, **change}, "approve_order") != (
        before
    )


def permitted(**change: Any) -> dict[str, Any]:
    """The app with its operation's permission changed."""
    held = {**APP["permissions"]["edit_orders"], **change}
    return {**APP, "permissions": {**APP["permissions"], "edit_orders": held}}


@pytest.mark.parametrize(
    "change",
    [
        {"roles": []},
        {"roles": ["lead"]},
        {"writes": False},
        {"sensitive": True},
        {"policy": "own_desk"},
    ],
)
def test_who_holds_the_permission_is_in_the_digest(change: dict[str, Any]) -> None:
    before = app_operation_digest("purchasing", APP, "approve_order")
    assert app_operation_digest("purchasing", permitted(**change), "approve_order") != (
        before
    )


ORDER = "fct_orders_base__orders.order_id"


def keyed(**change: Any) -> dict[str, Any]:
    """The app whose operation takes the key of a row of ours."""
    entry = {**APP["operations"]["approve_order"], "entity": ORDER}
    return {**APP, "operations": {"approve_order": {**entry, **change}}}


def test_the_entity_and_what_it_unmasks_are_in_the_digest() -> None:
    digests = {
        app_operation_digest("purchasing", app, "approve_order")
        for app in (
            APP,
            keyed(),
            keyed(entity="orders.reference"),
            keyed(unmask=["pii"]),
            keyed(unmask=["pii", "pay"]),
        )
    }
    assert len(digests) == 5


def test_the_build_writes_the_entity_of_the_operation_on_the_action(
    root: Path,
) -> None:
    write(root, "apps/purchasing.yml", keyed())
    [action] = [
        each
        for each in json.loads(page_catalog_json(root))["actions"]
        if each["name"] == "approve_order"
    ]
    # The action's own file still takes none: the operation says what its key is.
    assert action["entity"] == ORDER
    assert "unmask" not in action["target"]
    assert action["target"]["digest"] == app_operation_digest(
        "purchasing", keyed(), "approve_order"
    )


def test_a_row_actions_cases_ask_the_permission_and_the_rows_dataset(
    root: Path,
) -> None:
    write(root, "apps/purchasing.yml", keyed())
    people = {"buyer": {"roles": ["buyer", "viewer"]}, "reader": {"roles": ["viewer"]}}
    write(root, "tests/people.yml", people)
    row = {"row": {"key": "1001"}}
    cases = [
        {
            "name": "a buyer approves",
            "who": "buyer",
            **row,
            "expect": {"outcome": "done"},
        },
        {
            "name": "a reader may not",
            "who": "reader",
            **row,
            "expect": {"outcome": "refused", "by": "role"},
        },
    ]
    write(root, "tests/actions/approve_order.yml", cases)
    asked, faults, unknown = scenarios(root, ["approve_order"])
    assert (faults, unknown) == ([], [])
    allowed, refused = [each for each in asked if not each.made_from]
    assert (allowed.allowed, refused.allowed, refused.by) == (True, False, "role")
    # The key is a row's now, so whoever may not query what it is of is refused.
    names = [each["name"] for each in allowed.case["datasets"]]
    assert names
    assert allowed.case["entity_key"] == "1001"


def test_the_order_of_the_roles_is_not_in_the_digest() -> None:
    one, other = (
        app_operation_digest("purchasing", permitted(roles=roles), "approve_order")
        for roles in (["buyer", "lead"], ["lead", "buyer"])
    )
    assert one == other


def test_the_envelope_carries_the_contracts_claims_and_no_address(root: Path) -> None:
    operation = load_app_operation(root, "purchasing", "approve_order", {})
    body = operation.envelope(
        stack="https://metrics.example.com",
        send_id="send-1",
        person="person-1",
        assigned={
            "markets": ["DK"],
            "seniority": 3,
            "region": ["north"],
            "email": ["ida@example.com"],
        },
        key="PO-1042",
        fields='{"amount": 12345678901234567.89}',
    )
    assert b"12345678901234567.89" in body
    said = json.loads(body)
    said.pop("fields")
    assert said == {
        "contract": "trial-1",
        "stack": "https://metrics.example.com",
        "origin": "https://purchasing.example.com",
        "operation": "approve_order",
        "permission": "edit_orders",
        "id": "send-1",
        # A number is told to no app, and a name its file does not list to nobody.
        "person": {"id": "person-1", "attributes": {"markets": ["DK"]}},
        "key": "PO-1042",
    }


def test_the_body_says_guest_of_a_guest_alone(root: Path) -> None:
    operation = load_app_operation(root, "purchasing", "approve_order", {})

    def body(kind: str, person: str, key: str | None = "PO-1") -> Any:
        said = app_body(
            operation,
            {"PUBLIC_BASE_URL": "https://metrics.example.com"},
            send_id="send-1",
            kind=kind,
            person=person,
            assigned={"markets": ["DK"]},
            key=key,
            fields="{}",
        )
        return json.loads(said)["person"]

    who = "guest:8f14e45f-ceea-467f-a0e6-4d0b8d2f5a11"
    assert body("anonymous", who) == {
        "id": who,
        "name": "Guest",
        "guest": True,
        "attributes": {},
    }
    assert body("person", "person-1") == {
        "id": "person-1",
        "attributes": {"markets": ["DK"]},
    }
    for kind, person, key in (
        ("anonymous", "anonymous", "PO-1"),
        ("anonymous", who, None),
        ("service_account", who, "PO-1"),
    ):
        with pytest.raises(NoEnvelopeError):
            body(kind, person, key)


def test_a_deployment_names_its_own_origin_and_the_digest_stays(root: Path) -> None:
    here = load_app_operation(root, "purchasing", "approve_order", {})
    there = load_app_operation(
        root,
        "purchasing",
        "approve_order",
        {"APP_ORIGINS": "purchasing=https://staging.example.com"},
    )
    assert there.origin == "https://staging.example.com"
    assert there.digest == here.digest


def test_the_cases_nobody_writes_ask_the_permission_and_only_people(
    root: Path,
) -> None:
    write(root, "tests/people.yml", {"buyer": {"roles": ["buyer"]}})
    case = {
        "name": "a buyer approves",
        "who": "buyer",
        "row": {"key": "PO-1"},
        "expect": {"outcome": "done"},
    }
    write(root, "tests/actions/approve_order.yml", [case])
    asked, faults, people = scenarios(root, ["approve_order"])
    assert (faults, people) == ([], [])
    made = {each.where.partition(" (")[2]: each for each in asked if each.made_from}
    account = made["by a service account with its roles)"]
    assert account.case["person"]["kind"] == "service_account"
    assert "by somebody with none of its roles)" in made
    assert "apps/purchasing.yml" in made["by somebody with none of its roles)"].says


def test_can_asks_for_the_permission_and_refuses_an_account(
    root: Path, testkit_cerbos: Cerbos, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(root)

    def can(*args: str) -> tuple[int, dict[str, Any]]:
        result = CliRunner().invoke(
            mb, ["actions", "can", "approve_order", *args, "--json"]
        )
        return result.exit_code, json.loads(result.stdout)

    code, yes = can("--role", "buyer")
    assert (code, yes["allowed"]) == (0, True)
    assert [each["action"] for each in yes["questions"]] == ["hold"]
    # Neither another permission of the app nor the administrator's role opens it.
    for role in ("finance", "admin"):
        code, no = can("--role", role)
        assert (code, no["decided_by"]) == (1, "permission")
    code, no = can("--role", "buyer", "--service-account")
    assert (code, no["allowed"]) == (1, False)


def write_desk_policy(root: Path, name: str, desk: str) -> None:
    """An action's policy that lets in who was given this desk."""
    write_submit_policy(root, name, f'"{desk}" in P.attr.desks')


def write_submit_policy(root: Path, name: str, expr: str) -> None:
    """An action's policy that lets in whoever `expr` holds for."""
    policy = root / f"access/policies/actions/{name}.yaml"
    policy.parent.mkdir(parents=True, exist_ok=True)
    rule = {
        "actions": ["submit"],
        "effect": "EFFECT_ALLOW",
        "roles": ["*"],
        "condition": {"match": {"expr": expr}},
    }
    policy.write_text(
        yaml.safe_dump(
            {
                "apiVersion": "api.cerbos.dev/v1",
                "resourcePolicy": {
                    "resource": "action",
                    "version": name,
                    "rules": [rule],
                },
            }
        )
    )


def write_desk_suite(root: Path, name: str, desk: str) -> None:
    """The policy's own test, with a person it lets in and one it refuses."""
    answers = {"let_in": "EFFECT_ALLOW", "refused": "EFFECT_DENY"}
    write(
        root,
        f"access/tests/{name}_test.yaml",
        {
            "name": name,
            "principals": {
                who: {
                    "id": who,
                    "roles": ["buyer"],
                    "attr": {
                        "principal_kind": "person",
                        "desks": [desk] if who == "let_in" else [],
                    },
                }
                for who in answers
            },
            "resources": {
                "order": {"kind": "action", "id": "order", "policyVersion": name}
            },
            "tests": [
                {
                    "name": "Each answer",
                    "input": {
                        "principals": [*answers],
                        "resources": ["order"],
                        "actions": ["submit"],
                    },
                    "expected": [
                        {
                            "principal": who,
                            "resource": "order",
                            "actions": {"submit": answer},
                        }
                        for who, answer in answers.items()
                    ],
                }
            ],
        },
    )


def can_approve(*args: str) -> dict[str, Any]:
    command = ["actions", "can", "approve_order", "--role", "buyer", *args]
    said: dict[str, Any] = json.loads(
        CliRunner().invoke(mb, [*command, "--json"]).stdout
    )
    return said


def test_can_asks_the_permissions_own_policy_too(
    root: Path, testkit_cerbos: Cerbos, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(root, "apps/purchasing.yml", permitted(policy="own_desk"))
    write_desk_policy(root, "own_desk", "north")
    write_desk_suite(root, "own_desk", "north")
    [action] = [
        each
        for each in json.loads(page_catalog_json(root))["actions"]
        if each["name"] == "approve_order"
    ]
    assert action["target"]["policy"] == "own_desk"
    monkeypatch.chdir(root)

    yes = can_approve("--attr", "desks=north")
    assert (yes["allowed"], len(yes["questions"])) == (True, 2)
    assert [each["action"] for each in yes["questions"]] == ["hold", "submit"]
    no = can_approve("--attr", "desks=south")
    assert (no["allowed"], no["decided_by"], no["policy"]) == (
        False,
        "permission",
        "own_desk",
    )
    # A value nobody gave is asked for, not taken for a no.
    left_out = can_approve()
    assert left_out["allowed"] is None
    assert left_out["missing"] == ["--attr desks=<values>"]


def test_can_tells_the_permissions_policy_from_the_actions_own(
    root: Path, testkit_cerbos: Cerbos, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Both are asked `submit`, each with an answer of its own.
    write(root, "apps/purchasing.yml", permitted(policy="own_desk"))
    write_desk_policy(root, "own_desk", "north")
    write_desk_policy(root, "approvals", "south")
    write(root, "actions/approve_order.yml", {**ACTION, "policy": "approvals"})
    monkeypatch.chdir(root)

    yes = can_approve("--attr", "desks=north,south")
    assert [each["action"] for each in yes["questions"]] == ["hold", "submit", "submit"]
    assert (yes["allowed"], yes["policy"]) == (True, "approvals")
    for desk, by, policy in (
        ("south", "permission", "own_desk"),
        ("north", "policy", "approvals"),
    ):
        no = can_approve("--attr", f"desks={desk}")
        assert (no["allowed"], no["decided_by"], no["policy"]) == (False, by, policy)


def test_can_gives_a_policy_the_entity_of_the_operation(
    root: Path, testkit_cerbos: Cerbos, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The api sends it as R.attr.entity, so a rule may read it.
    write(root, "apps/purchasing.yml", keyed())
    write(root, "actions/approve_order.yml", {**ACTION, "policy": "approvals"})
    write_submit_policy(root, "approvals", f'R.attr.entity == "{ORDER}"')
    monkeypatch.chdir(root)

    said = can_approve()

    assert (said["allowed"], said["policy"]) == (True, "approvals")


def test_a_file_that_reads_wrongly_is_no_crash_of_the_secrets(root: Path) -> None:
    (root / "actions/broken.yml").write_text(yaml.safe_dump({"target": "purchasing"}))
    assert connection_names(root) == (KEY,)
