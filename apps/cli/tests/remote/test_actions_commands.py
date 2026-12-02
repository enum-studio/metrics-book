import json
from pathlib import Path

import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book.cli import app


def test_actions_list_reads_local_declarations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project")
    monkeypatch.chdir(root)
    (root / "actions").mkdir(exist_ok=True)
    declaration = {
        "label": "Add note",
        "entity": "partners.partner",
        "fields": [{"name": "text", "type": "text", "max": 2000}],
        "target": {"records": "partner_note"},
        "roles": ["account_manager"],
    }
    (root / "actions/add_note.yml").write_text(yaml.safe_dump(declaration))
    result = CliRunner().invoke(app, ["actions", "list", "--json"])
    assert result.exit_code == 0, result.stdout
    assert json.loads(result.stdout)["actions"] == [{"name": "add_note", **declaration}]


@pytest.mark.parametrize(
    "arguments, expected_field",
    [
        (["--entity-key", "p1", "--field", "broken"], "field"),
        (["--entity-key", "p1", "--field", "text=x", "--field", "text=y"], "field"),
        (
            ["--entity-key", "p1", "--field", "text=x", "--json-field", 'text="y"'],
            "json_field",
        ),
        (["--record-id", "123", "--hide", "--json-field", "score=1"], "body"),
        (["--hide"], "body"),
        (["--metric", "net_sales"], "body"),
        (["--from", "2026-01-01", "--record-id", "123"], "body"),
        (
            ["--metric", "net_sales", "--from", "2026-01-01", "--entity-key", "1"],
            "body",
        ),
        (["--entity-key", "p1", "--record-id", "123"], "body"),
        (["--record-id", "123", "--hide", "--field", "text=x"], "body"),
    ],
)
def test_actions_rejects_ambiguous_input(
    arguments: list[str], expected_field: str
) -> None:
    result = CliRunner().invoke(
        app, ["actions", "run", "add_note", *arguments, "--json"]
    )
    assert result.exit_code == 2, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "usage"
    assert refusal["field"] == expected_field


def test_actions_dry_run_reaches_remote_auth_without_access_grant() -> None:
    result = CliRunner().invoke(
        app,
        [
            "actions",
            "run",
            "add_note",
            "--entity-key",
            "p1",
            "--field",
            "text=hi",
            "--dry-run",
            "--url",
            "https://metrics.example.com",
            "--json",
        ],
    )
    assert result.exit_code == 1, result.stdout
    document = json.loads(result.stdout)
    assert document["refusals"][0]["code"] == "auth.missing"
    assert "access:write" not in result.stdout


def test_actions_help_names_production_rule() -> None:
    result = CliRunner().invoke(app, ["actions", "run", "--help"])
    assert result.exit_code == 0
    assert "production project only when a person" in " ".join(result.stdout.split())


def test_field_options_preserve_text_and_require_explicit_json() -> None:
    from metrics_book.commands.actions import fields_from_options

    assert fields_from_options(["text=123", "other=NaN"], []) == {
        "text": "123",
        "other": "NaN",
    }
    assert fields_from_options([], ["score=123", "done=true", 'text="123"']) == {
        "score": 123,
        "done": True,
        "text": "123",
    }


@pytest.mark.parametrize("value", ["NaN", "Infinity", "{bad", ""])
def test_invalid_json_field_is_usage(value: str) -> None:
    result = CliRunner().invoke(
        app,
        [
            "actions",
            "run",
            "add_note",
            "--entity-key",
            "p1",
            "--json-field",
            f"text={value}",
            "--json",
        ],
    )
    assert result.exit_code == 2, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "usage"
    assert refusal["field"] == "json_field"


