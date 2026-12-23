import json
import secrets
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from http.server import BaseHTTPRequestHandler

import pytest
from transport_security_test import listener, send
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.store import LoginToken, write_login

Serve = Callable[
    [Callable[[BaseHTTPRequestHandler], None]], AbstractContextManager[str]
]


@pytest.fixture
def serve() -> Serve:
    """Run a local API for one test with a read login stored for its origin."""

    @contextmanager
    def serving(respond: Callable[[BaseHTTPRequestHandler], None]) -> Iterator[str]:
        with listener(respond) as origin:
            write_login(
                origin,
                LoginToken(
                    secrets.token_urlsafe(32),
                    secrets.token_urlsafe(32),
                    4_000_000_000,
                    "metrics:read",
                ),
            )
            yield origin

    return serving


def test_recipients_finds_one_person_by_address_and_keeps_it_out_of_the_url(
    serve: Serve,
) -> None:
    asked: list[tuple[str, str, JsonValue]] = []

    def respond(handler: BaseHTTPRequestHandler) -> None:
        length = int(handler.headers.get("content-length", "0"))
        asked.append(
            (handler.command, handler.path, json.loads(handler.rfile.read(length)))
        )
        page = {
            "people": [{"id": "person_sample", "name": None}],
            "roles": ["viewer"],
            "next_cursor": None,
        }
        send(handler, json.dumps(page).encode())

    arguments = ["alerts", "recipients", "--email", "mia@example.com", "--json"]
    with serve(respond) as origin:
        reply = CliRunner().invoke(app, [*arguments, "--url", origin])
        both = CliRunner().invoke(app, [*arguments, "--cursor", "x", "--url", origin])
    assert reply.exit_code == 0, reply.output
    assert "person_sample" in reply.stdout
    assert asked == [
        ("POST", "/api/v1/me/alert-recipients", {"email": "mia@example.com"})
    ]
    assert both.exit_code == 2
    assert json.loads(both.stdout)["refusals"][0]["field"] == "email"


def test_alert_test_requires_explicit_dry_run() -> None:
    reply = CliRunner().invoke(app, ["alerts", "test", "sales_down", "--json"])
    assert reply.exit_code == 2
    refusal = json.loads(reply.stdout)["refusals"][0]
    assert refusal["code"] == "usage"
    assert refusal["field"] == "dry_run"


def test_alert_dry_run_uses_remote_authorization() -> None:
    reply = CliRunner().invoke(
        app,
        [
            "alerts",
            "test",
            "sales_down",
            "--as",
            "person@example.com",
            "--dry-run",
            "--url",
            "https://metrics.example.com",
            "--json",
        ],
    )
    assert reply.exit_code == 1
    assert json.loads(reply.stdout)["refusals"][0]["code"] == "auth.missing"


def test_alert_preview_reports_failures_from_the_remote_harness(serve: Serve) -> None:
    requests: list[tuple[str, str, object]] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        requests.append(
            (
                request.command,
                request.path,
                json.loads(
                    request.rfile.read(int(request.headers.get("Content-Length", "0")))
                ),
            )
        )
        send(
            request,
            json.dumps({"notifications": [], "channels": [], "failures": 2}).encode(),
        )

    with serve(respond) as origin:
        for output in (["--json"], []):
            result = CliRunner().invoke(
                app,
                ["alerts", "test", "sales_down", "--dry-run", "--url", origin, *output],
            )
            assert result.exit_code == 0, result.stdout
            if output:
                assert json.loads(result.stdout)["data"]["failures"] == 2
            else:
                assert "failures" in result.stdout.lower() and "2" in result.stdout
    assert (
        requests == [("POST", "/api/v1/alerts/sales_down/test", {"dry_run": True})] * 2
    )


