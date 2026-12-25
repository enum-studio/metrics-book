"""What the build and the command line say of an action's kind."""

import json
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner
from writes_support import declarations, write

from metrics_book.cli import app
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import validate
from metrics_book.project.action_kinds import action_facts, compiled_kind
from metrics_book.project.writes import read_writes

TASK = declarations()["actions/create_task.yml"]
NEW_KEYS = {"does", "starts_from", "uses", "within", "unscoped", "result"}
TABLE = {
    "name": "tasks",
    "type": "table",
    "columns": [
        {"name": "id", "type": "text"},
        {"name": "owner", "type": "text", "policy_tags": ["personal"]},
    ],
}


def connections(method: str) -> dict[str, Any]:
    entry = {"operation": "create_task", "method": method, "path": "/tasks"}
    return {"crm": {"allow": [entry]}}


@pytest.mark.parametrize("folder", ["examples/ecommerce", "templates/ecommerce"])
def test_every_action_of_today_is_written_as_it_was(
    repo_root: Path, folder: str
) -> None:
    actions = list(read_writes(repo_root / folder, "actions"))
    assert actions
    for each in actions:
        validate(each.name, each.document, "action")
        assert compiled_kind(each.document, {}) == {}
        assert not NEW_KEYS & each.document.keys()


def test_the_example_projects_catalog_has_none_of_the_new_keys(repo_root: Path) -> None:
    catalog = json.loads(page_catalog_json(repo_root / "examples/ecommerce"))
    files = {
        each.name: each.document
        for each in read_writes(repo_root / "examples/ecommerce", "actions")
    }
    for action in catalog["actions"]:
        written = {"name": action["name"], **files[action["name"]]}
        written.pop("owners", None)
        # What names a row is the build's to work out, from the pages' labels.
        action.pop("entity_label", None)
        # Roles alone may be longer: `owners: true` is written out as roles.
        assert {**action, "roles": None} == {**written, "roles": None}


@pytest.mark.parametrize(
    "method,changes,facts,added",
    [
        (
            "POST",
            {},
            {"does": "update", "starts_from": "row", "uses": ["crm.create_task"]},
            {},
        ),
        (
            "POST",
            {"does": "update"},
            {"does": "update", "starts_from": "row", "uses": ["crm.create_task"]},
            {},
        ),
        (
            "DELETE",
            {},
            {"does": "delete", "starts_from": "row", "uses": ["crm.create_task"]},
            {"does": "delete", "confirm": True},
        ),
        (
            "DELETE",
            {"does": "update"},
            {"does": "update", "starts_from": "row", "uses": ["crm.create_task"]},
            {"confirm": True},
        ),
        (
            "POST",
            {"does": "create"},
            {"does": "create", "starts_from": "nothing", "uses": ["crm.create_task"]},
            {"does": "create", "starts_from": "nothing"},
        ),
        (
            "GET",
            {"does": "read", "uses": ["create_task", "crm.more"]},
            {
                "does": "read",
                "starts_from": "row",
                "uses": ["crm.create_task", "crm.more"],
            },
            {"does": "read", "uses": ["crm.create_task", "crm.more"]},
        ),
    ],
)
def test_an_absent_key_means_what_an_action_did_before(
    method: str, changes: dict[str, Any], facts: dict[str, Any], added: dict[str, Any]
) -> None:
    document = {**TASK, **changes}
    assert action_facts(document, connections(method)) == facts
    assert compiled_kind(document, connections(method)) == added


def test_the_catalog_carries_a_read_that_starts_from_nothing(declared: Path) -> None:
    crm = declarations()["connections/crm.yml"]
    crm["allow"] = [{"operation": "create_task", "method": "GET", "path": "/tasks"}]
    write(declared, "connections/crm.yml", crm)
    document = {
        **{key: value for key, value in TASK.items() if key != "entity"},
        "does": "read",
        "unscoped": "The tasks are the same for every market.",
        "result": [TABLE],
    }
    write(declared, "actions/create_task.yml", document)
    catalog = json.loads(page_catalog_json(declared))
    [action] = [each for each in catalog["actions"] if each["name"] == "create_task"]
    assert action == {"name": "create_task", **document, "starts_from": "nothing"}
    assert catalog["connections"][0]["allow"] == crm["allow"]


def test_the_list_works_out_what_the_file_leaves_out(
    declared: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(declared)
    result = CliRunner().invoke(app, ["actions", "list", "--json"])
    assert result.exit_code == 0, result.stdout
    listed = {each["name"]: each for each in json.loads(result.stdout)["actions"]}
    assert listed["create_task"] == {
        "name": "create_task",
        **TASK,
        "does": "update",
        "starts_from": "row",
        "uses": ["crm.create_task"],
    }
    assert not NEW_KEYS & listed["log_follow_up"].keys()
