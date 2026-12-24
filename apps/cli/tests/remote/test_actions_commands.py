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
        (["--record-id", "123", "--field", "text=x", "--confirm", "abc"], "body"),
        (["--record-id", "123", "--field", "text=x", "--confirm-row", "a"], "body"),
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


@pytest.mark.parametrize(
    "options, asked",
    [
        ([], "/api/v1/action-sends?limit=25"),
        (
            ["--everyone", "--limit", "2", "--cursor", "bmV4dA"],
            "/api/v1/action-sends?limit=2&everyone=true&cursor=bmV4dA",
        ),
    ],
)
def test_actions_sent_asks_for_ones_own_unless_told(
    options: list[str], asked: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    import secrets

    from test_remote_authentication import listener

    line = {
        "send_id": "00000000-0000-4000-8000-000000000001",
        "action": "send_task",
        "label": "Send a task",
        "on": {"label": "A row you can no longer see", "visible": False},
        "status": "failed",
        "effect": "unknown",
        "reason": "sender_failed",
        "advice": "Check the service.",
        "requested_at": "2026-11-25T00:00:00Z",
        "started_at": None,
        "finished_at": None,
        "opens": False,
    }
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    with listener(200, {"sends": [line], "next_cursor": None}) as (origin, requests):
        monkeypatch.setenv("MB_URL", origin)
        result = CliRunner().invoke(
            app, ["actions", "sent", *options, "--url", origin, "--json"]
        )
    assert result.exit_code == 0, result.stdout
    assert json.loads(result.stdout)["data"] == {"sends": [line], "next_cursor": None}
    assert requests == [asked]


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
        "effect": None,
        "reason": None,
        "advice": None,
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
        # Its handler looks again later, which is no end.
        payload["status"] = "waiting" if len(delays) == 2 else "pending"
        if terminal is not None and len(delays) == 3:
            payload["status"] = terminal
            payload["effect"] = "all" if terminal == "done" else "none"
            payload["reason"] = "destination_refused" if terminal == "failed" else None
            payload["advice"] = (
                "The service refused it." if terminal == "failed" else None
            )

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


class Server:
    """Stands in for the api: keeps the bodies, then answers or fails."""

    operation = "run_action"

    def __init__(self, failure: dict[str, object] | None = None) -> None:
        self.bodies: list[dict[str, object]] = []
        self.failure = failure

    def call(self, operation_id: str, **request: object) -> object:
        from types import SimpleNamespace

        from metrics_book.output import codes
        from metrics_book.output.refusal import refuse

        body = request["body"]
        assert operation_id == self.operation and isinstance(body, dict)
        self.bodies.append(body)
        if self.failure is not None:
            error = refuse(codes.USAGE, "No answer.", suggestion="Look again.")
            error.details.update(self.failure)
            raise error
        return SimpleNamespace(
            status_code=202, data={"status": "pending"}, request_id=None
        )


def run(
    monkeypatch: pytest.MonkeyPatch, server: Server, *arguments: str
) -> dict[str, object]:
    from metrics_book.commands import actions

    monkeypatch.setattr(actions, "remote_client", lambda url: server)
    result = CliRunner().invoke(app, ["actions", "run", *arguments, "--json"])
    document = json.loads(result.stdout)
    assert isinstance(document, dict)
    return document


def test_each_run_is_a_new_press_unless_one_is_named(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server = Server()
    first = run(monkeypatch, server, "send_task", "--entity-key", "p1")
    second = run(monkeypatch, server, "send_task", "--entity-key", "p1")
    press = first["press_id"]
    assert isinstance(press, str) and press != second["press_id"]
    assert server.bodies[0] == {"entity_key": "p1", "fields": {}, "press_id": press}
    run(monkeypatch, server, "send_task", "--entity-key", "p1", "--press-id", press)
    assert server.bodies[2] == server.bodies[0]
    # One that starts from nothing names no row, and a delete goes back confirmed.
    run(
        monkeypatch,
        server,
        "drop_lists",
        "--field",
        "name=a",
        "--press-id",
        press,
        "--confirm",
        "seen",
    )
    assert server.bodies[3] == {
        "fields": {"name": "a"},
        "press_id": press,
        "confirm": "seen",
    }


def test_a_continue_names_the_send_and_its_own_press_and_no_value(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.commands import actions

    server = Server()
    server.operation = "continue_action_send"
    monkeypatch.setattr(actions, "remote_client", lambda url: server)

    def goes_on(*arguments: str) -> dict[str, object]:
        result = CliRunner().invoke(
            app, ["actions", "continue", "s1", *arguments, "--json"]
        )
        document = json.loads(result.stdout)
        assert isinstance(document, dict)
        return document

    press = goes_on("--confirm-row", "d1")["press_id"]
    assert isinstance(press, str)
    goes_on("--press-id", press, "--confirm", "seen")
    assert "press_id" not in goes_on("--dry-run")
    assert server.bodies == [
        {"press_id": press, "row_digest": "d1"},
        {"press_id": press, "confirm": "seen"},
        {},
    ]
    # A lost answer is asked for again under the same press, as for any other.
    server.failure = {"request_may_have_reached_server": True}
    [refusal] = goes_on("--press-id", press)["refusals"]  # type: ignore[misc]
    assert f"--press-id {press}" in refusal["suggestion"]


def test_a_record_write_and_a_dry_run_carry_no_press(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server = Server()
    record = "00000000-0000-4000-8000-000000000001"
    changed = run(
        monkeypatch, server, "add_note", "--record-id", record, "--field", "text=x"
    )
    tried = run(monkeypatch, server, "send_task", "--entity-key", "p1", "--dry-run")
    assert server.bodies == [
        {"record_id": record, "fields": {"text": "x"}},
        {"entity_key": "p1", "fields": {}},
    ]
    assert "press_id" not in changed and "press_id" not in tried


@pytest.mark.parametrize(
    "failure, repeatable",
    [
        ({"request_may_have_reached_server": True}, True),
        ({"http_status": 502}, True),
        ({"request_may_have_reached_server": False}, False),
        ({"http_status": 202}, True),
        ({}, False),
        ({"http_status": 409}, False),
    ],
)
def test_a_lost_answer_says_how_to_ask_again_without_a_second_send(
    failure: dict[str, object], repeatable: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = Server(failure)
    document = run(monkeypatch, server, "send_task", "--entity-key", "p1")
    refusals = document["refusals"]
    assert isinstance(refusals, list)
    suggestion = refusals[0]["suggestion"]
    press = server.bodies[0]["press_id"]
    assert (f"--press-id {press}" in suggestion) is repeatable
    assert (suggestion == "Look again.") is not repeatable


def test_a_record_write_that_may_be_saved_keeps_the_advice_to_look_first(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.results import remote_refusal

    error = remote_refusal(
        500,
        {
            "error": "actions.outcome_unknown",
            "message": "We cannot tell whether this was saved.",
            "field": "request",
            "value": None,
            "rule": "a write whose answer was lost may have been saved",
            "suggestion": "Read the records and their history to see what was saved.",
        },
    )

    class Lost:
        def call(self, operation_id: str, **request: object) -> object:
            raise error

    from metrics_book.commands import actions

    monkeypatch.setattr(actions, "remote_client", lambda url: Lost())
    # --entity-key alone does not say whether the action sends or writes a record.
    result = CliRunner().invoke(
        app, ["actions", "run", "add_note", "--entity-key", "p1", "--json"]
    )
    document = json.loads(result.stdout)
    assert document["refusals"] == [
        {
            "code": "actions.outcome_unknown",
            "field": "request",
            "value": None,
            "rule": "a write whose answer was lost may have been saved",
            "suggestion": "Read the records and their history to see what was saved.",
        }
    ]
    assert "press_id" not in document


LIMITS = {
    "action": "refund",
    "allowed": True,
    "limits": [
        {"subject": "fields.amount", "op": "<=", "value": 1000, "unit": "EUR"},
    ],
    "more_rules": True,
    "fields": [
        {
            "name": "amount",
            "unit": "EUR",
            "unit_column": None,
            "per_press": {"op": "<=", "value": 1000},
            "left": {"total": "refunded", "op": "<=", "value": 800, "within": "1d"},
            "tighter": "left",
        }
    ],
    "presses_left": None,
    "text": "Amount at most 1,000 EUR; 800 of 5,000 EUR left in 1 day; "
    "\x1b[31mmore rules apply",
}


def test_show_prints_what_the_api_says_you_may_do(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from metrics_book.commands import actions

    asked: list[tuple[str, object]] = []

    def call(operation_id: str, **request: object) -> object:
        asked.append((operation_id, request))
        return SimpleNamespace(status_code=200, data=LIMITS, request_id=None)

    monkeypatch.setattr(
        actions, "remote_client", lambda url: SimpleNamespace(call=call)
    )
    given = ["actions", "show", "refund", "--entity-key", "1001"]
    shown = CliRunner().invoke(app, given)
    assert shown.exit_code == 0
    # Whatever a row holds, it cannot steer the terminal.
    assert shown.stdout == (
        "Amount at most 1,000 EUR; 800 of 5,000 EUR left in 1 day; "
        "[31mmore rules apply\n"
    )
    document = json.loads(CliRunner().invoke(app, [*given, "--json"]).stdout)
    assert document["data"] == LIMITS
    request = {"path_parameters": {"name": "refund"}}
    assert (
        asked
        == [("get_action_limits", {**request, "parameters": {"entity_key": "1001"}})]
        * 2
    )


def test_show_prints_the_summary_above_the_limits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from metrics_book.commands import actions

    reply = {
        **LIMITS,
        "summary": "This cannot be undone.",
        "text": "Up to you.",
        "done": "Refund sent",
    }

    def call(operation_id: str, **request: object) -> object:
        return SimpleNamespace(status_code=200, data=reply, request_id=None)

    monkeypatch.setattr(
        actions, "remote_client", lambda url: SimpleNamespace(call=call)
    )
    shown = CliRunner().invoke(app, ["actions", "show", "refund"])
    assert shown.exit_code == 0
    assert shown.stdout == (
        "This cannot be undone.\nUp to you.\nWhen done: Refund sent\n"
    )


def test_show_needs_a_sign_in_and_no_grant() -> None:
    url = "https://metrics.example.com"
    result = CliRunner().invoke(
        app, ["actions", "show", "refund", "--url", url, "--json"]
    )
    assert result.exit_code == 1, result.stdout
    assert json.loads(result.stdout)["refusals"][0]["code"] == "auth.missing"


ROW = {
    "read_at": "2026-12-24T10:00:00.000Z",
    "digest": "d" * 64,
    "columns": [
        {"name": "products.title", "value": "Mug \x1b[31m", "type": "text"},
        {"name": "products.price", "value": "120.50", "type": "number"},
        {"name": "products.note", "value": None, "type": "text"},
    ],
}


@pytest.mark.parametrize("code", ["row_unconfirmed", "row_changed"])
def test_a_run_shows_what_would_leave_and_sends_it_only_when_confirmed(
    code: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.commands import actions
    from metrics_book.remote.results import remote_refusal

    class Unconfirmed(Server):
        def call(self, operation_id: str, **request: object) -> object:
            body = request["body"]
            assert isinstance(body, dict)
            if body.get("row_digest") == ROW["digest"]:
                return super().call(operation_id, **request)
            raise remote_refusal(
                409,
                {
                    "error": f"actions.{code}",
                    "message": "Nothing was sent.",
                    "field": "row_digest",
                    "value": None,
                    "rule": "the person confirms the values",
                    "suggestion": "Show them.",
                    "row": ROW,
                },
            )

    server = Unconfirmed()
    given = ["send_task", "--entity-key", "p1"]
    document = run(monkeypatch, server, *given)
    assert document["row"] == ROW
    refusals = document["refusals"]
    assert isinstance(refusals, list)
    assert refusals[0]["code"] == f"actions.{code}"
    assert f"--confirm-row {ROW['digest']}" in refusals[0]["suggestion"]
    assert server.bodies == []

    monkeypatch.setattr(actions, "remote_client", lambda url: server)
    told = CliRunner().invoke(app, ["actions", "run", *given])
    assert told.exit_code != 0
    # What the row holds is shown whole, and cannot steer the terminal.
    for line in (
        r'products.title: "Mug \u001b[31m"',
        'products.price: "120.50"',
        "products.note: null",
        "read at 2026-12-24T10:00:00.000Z",
    ):
        assert line in told.output
    assert "\x1b" not in told.output

    run(monkeypatch, server, *given, "--confirm-row", "d" * 64)
    assert server.bodies[0]["row_digest"] == ROW["digest"]


def test_show_prints_the_values_a_press_would_send(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from metrics_book.commands import actions

    answer = {**LIMITS, "row": ROW}
    monkeypatch.setattr(
        actions,
        "remote_client",
        lambda url: SimpleNamespace(
            call=lambda operation_id, **request: SimpleNamespace(
                status_code=200, data=answer, request_id=None
            )
        ),
    )
    given = ["actions", "show", "refund", "--entity-key", "1001"]
    shown = CliRunner().invoke(app, given)
    assert 'products.price: "120.50"' in shown.stdout
    assert "\x1b" not in shown.stdout
    document = json.loads(CliRunner().invoke(app, [*given, "--json"]).stdout)
    assert document["data"]["row"] == ROW
    # Whoever reads the text can confirm: the digest is there to send back.
    assert f"--confirm-row {ROW['digest']}" in shown.stdout


def test_a_dry_run_in_text_prints_the_row_a_value_a_line(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from metrics_book.commands import actions

    answer = {"status": "dry_run", "record": None, "row": ROW}
    monkeypatch.setattr(
        actions,
        "remote_client",
        lambda url: SimpleNamespace(
            call=lambda operation_id, **request: SimpleNamespace(
                status_code=200, data=answer, request_id=None
            )
        ),
    )
    given = ["actions", "run", "send_task", "--entity-key", "p1", "--dry-run"]
    told = CliRunner().invoke(app, given)
    assert told.exit_code == 0
    assert '"status": "dry_run"' in told.stdout
    assert r'products.title: "Mug \u001b[31m"' in told.stdout
    assert f"--confirm-row {ROW['digest']}" in told.stdout
    # The row stands once, as lines and not as escaped JSON.
    assert '"columns"' not in told.stdout
    assert "\x1b" not in told.stdout
    document = json.loads(CliRunner().invoke(app, [*given, "--json"]).stdout)
    assert document["data"]["row"] == ROW


NAME = {"dimension": "products.title", "text": "Mug \x1b[31m", "hidden": False}
NAMED = {**ROW, "columns": [], "name": NAME}
NOT_YET = {**NAMED, "name": {**NAME, "text": None, "not_in_data": True}}


@pytest.mark.parametrize(
    ("row", "said"),
    [
        (NAMED, r'For "Mug \u001b[31m" (1001)'),
        (
            {**NAMED, "name": {**NAME, "text": None, "hidden": True}},
            "For 1001, name hidden from you",
        ),
        ({**ROW, "name": NAME}, r'For "Mug \u001b[31m" (1001)'),
        (NOT_YET, "For 1001\nNot in our data yet, so check the number\n"),
    ],
)
def test_show_says_what_the_row_is_called(
    row: dict[str, object], said: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace

    from metrics_book.commands import actions

    monkeypatch.setattr(
        actions,
        "remote_client",
        lambda url: SimpleNamespace(
            call=lambda operation_id, **request: SimpleNamespace(
                status_code=200, data={**LIMITS, "row": row}, request_id=None
            )
        ),
    )
    given = ["actions", "show", "refund", "--entity-key", "1001"]
    shown = CliRunner().invoke(app, given)
    assert said in shown.stdout
    assert "\x1b" not in shown.stdout
    assert f"--confirm-row {ROW['digest']}" in shown.stdout
    document = json.loads(CliRunner().invoke(app, [*given, "--json"]).stdout)
    assert document["data"]["row"] == row


@pytest.mark.parametrize(
    ("code", "value", "asks"),
    [
        ("row_unconfirmed", None, "--confirm-row"),
        ("row_changed", None, "--confirm-row"),
        ("unconfirmed", "c" * 64, f"--confirm {'c' * 64} --confirm-row"),
    ],
)
def test_a_run_says_the_name_it_was_refused_under(
    code: str, value: str | None, asks: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.commands import actions
    from metrics_book.remote.results import remote_refusal

    class Renamed(Server):
        def call(self, operation_id: str, **request: object) -> object:
            raise remote_refusal(
                409,
                {
                    "error": f"actions.{code}",
                    "message": "Nothing was sent.",
                    "field": "row_digest",
                    "value": value,
                    "rule": "the name as it is now",
                    "suggestion": "Show it.",
                    "row": NAMED,
                },
            )

    server = Renamed()
    given = ["send_task", "--entity-key", "p1"]
    refusals = run(monkeypatch, server, *given)["refusals"]
    assert isinstance(refusals, list)
    assert f"{asks} {ROW['digest']}" in refusals[0]["suggestion"]
    monkeypatch.setattr(actions, "remote_client", lambda url: server)
    told = CliRunner().invoke(app, ["actions", "run", *given])
    assert r'For "Mug \u001b[31m" (p1)' in told.output
    assert "This would be sent of the row" not in told.output


def test_a_run_and_a_dry_run_say_that_the_row_is_not_in_the_data_yet(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from metrics_book.commands import actions
    from metrics_book.remote.results import remote_refusal

    said = "For p1\nNot in our data yet, so check the number"

    class Missing(Server):
        def call(self, operation_id: str, **request: object) -> object:
            if request["parameters"] == {"dry_run": "true"}:
                return SimpleNamespace(
                    status_code=200,
                    data={"status": "dry_run", "record": None, "row": NOT_YET},
                    request_id=None,
                )
            raise remote_refusal(
                409,
                {
                    "error": "actions.row_unconfirmed",
                    "message": "Nothing was sent.",
                    "field": "row_digest",
                    "value": None,
                    "rule": "the row as it was shown",
                    "suggestion": "Show it.",
                    "row": NOT_YET,
                },
            )

    server = Missing()
    given = ["send_task", "--entity-key", "p1"]
    refusals = run(monkeypatch, server, *given)["refusals"]
    assert isinstance(refusals, list)
    suggestion = refusals[0]["suggestion"]
    assert "that it is not in our data yet so they check the number" in suggestion
    assert f"--confirm-row {ROW['digest']}" in suggestion
    monkeypatch.setattr(actions, "remote_client", lambda url: server)
    assert said in CliRunner().invoke(app, ["actions", "run", *given]).output
    dry = CliRunner().invoke(app, ["actions", "run", *given, "--dry-run"])
    assert said in dry.stdout
    assert "while it is not in our data" in dry.stdout