def test_alert_preview_reads_the_period_a_notification_names(serve: Serve) -> None:
    bodies: list[object] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        bodies.append(
            json.loads(request.rfile.read(int(request.headers["Content-Length"])))
        )
        send(
            request,
            json.dumps(
                {
                    "error": "alerts.invalid_period",
                    "message": "Name the first day of a complete period of this alert.",
                    "field": "period",
                    "value": "2026-11-04",
                    "rule": "a period starts on the first day of a week",
                    "suggestion": "Use 2026-11-02.",
                }
            ).encode(),
            400,
        )

    with serve(respond) as origin:
        reply = CliRunner().invoke(
            app,
            [
                "alerts",
                "preview",
                "sales_down",
                "--period",
                "2026-11-04",
                "--url",
                origin,
                "--json",
            ],
        )
    assert bodies == [{"periods": 6, "period": "2026-11-04", "rule": "sales_down"}]
    assert reply.exit_code == 1, reply.stdout
    refusal = json.loads(reply.stdout)["refusals"][0]
    assert refusal["code"] == "alerts.invalid_period"
    assert refusal["suggestion"] == "Use 2026-11-02."


@pytest.mark.parametrize(
    ("options", "expected"),
    [
        (["--above", "100"], {"above": 100}),
        (["--below", "0"], {"below": 0}),
        (["--change=-10%"], {"change": "-10%", "against": "prior_period"}),
        (["--above", "50", "--at-most", "100"], {"above": 50, "at_most": 100}),
        (["--below", "50", "--at-least", "10"], {"below": 50, "at_least": 10}),
    ],
)
def test_personal_preview_is_local(
    options: list[str], expected: dict[str, object]
) -> None:
    reply = CliRunner().invoke(
        app,
        [
            "alerts",
            "create",
            "shop.sales",
            "--label",
            "Sales",
            *options,
            "--channel",
            "none",
            "--dry-run",
            "--json",
        ],
    )
    assert reply.exit_code == 0, reply.stdout
    result = json.loads(reply.stdout)
    assert result["applied"] is False and result["authorization_checked"] is False
    proposed = json.loads(
        "\n".join(
            line[1:]
            for line in result["diff"].splitlines()
            if line.startswith("+") and not line.startswith("+++")
        )
    )
    assert proposed["when"] == expected and proposed["channels"] == []


def test_personal_alert_rejects_conflicting_conditions() -> None:
    reply = CliRunner().invoke(
        app,
        [
            "alerts",
            "create",
            "shop.sales",
            "--label",
            "Sales",
            "--above",
            "4",
            "--below",
            "2",
            "--json",
        ],
    )
    assert reply.exit_code == 2
    assert json.loads(reply.stdout)["refusals"][0]["field"] == "condition"


ALERT_ID = "11111111-1111-4111-8111-111111111111"
REVISION = "22222222-2222-4222-8222-222222222222"
TEAM_ALERT = {
    "id": ALERT_ID,
    "name": "team_sample",
    "team": "finance",
    "label": "Sales",
    "metric": "shop.sales",
    "when": {"below": 38},
    "grain": "month",
    "severity": "warning",
    "enabled": True,
    "revision": REVISION,
    "muted": False,
    "can_edit": True,
    "created_by": {"id": "ana", "name": "Ana"},
    "latest_change": None,
    "last_fired_at": None,
    "recipient_count": 12,
    "withheld": False,
    "last_checked_at": "2026-12-19T08:12:00.000Z",
    "checking": False,
    "check_failed": False,
    "check_retries": False,
    "filters": [],
    "by": None,
    "max_messages": None,
}


UPDATE_OPTIONS = ["--team", "finance", "--id", ALERT_ID, "--expect-revision", REVISION]
TEAM_PATH = f"/api/v1/teams/finance/alerts/{ALERT_ID}"
TEAM_RESULT = {"applied": True, "alert": TEAM_ALERT}
RESET_RESULT: dict[str, object] = {
    "applied": True,
    "reset": True,
    "id": ALERT_ID,
    "period": "2026-12-18",
}


