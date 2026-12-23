"""An action says what it does, and `mb check` holds it to that."""

import json
from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
import yaml
from writes_support import ENTITY, declarations, write

from metrics_book.checks.semantic import is_semantic_input
from metrics_book.semantic_rules.aml import AmlBlock, read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

WHY = "The tasks are the same for every market."
MARKET = {
    "name": "market",
    "type": "choice",
    "options": ["DK", "SE"],
    "within": "markets",
    "required": True,
}


def blocks_of(root: Path, *attributes: str) -> Sequence[AmlBlock]:
    """The project's datasets, each narrowed by the named assigned values."""
    rules = tuple((ENTITY, attribute) for attribute in attributes)
    return [
        replace(block, row_rules=rules) if block.kind == "dataset" else block
        for block in read_repo(root / "semantic")
    ]


def action(root: Path, **changes: Any) -> None:
    document = {**declarations()["actions/create_task.yml"], **changes}
    write(
        root,
        "actions/create_task.yml",
        {key: value for key, value in document.items() if value is not None},
    )


def operation(root: Path, method: str = "POST", **changes: Any) -> None:
    document = declarations()["connections/crm.yml"]
    document["allow"] = [
        {"operation": "create_task", "method": method, "path": "/tasks", **changes}
    ]
    write(root, "connections/crm.yml", document)


def found(root: Path, *attributes: str) -> list[Problem]:
    return check_writes(root / "semantic", blocks_of(root, *attributes))


def codes(root: Path, *attributes: str) -> list[str]:
    return [problem.code for problem in found(root, *attributes)]


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
def test_a_read_that_reaches_a_write_is_refused(declared: Path, method: str) -> None:
    operation(declared, method)
    action(declared, does="read")
    [problem] = [p for p in found(declared) if p.code == "actions.read_writes"]
    assert (problem.field, problem.value) == ("target.operation", "create_task")
    assert "reads: true" in problem.rule and "connections/crm.yml" in problem.suggestion


def test_a_read_uses_a_get_or_a_post_that_says_it_reads(declared: Path) -> None:
    action(declared, does="read")
    operation(declared, "GET", path="/tasks/{entity_key}")
    assert codes(declared) == []
    operation(declared, "POST", reads=True)
    assert codes(declared) == []


@pytest.mark.parametrize("method", ["GET", "PUT", "PATCH", "DELETE"])
def test_only_a_post_says_that_it_reads(declared: Path, method: str) -> None:
    operation(declared, method, reads=True)
    assert "connections.invalid" in codes(declared)


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
def test_only_a_get_says_that_it_changes_something(declared: Path, method: str) -> None:
    operation(declared, method, reads=False)
    assert "connections.invalid" in codes(declared)


@pytest.mark.parametrize(
    "method,says,reading,writing",
    [
        ("GET", {}, [], ["actions.write_reads"]),
        ("GET", {"reads": False}, ["actions.read_writes"], []),
        ("POST", {}, ["actions.read_writes"], []),
        # Stricter since the rule is one for every action that changes something:
        # nothing it uses may write, so this is refused like the GET.
        ("POST", {"reads": True}, [], ["actions.write_reads"]),
    ],
)
def test_a_get_reads_and_a_post_writes_unless_the_connection_says_otherwise(
    declared: Path,
    method: str,
    says: dict[str, bool],
    reading: list[str],
    writing: list[str],
) -> None:
    operation(declared, method, **says)
    # What narrows the call is another test's, for a read as for a write.
    action(declared, does="read")
    assert [c for c in codes(declared) if c != "actions.unscoped"] == reading
    for does in ("create", "update", "delete"):
        action(declared, does=does, confirm=True)
        assert [c for c in codes(declared) if c != "actions.unscoped"] == writing


def test_a_read_through_a_changing_get_says_which_line_to_remove(
    declared: Path,
) -> None:
    operation(declared, "GET", reads=False)
    action(declared, does="read")
    [problem] = [p for p in found(declared) if p.code == "actions.read_writes"]
    assert "remove reads: false" in problem.suggestion


