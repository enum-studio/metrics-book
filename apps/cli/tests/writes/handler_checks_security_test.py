"""`mb check` reads a handler and its action, and says what the sender would refuse."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from handler_support import NAME, USES, handler_action, source
from typer.testing import CliRunner
from writes_support import declarations, write

from metrics_book.checks.semantic import is_semantic_input
from metrics_book.cli import app
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.action_kinds import (
    ActionCallRefusedError,
    ActionLimits,
    load_declared_action,
)
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

DONE = "return action.done()"


def found(root: Path) -> list[Problem]:
    return check_writes(root / "semantic", read_repo(root / "semantic"))


def codes(root: Path) -> list[str]:
    return [problem.code for problem in found(root)]


def second_connection(root: Path, name: str = "books") -> None:
    secret = f"CONNECTION__{name.upper()}__TOKEN"
    write(
        root,
        f"connections/{name}.yml",
        {
            **declarations()["connections/crm.yml"],
            "secret_names": [secret],
            "allow": [{"operation": "add_item", "method": "POST", "path": "/items"}],
        },
    )
    manifest = yaml.safe_load((root / "secrets.yml").read_text())
    write(root, "secrets.yml", [*manifest, {**manifest[-1], "name": secret}])


def test_an_action_with_a_handler_passes(declared: Path) -> None:
    handler_action(declared, f"call('find')\n{DONE}")
    assert codes(declared) == []
    assert has_connection_actions(declared)


def test_a_missing_handler_or_test_is_refused(declared: Path) -> None:
    handler_action(declared, DONE)
    (declared / f"tests/actions/{NAME}.yml").unlink()
    [problem] = found(declared)
    assert problem.code == "actions.handler_untested"
    assert f"mb actions test {NAME}" in problem.suggestion
    (declared / f"handlers/{NAME}.py").unlink()
    assert codes(declared) == ["actions.handler_missing"]


def test_a_linked_handler_is_refused(declared: Path, tmp_path: Path) -> None:
    handler_action(declared, DONE)
    path = declared / f"handlers/{NAME}.py"
    other = tmp_path / "other.py"
    path.rename(other)
    path.symlink_to(other)
    assert codes(declared) == ["actions.handler_invalid"]


@pytest.mark.parametrize(
    "text",
    [
        "def run(action, call:\n    pass",
        "def other(action, call): pass",
        "def run(action): pass",
        "def run(action, call, *, more): pass",
        "async def run(action, call): pass",
        "\0",
    ],
)
def test_a_file_that_is_no_handler_is_refused(declared: Path, text: str) -> None:
    handler_action(declared, DONE)
    source(declared, text)
    assert codes(declared) == ["actions.handler_invalid"]


@pytest.mark.parametrize(
    "line,value",
    [
        ("import os", "os"),
        ("import json, socket", "socket"),
        ("import urllib.request", "urllib.request"),
        ("from urllib import request", "urllib"),
        ("from . import other", "."),
    ],
)
def test_an_import_outside_the_list_is_named_at_its_line(
    declared: Path, line: str, value: str
) -> None:
    handler_action(declared, f"{line}\n{DONE}")
    [problem] = found(declared)
    assert (problem.code, problem.value) == ("actions.handler_import", value)
    assert (problem.path.name, problem.line) == (f"{NAME}.py", 2)


@pytest.mark.parametrize("line", ["from urllib import parse", "import urllib.parse"])
def test_an_allowed_import_passes_in_either_form(declared: Path, line: str) -> None:
    handler_action(declared, f"{line}\n{DONE}")
    assert codes(declared) == []


@pytest.mark.parametrize("name", ["remove", "crm.remove", "books.add_item"])
def test_a_call_that_uses_does_not_list_is_named(declared: Path, name: str) -> None:
    handler_action(declared, f"call('{name}')\n{DONE}")
    [problem] = found(declared)
    assert (problem.code, problem.value) == ("actions.handler_call_undeclared", name)


def test_a_read_whose_handler_could_write_is_refused(declared: Path) -> None:
    handler_action(declared, DONE, does="read", uses=["find", "create_task"])
    assert codes(declared) == ["actions.read_writes"]
    with pytest.raises(ActionCallRefusedError, match="action_read_writes"):
        load_declared_action(declared, NAME)


@pytest.mark.parametrize(
    "allow,refused",
    [
        ({"method": "GET"}, True),
        ({"method": "POST", "reads": True}, True),
        ({"method": "GET", "reads": False}, False),
        ({"method": "POST"}, False),
    ],
)
def test_a_handler_that_can_change_nothing_is_refused(
    declared: Path, allow: dict[str, Any], refused: bool
) -> None:
    handler_action(declared, f"call('find')\n{DONE}", uses=["crm.find"])
    crm = yaml.safe_load((declared / "connections/crm.yml").read_text())
    [find] = [each for each in crm["allow"] if each["operation"] == "find"]
    find.update(allow)
    write(declared, "connections/crm.yml", crm)
    assert codes(declared) == (["actions.write_reads"] if refused else [])


def test_a_get_beside_a_writing_operation_is_fine(declared: Path) -> None:
    handler_action(declared, f"call('find')\n{DONE}")
    assert codes(declared) == []


def test_a_handler_that_can_delete_asks_first(declared: Path) -> None:
    handler_action(declared, DONE, uses=[*USES, "crm.remove"])
    assert codes(declared) == ["actions.confirm_required"]
    handler_action(declared, DONE, uses=[*USES, "crm.remove"], confirm=True)
    assert codes(declared) == []


def test_several_connections_name_each_operation(declared: Path) -> None:
    second_connection(declared)
    target = {"connections": ["crm", "books"], "handler": NAME}
    handler_action(
        declared,
        f"call('crm.find')\ncall('books.add_item')\n{DONE}",
        target=target,
        uses=["crm.find", "books.add_item"],
    )
    assert codes(declared) == []
    handler_action(declared, f"call('find')\n{DONE}", target=target)
    assert sorted(codes(declared)) == [
        "actions.handler_call_undeclared",
        "actions.unknown_connection",
    ]


def test_a_fifth_connection_is_refused_by_the_check_and_the_sender(
    declared: Path,
) -> None:
    names = ["crm", "one", "two", "three", "four"]
    for name in names[1:]:
        second_connection(declared, name)
    handler_action(
        declared,
        DONE,
        target={"connections": names, "handler": NAME},
        uses=["crm.find", *(f"{name}.add_item" for name in names[1:])],
    )
    assert "actions.invalid" in codes(declared)
    with pytest.raises(ProjectError):
        load_declared_action(declared, NAME)


@pytest.mark.parametrize(
    "changes",
    [
        {"does": None},
        {"uses": None},
        {"limits": {"calls": 0}},
        {"limits": {"calls": 1001}},
        {"limits": {"timeout_seconds": 3601}},
        {"limits": {"call_seconds": 121}},
        {"limits": {"request_bytes": 1048577}},
        {"limits": {"unknown": 1}},
        {"limits": {"timeout_seconds": 30, "call_seconds": 30}},
        {"target": {"connection": "crm", "handler": "../x"}},
        {"target": {"connection": "crm", "handler": NAME, "operation": "find"}},
        {"target": {"handler": NAME}},
        {"target": {"connection": "crm", "operation": "create_task"}, "limits": {}},
        {
            "target": {"connection": "crm", "operation": "create_task"},
            "limits": {"calls": 1},
        },
        {
            "target": {"connection": "crm", "operation": "create_task"},
            "result": [{"name": "a", "type": "number"}],
        },
        {"result": [{"name": "a", "type": "text"}]},
        {"result": [{"name": "a", "type": "file"}]},
        {"result": [{"name": "a", "type": "table"}]},
        {"result": [{"name": "a", "type": "url", "max": 3}]},
    ],
)
def test_a_wrong_setting_is_refused(declared: Path, changes: dict[str, Any]) -> None:
    handler_action(declared, DONE, **changes)
    assert "actions.invalid" in codes(declared)


def test_a_repeated_result_name_is_refused(declared: Path) -> None:
    twice = [{"name": "a", "type": "number"}, {"name": "a", "type": "bool"}]
    handler_action(declared, DONE, result=twice)
    assert codes(declared) == ["actions.field_duplicate"]


def test_everything_a_run_depends_on_moves_its_digest(declared: Path) -> None:
    second_connection(declared)

    def digest(**changes: Any) -> str:
        handler_action(declared, f"call('find')\n{DONE}", **changes)
        return load_declared_action(declared, NAME).digest

    first = digest()
    assert first == digest()
    source(declared, "def run(action, call):\n    return action.done()  # changed")
    changed = [load_declared_action(declared, NAME).digest]
    changed += [
        digest(does="delete"),
        digest(uses=["crm.find"]),
        digest(limits={"calls": 7}),
        digest(result=[{"name": "a", "type": "number"}]),
    ]
    assert digest() == first
    crm = yaml.safe_load((declared / "connections/crm.yml").read_text())
    write(
        declared, "connections/crm.yml", {**crm, "origin": "https://other.example.com"}
    )
    changed.append(load_declared_action(declared, NAME).digest)
    assert len({first, *changed}) == 1 + len(changed)


def test_the_build_writes_the_limits_and_what_a_run_is_bound_to(
    declared: Path,
) -> None:
    handler_action(declared, DONE, limits={"calls": 7})
    [action] = [
        each
        for each in json.loads(page_catalog_json(declared))["actions"]
        if each["name"] == NAME
    ]
    assert action["target"] == {"connection": "crm", "handler": NAME}
    assert action["limits"] == vars(ActionLimits(calls=7))
    assert action["handler_digest"] == load_declared_action(declared, NAME).digest
    assert action["uses"] == USES
    assert "def run" not in json.dumps(action)


def test_the_list_shows_what_a_handler_may_do(
    declared: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    handler_action(declared, DONE)
    monkeypatch.chdir(declared)
    answer = json.loads(CliRunner().invoke(app, ["actions", "list", "--json"]).stdout)
    text = json.dumps(answer)
    assert '"limits": {"timeout_seconds": 600, "calls": 100' in text


def test_the_check_runs_when_a_handler_or_its_test_changes(declared: Path) -> None:
    assert is_semantic_input(declared / f"handlers/{NAME}.py")
    assert is_semantic_input(declared / f"tests/actions/{NAME}.yml")