@pytest.mark.parametrize(
    "arguments,method,path,body,response",
    [
        (
            [
                "set",
                "shop.sales",
                "--team",
                "finance",
                "--label",
                "Sales",
                "--below",
                "38",
            ],
            "POST",
            "/api/v1/teams/finance/alerts",
            {
                "metric": "shop.sales",
                "label": "Sales",
                "when": {"below": 38},
                "grain": "week",
                "severity": "warning",
            },
            TEAM_RESULT,
        ),
        (
            ["set", *UPDATE_OPTIONS, "--below", "40", "--label", "Changed"],
            "PATCH",
            TEAM_PATH,
            {"revision": REVISION, "when": {"below": 40}, "label": "Changed"},
            TEAM_RESULT,
        ),
        (
            ["set", *UPDATE_OPTIONS, "--pause"],
            "PATCH",
            TEAM_PATH,
            {"revision": REVISION, "enabled": False},
            TEAM_RESULT,
        ),
        (
            ["set", *UPDATE_OPTIONS, "--resume"],
            "PATCH",
            TEAM_PATH,
            {"revision": REVISION, "enabled": True},
            TEAM_RESULT,
        ),
        (
            ["set", "--id", ALERT_ID, "--max-messages", "3/week"],
            "PATCH",
            f"/api/v1/me/alerts/{ALERT_ID}",
            {"max_messages": {"count": 3, "per": "week"}},
            {"id": ALERT_ID, "max_messages": {"count": 3, "per": "week"}},
        ),
        (
            ["set", "--id", ALERT_ID, "--max-messages", "none"],
            "PATCH",
            f"/api/v1/me/alerts/{ALERT_ID}",
            {"max_messages": None},
            {"id": ALERT_ID, "max_messages": None},
        ),
        (
            ["remove", ALERT_ID, "--team", "finance", "--expect-revision", REVISION],
            "DELETE",
            f"{TEAM_PATH}?revision={REVISION}",
            None,
            {"applied": True, "removed": True, "id": ALERT_ID},
        ),
        (
            ["reset", ALERT_ID],
            "POST",
            f"/api/v1/me/alerts/{ALERT_ID}/reset",
            None,
            RESET_RESULT,
        ),
        (
            ["reset", ALERT_ID, "--team", "finance"],
            "POST",
            TEAM_PATH + "/reset",
            None,
            RESET_RESULT,
        ),
        # The API decides a dry run too, so it says what a reset would say.
        (
            ["reset", ALERT_ID, "--dry-run"],
            "POST",
            f"/api/v1/me/alerts/{ALERT_ID}/reset?dry_run=true",
            None,
            {**RESET_RESULT, "applied": False, "reset": False},
        ),
        (
            ["reset", ALERT_ID, "--team", "finance", "--dry-run"],
            "POST",
            TEAM_PATH + "/reset?dry_run=true",
            None,
            {**RESET_RESULT, "applied": False, "reset": False},
        ),
        (
            ["mute", ALERT_ID],
            "PUT",
            f"/api/v1/me/team-alerts/{ALERT_ID}/mute",
            {"muted": True},
            {"applied": True, "id": ALERT_ID, "muted": True},
        ),
        (
            ["unmute", ALERT_ID],
            "PUT",
            f"/api/v1/me/team-alerts/{ALERT_ID}/mute",
            {"muted": False},
            {"applied": True, "id": ALERT_ID, "muted": False},
        ),
        (
            ["history", ALERT_ID, "--team", "finance"],
            "GET",
            TEAM_PATH + "/history",
            None,
            {
                "history": [
                    {
                        "actor": {"id": "ana", "name": "Ana"},
                        "action": "create",
                        "at": "2026-11-30T15:00:00.000Z",
                        "withheld": False,
                        "before": None,
                        "after": {
                            "label": "Sales",
                            "metric": "shop.sales",
                            "grain": "month",
                            "severity": "warning",
                            "condition": {"below": 38},
                            "filters": [],
                            "by": None,
                            "max_messages": None,
                            "enabled": True,
                        },
                    }
                ]
            },
        ),
    ],
)
def test_team_alert_requests(
    arguments: list[str],
    method: str,
    path: str,
    body: dict[str, object] | None,
    response: dict[str, object],
    serve: Serve,
) -> None:
    requests = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        size = int(request.headers.get("Content-Length", "0"))
        requests.append(
            (
                request.command,
                request.path,
                json.loads(request.rfile.read(size)) if size else None,
            )
        )
        send(request, json.dumps(response).encode())

    with serve(respond) as origin:
        result = CliRunner().invoke(
            app, ["alerts", *arguments, "--url", origin, "--json"]
        )
    assert result.exit_code == 0, result.stdout
    assert json.loads(result.stdout)["data"] == response
    assert requests == [(method, path, body)]


