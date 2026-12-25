"""An action with one operation ends in its test as the sender ends it."""

import json
from pathlib import Path
from typing import Any

import pytest
from writes_support import declarations, write

from metrics_book.output.refusal import RefusalError
from metrics_book.project.action_tests import run_action_tests

TABLE = {"name": "tasks", "type": "table", "columns": [{"name": "id", "type": "text"}]}
TAKEN = {"json": {"tasks": [{"id": "a"}]}}
ANSWERS: dict[str, dict[str, Any]] = {
    "taken": TAKEN,
    "a 409": {"status": 409},
    "a 408": {"status": 408},
    "a 500": {"status": 500},
    "a redirect": {"status": 303},
    "no answer": {"no_answer": True},
    "refused inside a 200": {"json": {"errors": ["closed"], "tasks": []}},
    "nonsense inside a 200": {"text": "<p>no</p>"},
    "another shape": {"json": {"tasks": "none"}},
    "too many rows": {"json": {"tasks": [{"id": "a"} for _ in range(1001)]}},
    "too many bytes": {"json": {"tasks": [{"id": "a" * 70} for _ in range(900)]}},
    # JSON may end in spaces, so these say their size to the byte.
    "64 KiB": {"text": json.dumps(TAKEN["json"]).ljust(65536)},
    "a byte over 64 KiB": {"text": json.dumps(TAKEN["json"]).ljust(65537)},
    "over 64 KiB in bytes and not in characters": {
        "text": json.dumps({"tasks": [{"id": "é" * 32768}]}, ensure_ascii=False)
    },
    "half a character": {"text": "\ud83d\ude00"},
}


def ended(root: Path, does: str, answer: str, outcome: str) -> None:
    operation: dict[str, Any] = {
        "operation": "create_task",
        "method": "POST",
        "path": "/tasks",
        "refused_at": ["errors"],
    }
    if does == "read":
        operation["reads"] = True
    write(
        root,
        "connections/crm.yml",
        {**declarations()["connections/crm.yml"], "allow": [operation]},
    )
    action = declarations()["actions/create_task.yml"]
    write(
        root,
        "actions/create_task.yml",
        {**action, "does": does, "result": [TABLE]},
    )
    case = {
        "name": answer,
        "entity_key": "1001",
        "fields": {"note": "call"},
        "responses": [{"operation": "create_task", **ANSWERS[answer]}],
        "expect": {"outcome": outcome},
    }
    write(root, "tests/actions/create_task.yml", [case])
    [test] = run_action_tests(root, "create_task")
    assert (test.status, test.refusals) == (outcome, ()), json.dumps(test.ended)


@pytest.mark.parametrize(
    "answer,writing,reading",
    [
        ("taken", "done", "done"),
        ("a 409", "failed", "failed"),
        ("a 408", "unknown", "failed"),
        ("a 500", "unknown", "failed"),
        ("a redirect", "unknown", "failed"),
        ("no answer", "unknown", "failed"),
        ("refused inside a 200", "failed", "failed"),
        ("nonsense inside a 200", "unknown", "failed"),
        ("another shape", "unknown", "failed"),
        ("too many rows", "unknown", "failed"),
        ("too many bytes", "unknown", "failed"),
        ("64 KiB", "done", "done"),
        ("a byte over 64 KiB", "unknown", "failed"),
        ("over 64 KiB in bytes and not in characters", "unknown", "failed"),
    ],
)
def test_it_never_fails_where_it_may_have_written(
    declared: Path, answer: str, writing: str, reading: str
) -> None:
    ended(declared, "update", answer, writing)
    ended(declared, "read", answer, reading)


def test_an_answer_that_is_no_text_is_refused_and_not_a_crash(declared: Path) -> None:
    with pytest.raises(RefusalError) as raised:
        ended(declared, "update", "half a character", "unknown")
    [refusal] = raised.value.refusals
    assert refusal.code == "actions.test_invalid"
    assert refusal.field.endswith("responses.0.text")