def test_action_help_declares_server_refusal_codes() -> None:
    import re

    from metrics_book.output import codes
    from metrics_book.output.result import REFUSAL_CODES

    source = Path(__file__).resolve().parents[4] / "apps/api/src/services/codes.ts"
    record_codes = (
        source.read_text()
        .split("export const RECORD_CODES = [")[1]
        .split("] as const")[0]
    )
    expected = {
        "action_not_found",
        "actions.field_required",
        "actions.field_unknown",
        "actions.connection_not_yet",
        *re.findall(r'"([^"]+)"', record_codes),
    }
    assert expected <= set(codes.ALL)
    assert expected <= set(codes.ACTIONS_CODES)
    assert expected <= set(REFUSAL_CODES["actions run"])


def test_actions_status_help_and_remote_auth() -> None:
    help_result = CliRunner().invoke(app, ["actions", "status", "--help"])
    assert help_result.exit_code == 0, help_result.stdout
    assert "--wait" in help_result.stdout
    assert "60 seconds" in " ".join(help_result.stdout.split())
    result = CliRunner().invoke(
        app,
        [
            "actions",
            "status",
            "00000000-0000-0000-0000-000000000001",
            "--url",
            "https://metrics.example.com",
            "--json",
        ],
    )
    assert result.exit_code == 1, result.stdout
    assert json.loads(result.stdout)["refusals"][0]["code"] == "auth.missing"


def test_actions_run_prints_pending_and_send_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import secrets

    from test_remote_authentication import listener

    send_id = "00000000-0000-4000-8000-000000000001"
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    with listener(202, {"status": "pending", "send_id": send_id, "record": None}) as (
        origin,
        requests,
    ):
        monkeypatch.setenv("MB_URL", origin)
        result = CliRunner().invoke(
            app, ["actions", "run", "send_task", "--entity-key", "p1", "--url", origin]
        )
    assert result.exit_code == 0, result.stdout
    assert "pending" in result.stdout and send_id in result.stdout
    assert requests == ["/api/v1/actions/send_task?dry_run=false"]


@pytest.mark.parametrize("terminal", ["done", "failed", None])
def test_actions_wait_backs_off_and_stops(
    terminal: str | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    import secrets

    from test_remote_authentication import listener

    from metrics_book.commands import actions

    send_id = "00000000-0000-4000-8000-000000000001"
    payload: dict[str, object] = {
        "send_id": send_id,
        "status": "pending",
        "reason": None,
        "requested_at": "2026-11-25T00:00:00Z",
        "started_at": None,
        "finished_at": None,
    }
    elapsed = 0.0
    delays: list[float] = []

    def advance(seconds: float) -> None:
        nonlocal elapsed
        delays.append(seconds)
        elapsed += seconds
        if terminal is not None and len(delays) == 3:
            payload["status"] = terminal
            payload["reason"] = "destination_refused" if terminal == "failed" else None

    monkeypatch.setattr(actions, "monotonic", lambda: elapsed)
    monkeypatch.setattr(actions, "sleep", advance)
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    with listener(200, payload) as (origin, requests):
        monkeypatch.setenv("MB_URL", origin)
        result = CliRunner().invoke(
            app, ["actions", "status", send_id, "--wait", "--url", origin, "--json"]
        )
    assert result.exit_code == 0, result.stdout
    assert json.loads(result.stdout)["data"]["status"] == (terminal or "pending")
    assert delays[:3] == [0.5, 1.0, 2.0]
    assert all(request == f"/api/v1/actions/sends/{send_id}" for request in requests)
    if terminal is None:
        assert sum(delays) == 60
        assert max(delays) == 5
    else:
        assert len(requests) == 4


def test_annotation_action_reaches_server_with_metric_dates_and_dimension(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import secrets

    from test_remote_authentication import listener

    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    with listener(200, {"status": "dry_run", "record": None}) as (origin, requests):
        monkeypatch.setenv("MB_URL", origin)
        result = CliRunner().invoke(
            app,
            [
                "actions",
                "run",
                "add_annotation",
                "--metric",
                "net_sales",
                "--from",
                "2026-01-01",
                "--to",
                "2026-01-02",
                "--narrow",
                "orders.country=DK",
                "--field",
                "text=Sale",
                "--dry-run",
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 0, result.stdout
    assert requests == ["/api/v1/actions/add_annotation?dry_run=true"]