@pytest.mark.parametrize(
    "arguments",
    [
        ["set", "shop.sales", "--team", "finance", "--label", "Sales", "--above", "10"],
        ["set", *UPDATE_OPTIONS, "--pause"],
        ["set", "--id", ALERT_ID, "--max-messages", "3/week"],
        ["remove", ALERT_ID, "--team", "finance", "--expect-revision", REVISION],
        ["mute", ALERT_ID],
        ["unmute", ALERT_ID],
    ],
)
def test_team_alert_preview_is_offline(arguments: list[str]) -> None:
    result = CliRunner().invoke(app, ["alerts", *arguments, "--dry-run", "--json"])
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["applied"] is False
    assert document["authorization_checked"] is False
    assert document["diff"]


@pytest.mark.parametrize(
    "arguments,field",
    [
        (["set", "shop.sales", "--label", "Sales", "--above", "1"], "team"),
        (["set", "--id", ALERT_ID], "team"),
        (["set", "--max-messages", "3/week"], "team"),
        # A limit alone changes your own alert: nothing else is dropped in silence.
        (
            ["set", "--id", ALERT_ID, "--max-messages", "3/week", "--pause"],
            "team",
        ),
        (
            ["set", "--id", ALERT_ID, "--max-messages", "3/week", "--below", "0"],
            "team",
        ),
        (["set", "--team", "finance", "--id", ALERT_ID, "--pause"], "expect_revision"),
        (
            ["set", *UPDATE_OPTIONS, "--pause", "--resume"],
            "enabled",
        ),
    ],
)
def test_team_alert_usage_errors(arguments: list[str], field: str) -> None:
    result = CliRunner().invoke(app, ["alerts", *arguments, "--json"])
    assert result.exit_code == 2, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "usage" and refusal["field"] == field
    if field == "team":
        assert "mb alerts create" in refusal["suggestion"]


def test_alert_list_combines_scopes_and_groups_text(serve: Serve) -> None:
    personal = {
        key: TEAM_ALERT[key]
        for key in (
            "id",
            "name",
            "label",
            "metric",
            "when",
            "grain",
            "severity",
            "enabled",
            "filters",
            "by",
            "max_messages",
            "last_checked_at",
            "checking",
            "check_failed",
            "check_retries",
        )
    }
    personal["channels"] = None
    project = {
        "name": "project_sales",
        "metric": "shop.sales",
        "severity": "warning",
    }
    withheld = {
        **TEAM_ALERT,
        "label": None,
        "metric": None,
        "when": None,
        "filters": None,
        "by": None,
        "withheld": True,
        "can_edit": False,
    }
    paths = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        paths.append(request.path)
        payload = (
            {
                "alerts": [personal],
                "teams": [],
                "team_alerts": [TEAM_ALERT, withheld],
            }
            if request.path == "/api/v1/me/alerts"
            else {
                "channels": ["inbox"],
                "rule_channels": {},
                "available_channels": ["inbox"],
                "questions": [],
                "rules": [
                    project,
                    {**project, "source": "personal"},
                    {**project, "name": "team_x", "source": "team", "team": "finance"},
                ],
                "digest": "immediate",
                "digest_hour": 9,
                "timezone": "UTC",
                "quiet_start": None,
                "quiet_end": None,
            }
        )
        send(request, json.dumps(payload).encode())

    with serve(respond) as origin:
        for output in (["--json"], []):
            result = CliRunner().invoke(
                app, ["alerts", "list", "--url", origin, *output]
            )
            assert result.exit_code == 0, result.stdout
            if output:
                alerts = json.loads(result.stdout)["data"]["alerts"]
                assert [row["scope"] for row in alerts] == [
                    "personal",
                    "team",
                    "team",
                    "project",
                ]
                assert alerts[0] == {
                    **personal,
                    "scope": "personal",
                    "team": None,
                    "can_edit": True,
                    "muted": False,
                }
                assert alerts[1]["team"] == "finance" and alerts[1]["can_edit"]
                assert alerts[3]["muted"] is False and alerts[3]["can_edit"] is False
                assert alerts[2]["metric"] is None and alerts[2]["withheld"] is True
            else:
                assert "Finance team\n" in result.stdout
                assert (
                    f"  {ALERT_ID}  Sales  shop.sales  below 38  warning"
                    in result.stdout
                )
                assert "{" not in result.stdout
                assert all(
                    group in result.stdout for group in ("Yours", "From the project")
                )
                assert "An alert on a metric you can't see" in result.stdout
                assert "team_x" not in result.stdout
    assert paths == ["/api/v1/me/alerts", "/api/v1/me/notification-settings"] * 2


