"""`mb check` runs the tests of the connections and handlers a change touches."""

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from handler_support import NAME, handler_action, test_file
from writes_support import write

from metrics_book.checks import outbound_tests
from metrics_book.checks.light import AREA_TESTS
from metrics_book.checks.registry import checks_for
from metrics_book.output.refusal import Refusal, RefusalError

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


@pytest.fixture(autouse=True)
def walled(monkeypatch: pytest.MonkeyPatch) -> None:
    """As on Linux, where the check itself runs a handler: these are our own."""
    monkeypatch.setattr(outbound_tests, "_WALLED", True)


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
        # What every action's tests rest on.
        ("stack.yml", [], [NAME]),
        ("tests/people.yml", [], [NAME]),
        ("access/policies/actions.yaml", [], [NAME]),
        ("semantic/metric_values.yml", [], [NAME]),
        ("semantic/models/orders.model.aml", [], [NAME]),
        ("records/customer_note.yml", [], [NAME]),
        # The own policy of another action.
        ("access/policies/actions/other.yaml", [], []),
        ("README.md", [], []),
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
    assert "outbound_tests" not in planned("README.md")
    [full] = [
        check
        for check in checks_for([tested / "stack.yml"], all=True)
        if check.name == "outbound_tests"
    ]
    assert "--full" in full.argv


def test_what_did_not_run_is_refused_in_a_full_run(
    tested: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    unwalled(monkeypatch, docker=None)
    changed = str(tested / f"handlers/{NAME}.py")
    assert outbound_tests.main(["--full", changed]) == 1
    finding = json.loads(capsys.readouterr().out)
    assert (finding["code"], finding["value"]) == (
        "actions.test_not_run",
        "not proven",
    )
    assert "severity" not in finding


def test_a_test_of_an_action_that_is_not_there_is_named(
    tested: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tested / f"tests/actions/{NAME}.yml").rename(tested / "tests/actions/creat.yml")
    code, [finding] = ran(tested, capsys, "tests/actions/creat.yml")
    assert (code, finding["code"]) == (1, "actions.unknown")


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


def unwalled(monkeypatch: pytest.MonkeyPatch, *, docker: str | None) -> None:
    def never(*_: object) -> None:
        raise AssertionError("a handler ran outside a wall")

    monkeypatch.setattr(outbound_tests, "_WALLED", False)
    monkeypatch.setattr(outbound_tests, "run_action_tests", never)
    monkeypatch.setattr(outbound_tests.shutil, "which", lambda _: docker)
    monkeypatch.setattr(outbound_tests, "_jobs_image", lambda _: "jobs:1")


def test_without_a_wall_or_docker_a_handler_is_listed_as_not_run(
    tested: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    unwalled(monkeypatch, docker=None)
    code, [finding] = ran(tested, capsys, f"handlers/{NAME}.py")
    assert (code, finding["code"], finding["severity"]) == (
        0,
        "actions.test_not_run",
        "warning",
    )


@pytest.mark.parametrize("exit_code", [0, 1, 125])
def test_without_a_wall_a_handler_runs_in_the_jobs_image_that_reaches_nothing(
    tested: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    exit_code: int,
) -> None:
    unwalled(monkeypatch, docker="/usr/bin/docker")
    commands: list[list[str]] = []
    said = json.dumps(
        {
            "file": f"/project/tests/actions/{NAME}.yml",
            "code": "actions.test_failed",
        }
    )

    def run(command: list[str], **_: object) -> SimpleNamespace:
        commands.append(command)
        return SimpleNamespace(
            returncode=exit_code, stdout=said if exit_code == 1 else ""
        )

    monkeypatch.setattr(outbound_tests.subprocess, "run", run)
    code, findings = ran(tested, capsys, f"handlers/{NAME}.py")
    [command] = commands
    for option, value in (
        ("--network", "none"),
        ("--pull", "never"),
        ("--cap-drop", "ALL"),
        ("--security-opt", "no-new-privileges:true"),
    ):
        assert command[command.index(option) + 1] == value
    assert "--read-only" in command
    assert command[-1] == f"/project/tests/actions/{NAME}.yml"
    [mount] = [part for part in command if part.startswith("--mount=")]
    assert mount.endswith(",target=/project,readonly")
    assert str(tested) not in mount
    if exit_code == 0:
        assert (code, findings) == (0, [])
    elif exit_code == 1:
        assert code == 1
        assert findings[0]["file"] == str(tested / f"tests/actions/{NAME}.yml")
    else:
        assert (code, findings[0]["code"]) == (0, "actions.test_not_run")


def test_without_a_wall_a_linked_folder_is_not_copied(
    tested: Path,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    unwalled(monkeypatch, docker="/usr/bin/docker")
    elsewhere = tmp_path / "elsewhere"
    (tested / "handlers").rename(elsewhere)
    (tested / "handlers").symlink_to(elsewhere)
    monkeypatch.setattr(outbound_tests.shutil, "copytree", None)
    code, [finding] = ran(tested, capsys, f"tests/actions/{NAME}.yml")
    assert (code, finding["code"]) == (0, "actions.test_not_run")


def test_a_container_that_outlives_the_check_is_removed(
    tested: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    unwalled(monkeypatch, docker="/usr/bin/docker")
    commands: list[list[str]] = []

    def run(command: list[str], **_: object) -> SimpleNamespace:
        commands.append(command)
        if command[1] == "run":
            raise subprocess.TimeoutExpired(command, 1)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(outbound_tests.subprocess, "run", run)
    code, [finding] = ran(tested, capsys, f"handlers/{NAME}.py")
    assert (code, finding["code"]) == (0, "actions.test_not_run")
    started, removed = commands
    assert removed == ["docker", "rm", "--force", started[started.index("--name") + 1]]


def test_a_project_that_does_not_read_has_no_jobs_image(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refused(_: Path) -> None:
        raise RefusalError([Refusal("project.unusable", "stack.yml", None, "", "")])

    monkeypatch.setattr(outbound_tests, "locate", refused)
    assert outbound_tests._jobs_image(tmp_path) is None