def test_a_write_through_one_get_names_the_line_that_allows_it(declared: Path) -> None:
    operation(declared, "GET")
    [problem] = [p for p in found(declared) if p.code == "actions.write_reads"]
    assert (problem.field, problem.value) == ("target.operation", "create_task")
    assert "reads: false" in problem.suggestion
    assert "connections/crm.yml" in problem.suggestion


def test_a_write_through_a_reading_post_says_which_line_to_take_off(
    declared: Path,
) -> None:
    operation(declared, "POST", reads=True)
    action(declared, does="update", confirm=True)
    [problem] = [p for p in found(declared) if p.code == "actions.write_reads"]
    assert (problem.field, problem.value) == ("target.operation", "create_task")
    assert "take reads: true off create_task" in problem.suggestion


def test_an_operation_that_writes_and_is_never_sent_allows_nothing(
    declared: Path,
) -> None:
    """An action without a handler sends the operation in target alone."""
    crm = declarations()["connections/crm.yml"]
    crm["allow"] = [
        {"operation": "create_task", "method": "GET", "path": "/tasks"},
        {"operation": "remove", "method": "DELETE", "path": "/tasks"},
    ]
    write(declared, "connections/crm.yml", crm)
    action(declared, does="update", confirm=True, uses=["create_task", "remove"])
    [problem] = [p for p in found(declared) if p.code == "actions.write_reads"]
    assert (problem.field, problem.value) == ("target.operation", "create_task")
    assert "the one it sends only reads: crm.create_task" in problem.rule


def test_uses_opens_no_write_and_no_second_connection(declared: Path) -> None:
    crm = declarations()["connections/crm.yml"]
    crm["allow"] = [
        {"operation": "create_task", "method": "GET", "path": "/tasks/{entity_key}"},
        {"operation": "remove", "method": "DELETE", "path": "/tasks/{entity_key}"},
    ]
    write(declared, "connections/crm.yml", crm)
    books = {
        **crm,
        "secret_names": ["CONNECTION__BOOKS__TOKEN"],
        "allow": [{"operation": "add_item", "method": "POST", "path": "/items"}],
    }
    write(declared, "connections/books.yml", books)
    manifest = yaml.safe_load((declared / "secrets.yml").read_text())
    write(
        declared,
        "secrets.yml",
        [*manifest, {**manifest[-1], "name": "CONNECTION__BOOKS__TOKEN"}],
    )
    action(declared, does="read", uses=["create_task"])
    assert codes(declared) == []
    action(declared, does="read", uses=["create_task", "crm.remove"])
    assert codes(declared) == ["actions.read_writes"]
    action(declared, does="read", uses=["create_task", "books.add_item"])
    assert codes(declared) == ["actions.read_writes", "actions.unknown_operation"]
    action(declared, uses=["create_task", "books.add_item"])
    assert sorted(codes(declared)) == [
        "actions.unknown_operation",
        "actions.write_reads",
    ]
    action(declared, does="read", uses=["crm.remov"])
    assert codes(declared) == ["actions.unknown_operation"] * 2


@pytest.mark.parametrize("does", ["create", "read"])
def test_nothing_to_narrow_it_needs_a_reason(declared: Path, does: str) -> None:
    changing = {} if does == "read" else {"reads": False}
    operation(declared, "GET", **changing)
    action(declared, does=does, entity=None)
    [problem] = found(declared, "markets")
    assert (problem.code, problem.field) == ("actions.unscoped", "entity")
    assert "within: markets" in problem.suggestion
    action(declared, does=does, entity=None, unscoped=WHY)
    assert codes(declared, "markets") == []
    # Sent by the path of a GET, so the service can apply it.
    operation(declared, "GET", path="/tasks/{market}", **changing)
    action(declared, does=does, entity=None, fields=[MARKET])
    assert codes(declared, "markets") == []


@pytest.mark.parametrize("method", ["GET", "DELETE"])
@pytest.mark.parametrize("entity", [ENTITY, None])
def test_a_value_the_service_never_gets_narrows_nothing(
    declared: Path, method: str, entity: str | None
) -> None:
    changing = {"reads": False} if method == "GET" else {}
    operation(declared, method, **changing)
    action(declared, does="create", entity=entity, fields=[MARKET], confirm=True)
    [problem] = found(declared, "markets")
    assert problem.code == "actions.unscoped"
    assert f"{method} sends no body" in problem.suggestion
    assert "Put {market} in the path of create_task" in problem.suggestion
    # One of two fields that hold the same value is enough.
    operation(declared, method, path="/tasks/{market}", **changing)
    second = {**MARKET, "name": "other"}
    action(
        declared, does="create", entity=entity, fields=[MARKET, second], confirm=True
    )
    assert codes(declared, "markets") == []