def test_team_editor_refusal_keeps_code_and_suggestion(serve: Serve) -> None:
    def respond(request: BaseHTTPRequestHandler) -> None:
        send(
            request,
            json.dumps(
                {
                    "error": "alerts.not_team_editor",
                    "message": "Editor required",
                    "field": "team",
                    "value": "finance",
                    "rule": "editor appointment",
                    "suggestion": "Ask Ana, the finance team's alert editor.",
                    "team": "finance",
                }
            ).encode(),
            status=403,
        )

    with serve(respond) as origin:
        result = CliRunner().invoke(
            app,
            [
                "alerts",
                "set",
                "shop.sales",
                "--team",
                "finance",
                "--label",
                "Sales",
                "--below",
                "38",
                "--url",
                origin,
                "--json",
            ],
        )
    assert result.exit_code == 1, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal == {
        "code": "alerts.not_team_editor",
        "field": "team",
        "value": "finance",
        "rule": "editor appointment",
        "suggestion": "Ask Ana, the finance team's alert editor.",
    }


def test_team_alert_codes_are_declared_where_they_can_be_returned() -> None:
    listed = {
        command["name"]: command["refusal_codes"]
        for command in json.loads(CliRunner().invoke(app, ["--help", "--json"]).stdout)[
            "commands"
        ]
    }

    def codes_of(*words: str) -> list[str]:
        return listed[" ".join(words)]

    for words in (["alerts", "set"], ["alerts", "list"], ["alerts", "mute"]):
        assert "alerts.not_team_editor" in codes_of(*words)
    reset_only = {
        f"alerts.{code}"
        for code in (
            "project_alert",
            "paused",
            "being_checked",
            "being_sent",
            "reset_recently",
        )
    }
    assert reset_only <= set(codes_of("alerts", "reset"))
    for command, refusals in listed.items():
        if command != "alerts reset":
            assert not reset_only & set(refusals), command
    editors = codes_of("curation", "alert-editors", "set")
    assert "alert_editors.not_member" in editors
    assert "alert_editors.unknown_team" in editors
    assert "alerts.not_team_editor" not in codes_of("query")


def test_changing_a_comparison_needs_against() -> None:
    result = CliRunner().invoke(
        app, ["alerts", "set", *UPDATE_OPTIONS, "--change=-5%", "--dry-run", "--json"]
    )
    assert result.exit_code == 2, result.stdout
    assert json.loads(result.stdout)["refusals"][0]["field"] == "against"
    ok = CliRunner().invoke(
        app,
        [
            "alerts",
            "set",
            *UPDATE_OPTIONS,
            "--change=-5%",
            "--against",
            "prior_year",
            "--dry-run",
            "--json",
        ],
    )
    assert ok.exit_code == 0 and "prior_year" in ok.stdout


@pytest.mark.parametrize("update", [False, True])
def test_team_alert_can_trigger_outside_expected_range(update: bool) -> None:
    arguments = (
        ["set", *UPDATE_OPTIONS]
        if update
        else ["set", "shop.sales", "--team", "finance", "--label", "Sales"]
    )
    result = CliRunner().invoke(
        app, ["alerts", *arguments, "--outside-expected", "--dry-run", "--json"]
    )
    assert result.exit_code == 0, result.stdout
    assert '\\"outside\\": \\"expected\\"' in result.stdout
    clash = CliRunner().invoke(
        app,
        ["alerts", *arguments, "--outside-expected", "--above", "1", "--json"],
    )
    assert clash.exit_code == 2


def test_creating_a_team_alert_without_a_metric_names_the_argument() -> None:
    result = CliRunner().invoke(
        app,
        [
            *("alerts", "set", "--team", "finance", "--label", "Sales"),
            *("--above", "1", "--json"),
        ],
    )
    assert result.exit_code == 2, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["field"] == "metric" and "metric" in refusal["suggestion"]


