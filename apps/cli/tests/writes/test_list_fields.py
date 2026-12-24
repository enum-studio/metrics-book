"""A `list` field holds several choices: what `mb check` holds it to, what `mb`
sends for it, and what a handler's call may carry of it."""

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from testkit.projects import project
from writes_support import declarations, write

from metrics_book.commands.actions import fields_from_options
from metrics_book.handlers.host import CallRefusedError, check_scope
from metrics_book.output.refusal import RefusalError
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

DAYS = {"name": "days", "type": "list", "options": ["mon", "tue"]}


@pytest.fixture
def declared(tmp_path: Path) -> Path:
    root = project(tmp_path / "project", template="ecommerce")
    for path, document in declarations().items():
        write(root, path, document)
    return root


def problems(root: Path, action: str, field: dict[str, Any]) -> list[Problem]:
    document = {**declarations()[f"actions/{action}.yml"], "fields": [field]}
    write(root, f"actions/{action}.yml", document)
    found = check_writes(root / "semantic", read_repo(root / "semantic"))
    return [each for each in found if each.path.name == f"{action}.yml"]


def codes_of(found: list[Problem]) -> set[str]:
    return {each.code for each in found}


def test_a_list_on_a_connection_passes(declared: Path) -> None:
    assert problems(declared, "create_task", DAYS) == []
    assert problems(declared, "create_task", {**DAYS, "min": 1, "max": 2}) == []


@pytest.mark.parametrize(
    "field",
    [
        {"name": "days", "type": "list"},
        {**DAYS, "max": 51},
        {**DAYS, "min": 1.5},
        {**DAYS, "options": [str(each) for each in range(201)]},
        {**DAYS, "options": ["x" * 201]},
    ],
)
def test_the_schema_bounds_a_list(declared: Path, field: dict[str, Any]) -> None:
    assert problems(declared, "create_task", field) != []


def test_no_more_are_asked_for_than_there_are(declared: Path) -> None:
    found = problems(declared, "create_task", {**DAYS, "min": 3})

    assert "actions.list_invalid" in codes_of(found)


def test_an_action_on_a_record_takes_no_list(declared: Path) -> None:
    records = [
        path.removeprefix("actions/").removesuffix(".yml")
        for path, document in declarations().items()
        if path.startswith("actions/") and "records" in document["target"]
    ]

    found = problems(declared, records[0], DAYS)

    assert "actions.list_invalid" in codes_of(found)


def test_a_lists_field_is_given_once_for_each_choice() -> None:
    assert fields_from_options(["days=mon", "days=tue"], [], {"days"}) == {
        "days": ["mon", "tue"]
    }
    assert fields_from_options(["days=mon"], [], {"days"}) == {"days": ["mon"]}
    assert fields_from_options(["days="], [], {"days"}) == {"days": []}
    assert fields_from_options([], ['days=["mon"]'], {"days"}) == {"days": ["mon"]}


@pytest.mark.parametrize(
    ("field", "json_field"),
    [
        (["days=mon"], ['days=["tue"]']),
        ([], ['days=["a"]', 'days=["b"]']),
        (["note=a", "note=b"], []),
    ],
)
def test_a_name_is_not_given_both_ways(field: list[str], json_field: list[str]) -> None:
    with pytest.raises(RefusalError):
        fields_from_options(field, json_field, {"days"})


@pytest.mark.parametrize(
    ("body", "narrowed"),
    [
        ({"markets": ["DK", "SE"]}, True),
        ({"markets": "DK"}, True),
        ({"q": "SE"}, True),
        ({"markets": ["DK", "NO"]}, False),
        ({"markets": []}, False),
        ({}, False),
    ],
)
def test_a_handlers_call_carries_only_the_chosen_values_of_a_list(
    body: dict[str, object], narrowed: bool
) -> None:
    declared = SimpleNamespace(scope=[["markets"]])
    action = {"entity_key": None, "fields": {"markets": ["DK", "SE"]}}
    call = SimpleNamespace(
        path={}, query=(), content="json", body=json.dumps(body).encode()
    )

    if narrowed:
        check_scope(declared, action, call)  # type: ignore[arg-type]
    else:
        with pytest.raises(CallRefusedError):
            check_scope(declared, action, call)  # type: ignore[arg-type]
