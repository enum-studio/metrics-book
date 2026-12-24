"""What a spec names and nothing does yet is said to be not built, never unknown."""

from pathlib import Path
from typing import Any

import pytest
import yaml
from handler_support import NAME, handler_action
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.handlers import child
from metrics_book.project import ProjectError, validate
from metrics_book.semantic_rules.terms import read_document
from metrics_book.semantic_rules.writes import schema_findings

ACTION = {
    "label": "Ship",
    "entity": "orders.order_id",
    "fields": [],
    "target": {"connection": "shop", "operation": "send"},
    "roles": ["admin"],
}
CONNECTION = {
    "kind": "http",
    "origin": "https://shop.example.com",
    "secret_names": ["CONNECTION__SHOP__TOKEN"],
    "allow": [{"operation": "send", "method": "POST", "path": "/send"}],
}


def field(**keys: Any) -> dict[str, Any]:
    return {"fields": [{"name": "note", "type": "number", **keys}]}


@pytest.mark.parametrize(
    ("folder", "change", "said", "today"),
    [
        ("actions", {"steps": ["Create"]}, "steps", "action.fail"),
        ("actions", {"saves": ["note"]}, "saves", "records"),
        ("actions", {"rows": 50}, "rows", "Each press is one row"),
        ("actions", field(options_from="list"), "options_from", "options"),
        ("actions", field(type="list"), "type: list", "choice"),
        ("actions", field(type="row"), "type: row", "entity"),
        (
            "actions",
            {
                "does": "update",
                "uses": ["send"],
                "target": {"connection": "shop", "handler": "ship"},
                "result": [{"name": "label", "type": "file"}],
            },
            "type: file",
            "url",
        ),
        ("connections", {"check": "send"}, "check", "mb connections test"),
        ("connections", {"limits": {"calls": 5}}, "limits", "action's file"),
        ("connections", {"auth_origins": []}, "auth_origins", "url"),
        ("connections", {"link_origins": []}, "link_origins", "origin"),
        ("connections", {"auth": {"script": True}}, "auth.script", "headers"),
        (
            "connections",
            {"auth": {"client_certificate": {}}},
            "auth.client_certificate",
            "headers",
        ),
    ],
)
def test_a_key_of_the_spec_is_not_built_yet(
    folder: str, change: dict[str, Any], said: str, today: str
) -> None:
    schema = folder.removesuffix("s")
    document = {**(ACTION if folder == "actions" else CONNECTION), **change}
    found = schema_findings(
        folder, read_document(Path(f"{folder}/x.yml"), yaml.safe_dump(document))
    )
    [problem] = [each for each in found if "not built yet" in each.what]
    assert problem.rule == f"{said} is not built yet"
    assert today in str(problem.suggestion)
    # A build and a test of one file refuse it in the same words.
    with pytest.raises(ProjectError, match="not built yet"):
        validate("x.yml", document, schema)


@pytest.mark.parametrize(
    ("change", "said"),
    [
        ({"reads": ["orders.name"]}, "from_row"),
        (field(current="orders.price"), "Leave current out"),
    ],
)
def test_a_key_the_spec_dropped_says_what_took_its_place(
    change: dict[str, Any], said: str
) -> None:
    document = {**ACTION, **change}
    found = schema_findings(
        "actions", read_document(Path("actions/x.yml"), yaml.safe_dump(document))
    )
    assert any(said in str(each.suggestion) for each in found)
    assert not any("not built yet" in each.what for each in found)
    with pytest.raises(ProjectError, match=said):
        validate("x.yml", document, "action")


def test_a_mistyped_key_is_still_unknown() -> None:
    with pytest.raises(ProjectError, match="unknown key"):
        validate("x.yml", {**ACTION, "stesp": []}, "action")


PERSON = child.Person("ida", None, ())


@pytest.mark.parametrize("name", ["again", "state", "chain_id", "save"])
def test_what_an_action_cannot_do_yet_is_said(name: str) -> None:
    action = child.Action("s1", None, {}, PERSON)
    with pytest.raises(child.HandlerError, match=f"action.{name} is not built yet"):
        getattr(action, name)


def test_resume_and_a_file_of_an_answer_are_said() -> None:
    action = child.Action("s1", None, {}, PERSON)
    with pytest.raises(child.HandlerError, match=r"resume=True.*not built yet"):
        action.fail("Stopped.", resume=True)
    with pytest.raises(child.HandlerError, match="file on an answer is not built yet"):
        _ = child.Answer(200, True, "{}").file
    # Anything else stays Python's own.
    with pytest.raises(AttributeError):
        _ = action.nope


def test_the_handlers_test_says_it_too(declared: Path) -> None:
    handler_action(declared, "return action.again(seconds=10)")
    result = CliRunner().invoke(
        app, ["actions", "test", NAME, "--project", str(declared), "--json"]
    )
    assert result.exit_code == 1
    assert "action.again is not built yet" in result.stdout
    assert f"handlers/{NAME}.py:2 HandlerError" in result.stdout