@pytest.mark.parametrize(
    ("options", "words"),
    [
        (["--above", "50", "--below", "100"], "--at-most"),
        (["--above", "50", "--at-most", "50"], "greater than --above"),
        (["--above", "50", "--at-most", "49"], "greater than --above"),
        (["--below", "50", "--at-least", "50"], "less than --below"),
        (["--at-most", "100"], "needs --above"),
        (["--at-least", "1"], "needs --below"),
        (["--below", "5", "--at-most", "100"], "needs --above"),
        (["--above", "nan"], "finite"),
        (["--below", "inf"], "finite"),
        (["--above", "50", "--at-most", "inf"], "finite"),
        (["--below", "50", "--at-least", "-inf"], "finite"),
        (
            ["--above", "9007199254740992", "--at-most", "9007199254740993"],
            "greater than --above",
        ),
    ],
)
@pytest.mark.parametrize("form", ["create", "set"])
def test_unsound_range_is_refused_with_its_fix(
    form: str, options: list[str], words: str
) -> None:
    base = (
        ["create", "shop.sales", "--label", "Sales"]
        if form == "create"
        else ["set", "shop.sales", "--team", "finance", "--label", "Sales"]
    )
    reply = CliRunner().invoke(app, ["alerts", *base, *options, "--dry-run", "--json"])
    assert reply.exit_code == 2, reply.stdout
    refusal = json.loads(reply.stdout)["refusals"][0]
    assert refusal["field"] == "condition"
    assert words in refusal["suggestion"]


def test_range_reads_plainly_in_a_list() -> None:
    from metrics_book.commands.alerts import describe_condition

    assert (
        describe_condition({"above": 50, "at_most": 100}) == "above 50 and at most 100"
    )
    assert (
        describe_condition({"below": 50, "at_least": 10}) == "below 50 and at least 10"
    )
    assert describe_condition({"above": 50}) == "above 50"


def proposed_body(reply_stdout: str) -> dict[str, object]:
    result = json.loads(reply_stdout)
    return json.loads(
        "\n".join(
            line[1:]
            for line in result["diff"].splitlines()
            if line.startswith("+") and not line.startswith("+++")
        )
    )


def test_filters_group_a_repeated_field_into_is_one_of() -> None:
    reply = CliRunner().invoke(
        app,
        [
            "alerts",
            "create",
            "shop.sales",
            "--label",
            "Nordic sales",
            "--below",
            "100",
            "--filter",
            "orders.country=DK",
            "--filter",
            "orders.country=SE",
            "--filter",
            " orders.channel = web ",
            "--filter",
            "orders.city=Copenhagen, DK",
            "--by",
            "orders.store",
            "--dry-run",
            "--json",
        ],
    )
    assert reply.exit_code == 0, reply.stdout
    body = proposed_body(reply.stdout)
    assert body["filters"] == [
        {"field": "orders.country", "values": ["DK", "SE"]},
        {"field": "orders.channel", "values": ["web"]},
        # A comma is part of the value: repeat the flag for more values.
        {"field": "orders.city", "values": ["Copenhagen, DK"]},
    ]
    assert body["by"] == "orders.store"


def test_a_team_change_can_replace_or_remove_filters_and_by() -> None:
    replace = CliRunner().invoke(
        app,
        [
            "alerts",
            "set",
            *UPDATE_OPTIONS,
            "--filter",
            "orders.country=DK",
            "--no-by",
            "--dry-run",
            "--json",
        ],
    )
    assert replace.exit_code == 0, replace.stdout
    body = proposed_body(replace.stdout)
    assert body["filters"] == [{"field": "orders.country", "values": ["DK"]}]
    assert body["by"] is None
    cleared = CliRunner().invoke(
        app, ["alerts", "set", *UPDATE_OPTIONS, "--no-filters", "--dry-run", "--json"]
    )
    assert cleared.exit_code == 0, cleared.stdout
    assert proposed_body(cleared.stdout)["filters"] == []


@pytest.mark.parametrize(
    ("options", "field"),
    [
        (["--filter", "orders.country"], "filters"),
        (["--filter", "=DK"], "filters"),
        (["--filter", "  =DK"], "filters"),
        (["--filter", "orders.country=  "], "filters"),
        (["--filter", "orders.country=DK", "--no-filters"], "filters"),
        (["--by", "orders.store", "--no-by"], "by"),
    ],
)
def test_filter_usage_is_refused_with_its_fix(options: list[str], field: str) -> None:
    reply = CliRunner().invoke(
        app, ["alerts", "set", *UPDATE_OPTIONS, *options, "--dry-run", "--json"]
    )
    assert reply.exit_code == 2, reply.stdout
    refusal = json.loads(reply.stdout)["refusals"][0]
    assert refusal["field"] == field and refusal["suggestion"]


