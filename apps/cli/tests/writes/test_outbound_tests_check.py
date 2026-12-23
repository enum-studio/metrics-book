"""`mb check` runs the tests of the connections and handlers a change touches."""

import json
from pathlib import Path
from typing import Any

import pytest
from handler_support import NAME, handler_action, test_file
from writes_support import write

from metrics_book.checks import outbound_tests
from metrics_book.checks.light import AREA_TESTS
from metrics_book.checks.registry import checks_for

SECRET = "CONNECTION__CRM__TOKEN"
CASE: dict[str, Any] = {
    "name": "a look",
    "operation": "find",
    "secrets": {SECRET: "made-up-token"},
    "time": "2026-01-01T09:00:00Z",
    "send_id": "send-1",
    "expect": {
        "request": {
            "method": "GET",
            "url": "https://crm.example.com/tasks",
            "headers": {"Authorization": f"Bearer {{{SECRET}}}"},
        }
    },
}


@pytest.fixture
def tested(declared: Path) -> Path:
    """A handler over crm and an action beside it, each with a test, and crm's own."""
    handler_action(declared, "call('create_task', json={})\nreturn action.done()")
    test_file(
        declared,
        responses=[{"operation": "create_task"}],
        expect={
            "requests": [{"operation": "create_task", "json": {}}],
            "result": {},
        },
    )
    write(declared, "tests/connections/crm.yml", [CASE])
    return declared


def ran(
    root: Path, capsys: pytest.CaptureFixture[str], *changed: str
) -> tuple[int, list[dict[str, Any]]]:
    code = outbound_tests.main([str(root / path) for path in changed])
    return code, [json.loads(line) for line in capsys.readouterr().out.splitlines()]


@pytest.mark.parametrize(
    "path,connections,actions",
    [
        ("connections/crm.yml", ["crm"], [NAME]),
        ("tests/connections/crm.yml", ["crm"], []),
        (f"actions/{NAME}.yml", [], [NAME]),
        (f"handlers/{NAME}.py", [], [NAME]),
        (f"tests/actions/{NAME}.yml", [], [NAME]),
        ("actions/log_follow_up.yml", [], []),
        ("connections/other.yml", [], []),
        ("stack.yml", [], []),
        ("tests/actions/notes.md", [], []),
    ],
)
def test_a_change_runs_the_tests_it_can_turn_and_no_other(
    tested: Path, path: str, connections: list[str], actions: list[str]
) -> None:
    chosen = outbound_tests.tests_to_run(tested, [tested / path])
    assert chosen == (connections, actions)


def test_the_check_is_planned_with_the_light_set(tested: Path) -> None:
    def planned(path: str) -> set[str]:
        return {check.name for check in checks_for([tested / path], all=False)}

    for path in ("connections/crm.yml", f"handlers/{NAME}.py"):
        assert "outbound_tests" in planned(path) - AREA_TESTS
    assert "outbound_tests" not in planned("stack.yml")


def test_a_passing_project_says_nothing(
    tested: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert ran(tested, capsys, "connections/crm.yml") == (0, [])


def test_a_changed_connection_turns_its_own_test_and_the_handlers(
    tested: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tested / "connections/crm.yml"
    path.write_text(path.read_text().replace("path: /tasks\n", "path: /jobs/{id}\n"))
    code, findings = ran(tested, capsys, "connections/crm.yml")
    assert code == 1
    assert {(each["code"], Path(each["file"]).parent.name) for each in findings} == {
        ("connections.test_failed", "connections"),
        ("actions.test_failed", "actions"),
    }
    assert all(each["rule"] and each["suggestion"] for each in findings)


def test_a_changed_handler_turns_its_test(
    tested: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tested / f"handlers/{NAME}.py"
    path.write_text(path.read_text().replace("json={}", "json={'a': 1}"))
    code, [finding] = ran(tested, capsys, f"handlers/{NAME}.py")
    assert (code, finding["code"]) == (1, "actions.test_failed")
    assert finding["file"].endswith(f"tests/actions/{NAME}.yml")


def test_a_test_that_does_not_read_is_named(
    tested: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write(tested, "tests/connections/crm.yml", [{"name": "a look"}])
    code, findings = ran(tested, capsys, "tests/connections/crm.yml")
    assert code == 1
    assert {each["code"] for each in findings} == {"connections.test_invalid"}


def test_a_missing_test_is_left_to_the_check_that_asks_for_it(
    tested: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tested / f"tests/actions/{NAME}.yml").unlink()
    (tested / "tests/connections/crm.yml").unlink()
    assert ran(tested, capsys, "connections/crm.yml", f"actions/{NAME}.yml") == (0, [])