@pytest.mark.parametrize("does", ["create", "read"])
def test_a_value_in_the_body_reaches_the_service(declared: Path, does: str) -> None:
    operation(declared, "POST", **({"reads": True} if does == "read" else {}))
    action(declared, does=does, entity=None, fields=[MARKET])
    assert codes(declared, "markets") == []


def test_a_read_of_a_row_sends_which_row_it_is(declared: Path) -> None:
    operation(declared, "GET")
    action(declared, does="read")
    [problem] = found(declared, "markets")
    assert (problem.code, problem.field) == ("actions.unscoped", "entity")
    assert "{entity_key} in the path of create_task" in problem.suggestion
    # A within that the path leaves out reaches the service no more than the key.
    action(declared, does="read", fields=[MARKET])
    assert codes(declared, "markets") == ["actions.unscoped"]
    operation(declared, "GET", path="/tasks/{market}")
    assert codes(declared, "markets") == []
    action(declared, does="read")
    operation(declared, "GET", path="/tasks/{entity_key}")
    assert codes(declared, "markets") == []
    # The body of a POST has the key.
    operation(declared, "POST", reads=True)
    assert codes(declared, "markets") == []
    operation(declared, "GET")
    action(declared, does="read", unscoped=WHY)
    assert codes(declared, "markets") == []


@pytest.mark.parametrize(
    "does,entity,path",
    [
        ("read", ENTITY, "/tasks/{entity_key}"),
        ("read", None, "/tasks/{market}"),
        ("create", ENTITY, "/tasks/{market}"),
        ("create", None, "/tasks/{market}"),
    ],
)
def test_every_operation_under_uses_is_narrowed_and_not_the_target_alone(
    declared: Path, does: str, entity: str | None, path: str
) -> None:
    crm = declarations()["connections/crm.yml"]
    target = {"operation": "create_task", "method": "GET", "path": path}
    if does != "read":
        target["reads"] = False
    more = {"operation": "more", "method": "GET", "path": "/more"}
    crm["allow"] = [target, more]
    write(declared, "connections/crm.yml", crm)
    fields = [MARKET] if "market" in path else []
    changes: dict[str, Any] = {"does": does, "entity": entity, "fields": fields}
    action(declared, **changes)
    assert codes(declared, "markets") == []
    action(declared, **changes, uses=["create_task", "more"])
    [problem] = found(declared, "markets")
    assert problem.code == "actions.unscoped" and " more" in problem.suggestion
    action(declared, **changes, uses=["create_task", "more"], unscoped=WHY)
    assert codes(declared, "markets") == []


def test_a_create_covers_every_value_its_rows_are_narrowed_by(declared: Path) -> None:
    operation(declared)
    action(declared, does="create")
    assert codes(declared) == []
    assert [p.suggestion.split(" to ")[0] for p in found(declared, "markets")] == [
        "Add within: markets"
    ]
    action(declared, does="create", fields=[MARKET])
    assert codes(declared, "markets") == []
    [problem] = found(declared, "markets", "brands")
    assert problem.code == "actions.unscoped" and "brands" in problem.suggestion
    action(declared, does="create", unscoped=WHY)
    assert codes(declared, "markets", "brands") == []


def test_within_names_an_assigned_value_of_the_project(declared: Path) -> None:
    operation(declared)
    action(declared, fields=[{**MARKET, "within": "market"}])
    [problem] = found(declared, "markets")
    assert (problem.code, problem.value) == ("actions.within_unknown", "market")
    assert problem.suggestion == "markets"
    # What the core says of a person is nobody's assigned value, and a comment in
    # a policy reads nothing.
    for name in ("principal_kind", "department"):
        action(declared, fields=[{**MARKET, "within": name}])
        assert "actions.within_unknown" in codes(declared)
    write(
        declared,
        "access/policies/mine.yaml",
        {"rules": [{"condition": {"match": {"expr": '"hr" in P.attr.department'}}}]},
    )
    assert codes(declared) == []