CREATE_OPTIONS = ["create", "shop.sales", "--label", "Sales", "--below", "100"]


@pytest.mark.parametrize("command", [CREATE_OPTIONS, ["set", *UPDATE_OPTIONS]])
@pytest.mark.parametrize(
    ("text", "limit"),
    [
        ("3/week", {"count": 3, "per": "week"}),
        ("1/day", {"count": 1, "per": "day"}),
        (" 100/Month ", {"count": 100, "per": "month"}),
        ("none", None),
    ],
)
def test_max_messages_is_a_count_per_day_week_or_month(
    command: list[str], text: str, limit: dict[str, object] | None
) -> None:
    reply = CliRunner().invoke(
        app, ["alerts", *command, "--max-messages", text, "--dry-run", "--json"]
    )
    assert reply.exit_code == 0, reply.stdout
    assert proposed_body(reply.stdout)["max_messages"] == limit


@pytest.mark.parametrize("command", [CREATE_OPTIONS, ["set", *UPDATE_OPTIONS]])
@pytest.mark.parametrize(
    "text", ["0/week", "101/week", "3", "3/hour", "1.5/day", "-1/day", "03/day", ""]
)
def test_max_messages_is_refused_with_its_rule_and_fix(
    command: list[str], text: str
) -> None:
    reply = CliRunner().invoke(
        app, ["alerts", *command, "--max-messages", text, "--dry-run", "--json"]
    )
    assert reply.exit_code == 2, reply.stdout
    refusal = json.loads(reply.stdout)["refusals"][0]
    assert refusal["code"] == "usage"
    assert refusal["field"] == "max_messages"
    assert refusal["value"] == text
    assert "1 to 100" in refusal["rule"]
    assert "--max-messages 3/week" in refusal["suggestion"]


@pytest.mark.parametrize(
    ("limit", "shown"),
    [
        ({"count": 3, "per": "week"}, "at most 3 messages a week"),
        ({"count": 1, "per": "day"}, "at most 1 message a day"),
    ],
)
def test_a_limit_on_messages_reads_plainly_in_a_list(
    limit: dict[str, JsonValue], shown: str
) -> None:
    from metrics_book.commands.alerts import alert_line

    row: dict[str, JsonValue] = {"id": "a1", "label": "Sales", "metric": "shop.sales"}
    assert shown in alert_line({**row, "max_messages": limit})
    assert "at most" not in alert_line({**row, "max_messages": None})


@pytest.mark.parametrize(
    "state,shown",
    [
        ({"checking": True}, "checking now"),
        ({"check_failed": True}, "last check failed"),
        (
            {"check_failed": True, "check_retries": True},
            "last check failed, tried again by itself",
        ),
    ],
)
def test_a_running_or_failed_check_reads_plainly_in_a_list(
    state: dict[str, bool], shown: str
) -> None:
    from metrics_book.commands.alerts import alert_line

    row = dict(TEAM_ALERT)
    assert alert_line({**row, **state}).endswith(f"  {shown}")
    assert "check" not in alert_line(row)


def test_filters_read_plainly_in_a_list() -> None:
    from metrics_book.commands.alerts import alert_line

    line = alert_line(
        {
            "id": "a1",
            "label": "Nordic sales",
            "metric": "shop.sales",
            "when": {"below": 100},
            "severity": "warning",
            "filters": [{"field": "orders.country", "values": ["DK", "SE"]}],
            "by": "orders.channel",
        }
    )
    assert "orders.country in DK | SE; by orders.channel" in line


def test_a_list_says_which_slack_channel_may_have_got_nothing() -> None:
    from metrics_book.commands.alerts import alert_line

    def state(channel: str, state: str) -> JsonObject:
        return {"channel": channel, "state": state, "message": None, "at": None}

    line = alert_line(
        {
            "name": "sales_down",
            "metric": "shop.sales",
            "when": {"below": 100},
            "severity": "warning",
            "slack_channels": [
                state("leadership", "not_sent"),
                state("sales", "not_confirmed"),
                state("support", "limited"),
                state("board", "sent"),
            ],
        }
    )
    assert "Slack channel leadership not delivered" in line
    assert "Slack channel sales not confirmed" in line
    assert "Slack channel support held back by the message limit" in line
    assert "board" not in line


