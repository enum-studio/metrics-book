import importlib
import json

import pytest
import typer
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output.result import emit
from metrics_book.remote.contracts import json_value
from metrics_book.remote.results import remote_result


def test_audit_text_escapes_terminal_controls(
    capsys: pytest.CaptureFixture[str],
) -> None:
    audit = importlib.import_module("metrics_book.ops.audit")
    event = {
        name: "remote\x1b[31m\n\r\t\u202e|value"
        for name in (
            "at",
            "principal_id",
            "action",
            "decision",
            "dataset",
            "status",
        )
    }
    data = json_value({"events": [event] * 200, "next_cursor": "opaque\n\x1b[0m"})
    before = json.dumps(data)
    result = remote_result(data, status_code=200)
    text = audit.audit_text(data)
    assert len(text.splitlines()) <= 40
    assert "\\u001b" in text and "\\n" in text and "\\u202e" in text
    assert not any(control in text for control in ("\x1b", "\r", "\t", "\u202e"))
    assert json.dumps(result.details["data"]) == before
    with pytest.raises(typer.Exit) as exited:
        emit("ops audit", result, json_output=True, text=text)
    assert exited.value.exit_code == 0
    assert json.loads(capsys.readouterr().out)["data"] == data
    assert json.dumps(data) == before


def test_audit_parameters_omit_only_absent_filters() -> None:
    audit = importlib.import_module("metrics_book.ops.audit")
    assert audit.audit_parameters(
        principal=None,
        decision="allow",
        dataset="",
        status=None,
        from_time="2026-10-28T12:00Z",
        to_time=None,
        cursor="a+/=%",
        limit=50,
    ) == {
        "decision": "allow",
        "dataset": "",
        "from": "2026-10-28T12:00Z",
        "cursor": "a+/=%",
        "limit": "50",
    }


def test_ops_discovers_only_installed_leaves() -> None:
    group = importlib.import_module("metrics_book.commands.ops")
    assert not hasattr(group, "command")
    assert [command.name for command in group.app.registered_commands] == [
        "audit",
        "refresh",
        "refresh-status",
        "explain",
        "disk",
        "bench",
        "rollback",
        "restore-test",
        "request",
        "top",
        "run",
        "queries",
        "diff",
        "doctor",
        "check",
        "usage",
    ]
    reply = CliRunner().invoke(app, ["ops", "audit", "--help"])
    assert reply.exit_code == 0
    for flag in (
        "--principal",
        "--decision",
        "--dataset",
        "--status",
        "--from",
        "--to",
        "--cursor",
        "--limit",
        "--url",
        "--json",
    ):
        assert flag in reply.stdout