@pytest.mark.parametrize("changes", [{"required": False}, {"type": "date"}])
def test_a_field_with_within_can_not_be_left_out(
    declared: Path, changes: dict[str, Any]
) -> None:
    operation(declared)
    action(declared, does="create", fields=[{**MARKET, **changes}])
    assert "actions.invalid" in codes(declared, "markets")


def test_a_field_with_within_says_that_it_is_required(declared: Path) -> None:
    operation(declared)
    silent = {key: value for key, value in MARKET.items() if key != "required"}
    action(declared, does="create", fields=[silent])
    [problem] = found(declared, "markets")
    assert problem.code == "actions.invalid"
    assert "required: true" in problem.suggestion


@pytest.mark.parametrize(
    "method,does", [("DELETE", None), ("DELETE", "update"), ("POST", "delete")]
)
def test_a_delete_is_always_confirmed(
    declared: Path, method: str, does: str | None
) -> None:
    operation(declared, method)
    action(declared, does=does)
    assert codes(declared) == ["actions.confirm_required"]
    action(declared, does=does, confirm=False)
    [problem] = found(declared)
    assert (problem.code, problem.value, problem.suggestion) == (
        "actions.delete_unconfirmed",
        False,
        "confirm: true",
    )
    action(declared, does=does, confirm=True)
    assert codes(declared) == []


def test_a_result_names_its_columns_once_and_declared_tags_only(declared: Path) -> None:
    operation(declared, "GET", path="/tasks/{entity_key}")
    column = {"name": "email", "type": "text", "policy_tags": ["no_such_tag"]}
    table = {"name": "people", "type": "table", "columns": [column, column]}
    action(declared, does="read", result=[table])
    assert sorted(set(codes(declared))) == [
        "actions.field_duplicate",
        "actions.unknown_policy_tag",
    ]
    # So a changed tag file runs the check again.
    assert is_semantic_input(declared / "access/policy_tags.yml")


@pytest.mark.parametrize(
    "changes,words",
    [
        ({"entity": None}, "Add entity"),
        ({"unscoped": WHY}, "Remove unscoped"),
        ({"does": "create", "unscoped": "yes"}, "unscoped: The categories"),
        ({"does": "purge"}, "Use does: create"),
        ({"uses": []}, "must not be empty"),
        ({"uses": ["a.b.c"]}, "uses lists operations"),
        ({"result": [{"name": "a", "type": "file"}]}, "table"),
        (
            {"result": [{"name": "a", "type": "table", "columns": []}]},
            "must not be empty",
        ),
    ],
)
def test_a_wrong_kind_is_refused_in_words(
    declared: Path, changes: dict[str, Any], words: str
) -> None:
    action(declared, **changes)
    problems = [p for p in found(declared) if p.code == "actions.invalid"]
    assert problems and any(words in json.dumps(vars(p), default=str) for p in problems)


@pytest.mark.parametrize(
    "changes",
    [
        {"does": "create"},
        {"uses": ["create_task"]},
        {"unscoped": WHY},
        {"entity": None},
        {"result": [{"name": "a", "type": "table", "columns": [{"name": "b"}]}]},
        {"fields": [{"name": "note", "type": "text", "max": 9, "within": "markets"}]},
    ],
)
def test_an_action_on_a_record_has_no_kind(
    declared: Path, changes: dict[str, Any]
) -> None:
    document = {**declarations()["actions/log_follow_up.yml"], **changes}
    write(
        declared,
        "actions/log_follow_up.yml",
        {key: value for key, value in document.items() if value is not None},
    )
    assert "actions.invalid" in codes(declared, "markets")


def test_an_action_without_a_row_has_no_key_in_its_path(declared: Path) -> None:
    operation(declared, path="/tasks/{entity_key}")
    action(declared)
    assert codes(declared) == []
    action(declared, does="create")
    [problem] = found(declared)
    assert (problem.code, problem.value) == (
        "connections.path_field_unknown",
        "entity_key",
    )