PREVIEW_ID = "5b4f2c1e-8d3a-4f6b-9c2e-1a7d0e9b3f42"


@pytest.mark.parametrize(
    ("arguments", "expected"),
    [
        (["sales_down"], {"rule": "sales_down", "periods": 6}),
        ([PREVIEW_ID, "--periods", "3"], {"personal": PREVIEW_ID, "periods": 3}),
        ([PREVIEW_ID, "--team"], {"team": PREVIEW_ID, "periods": 6}),
        (
            [
                "--metric",
                "shop.net_sales",
                "--below",
                "1000",
                "--filter",
                "orders.country=DK",
                "--by",
                "  orders.channel  ",
            ],
            {
                "draft": {
                    "metric": "shop.net_sales",
                    "when": {"below": 1000},
                    "grain": "week",
                    "severity": "warning",
                    "filters": [{"field": "orders.country", "values": ["DK"]}],
                    "by": "orders.channel",
                },
                "periods": 6,
            },
        ),
    ],
)
def test_alert_preview_asks_for_one_rule(
    serve: Serve, arguments: list[str], expected: dict[str, object]
) -> None:
    requests: list[tuple[str, str, object]] = []
    answer: dict[str, object] = {
        "rule": {
            "kind": "project",
            "name": "sales_down",
            "label": None,
            "metric": "shop.net_sales",
            "when": {"below": 1000},
            "grain": "week",
            "severity": "warning",
            "filters": [],
            "by": None,
        },
        "format": None,
        "masked": False,
        "periods": [
            {
                "start": "2026-10-05",
                "end": "2026-10-12",
                "value": "900",
                "compared": None,
                "values": 1,
                "over": 1,
                "fired": True,
            },
        ],
        "latest": {
            "start": "2026-10-05",
            "end": "2026-10-12",
            "groups": [],
            "groups_total": 1,
            "notification_items": 1,
        },
        "fired_periods": 1,
        "message": "sales_down (warning)",
    }

    def respond(request: BaseHTTPRequestHandler) -> None:
        length = int(request.headers.get("Content-Length", "0"))
        requests.append(
            (request.command, request.path, json.loads(request.rfile.read(length)))
        )
        send(request, json.dumps(answer).encode())

    with serve(respond) as origin:
        result = CliRunner().invoke(
            app, ["alerts", "preview", *arguments, "--url", origin, "--json"]
        )
        assert result.exit_code == 0, result.stdout
        assert json.loads(result.stdout)["data"]["fired_periods"] == 1
        text = CliRunner().invoke(
            app, ["alerts", "preview", *arguments, "--url", origin]
        )
        assert "2026-10-05  900  fires" in text.stdout
        assert "Would have fired in 1 of 1." in text.stdout
        assert "would create 1 notification before delivery" in text.stdout
        assert "Example notification" in text.stdout
    assert requests == [("POST", "/api/v1/alerts/preview", expected)] * 2


def test_masked_alert_preview_text_shows_no_number() -> None:
    from metrics_book.commands.alerts import preview_text

    text = preview_text(
        {
            "rule": {
                "name": "sales_down",
                "metric": "shop.net_sales",
                "when": {"above": 1},
            },
            "masked": True,
            "periods": [{"start": "2026-10-05", "value": None, "fired": None}],
        }
    )
    assert "masked for you" in text
    assert "2026-10-05" not in text


@pytest.mark.parametrize(
    "arguments",
    [
        [],
        ["sales_down", "--metric", "shop.net_sales", "--above", "1"],
        ["sales_down", "--team"],
        ["sales_down", "--below", "0"],
        [PREVIEW_ID, "--team", "--filter", "orders.country=DK"],
        [PREVIEW_ID, "--by", "orders.channel"],
        ["sales_down", "--grain", "week"],
        [PREVIEW_ID, "--severity", "warning"],
    ],
)
def test_alert_preview_usage_is_refused_with_its_fix(arguments: list[str]) -> None:
    reply = CliRunner().invoke(app, ["alerts", "preview", *arguments, "--json"])
    assert reply.exit_code == 2
    refusal = json.loads(reply.stdout)["refusals"][0]
    assert refusal["code"] == "usage"
    assert refusal["field"] == "target"
    assert refusal["suggestion"]
