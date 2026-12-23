import json

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import ask
from metrics_book.commands.ask import amount, preview, summary
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import store
from metrics_book.remote.authentication import access_credential
from metrics_book.remote.results import remote_result

ORIGIN = "https://metrics.example.com"

LIMITS = {
    "project": {
        "day": {
            "limit_micro_usd": 1_000_000,
            "spent_micro_usd": 4_000,
            "resets_at": "2027-01-02T00:00:00.000Z",
            "search_limit_micro_usd": 200_000,
            "search_spent_micro_usd": 200_000,
        },
        "month": {
            "limit_micro_usd": None,
            "spent_micro_usd": 1_250_000,
            "resets_at": "2027-02-01T00:00:00.000Z",
            "search_limit_micro_usd": None,
            "search_spent_micro_usd": 40_000,
        },
    },
    "person_month": {"limit_micro_usd": 2_000_000},
    "people": [
        {
            "email": "Alex@example.com",
            "own_limit": True,
            "limit_micro_usd": 0,
            "spent_micro_usd": 0,
            "questions": 0,
            "marked_right": 0,
        }
    ],
}


@pytest.mark.parametrize(
    ("typed", "micro"),
    [("25", 25_000_000), ("0", 0), ("0.000001", 1), ("10000", 10**10), ("none", None)],
)
def test_an_amount_is_typed_in_dollars(typed: str, micro: int | None) -> None:
    assert amount(typed, "--month") == micro


@pytest.mark.parametrize(
    "typed", ["-1", "10000.01", "0.0000001", "nan", "inf", "1,5", "USD 5", "", "no"]
)
def test_an_amount_outside_the_rule_is_refused_with_one_that_passes(typed: str) -> None:
    with pytest.raises(RefusalError) as caught:
        amount(typed, "--month")
    refusal = caught.value.refusals[0]
    assert (refusal.code, refusal.field) == ("usage", "--month")
    assert refusal.suggestion == "--month 25"


def test_the_text_names_dollars_and_no_limit() -> None:
    text = summary(LIMITS)
    assert "under USD 0.01 spent, limit USD 1.00" in text
    assert "USD 1.25 spent, limit no limit" in text
    assert "Alex@example.com: USD 0.00 spent, limit USD 0.00 (own limit)" in text
    assert text.count("Search has used its share") == 1


def test_a_preview_shows_each_named_limit_before_and_after() -> None:
    result = preview(
        {
            "project_month_micro_usd": 25_000_000,
            "people": [
                {"email": "alex@example.com", "default": True},
                {"email": "sam@example.com", "month_micro_usd": None},
            ],
        },
        LIMITS,
    )
    diff = str(result.details["diff"])
    assert '-  "alex@example.com": "0",' in diff
    assert '+  "alex@example.com": "default",' in diff
    assert '-  "project_month": "none",' in diff
    assert '+  "project_month": "25",' in diff
    assert '+  "sam@example.com": "none"' in diff
    assert result.details["applied"] is False


def test_a_dry_run_reads_and_sends_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    current = remote_result(LIMITS, status_code=200, request_id="read")
    monkeypatch.setattr(ask, "current", lambda url: current)
    opened: list[object] = []
    monkeypatch.setattr(ask, "remote_client", opened.append)
    result = CliRunner().invoke(
        app, ["ask", "limits", "set", "--project-day", "5", "--dry-run", "--json"]
    )
    assert result.exit_code == 0
    assert json.loads(result.stdout)["applied"] is False
    assert opened == []


def test_only_a_limits_write_grant_changes_a_limit() -> None:
    with store.login_lock(ORIGIN):
        store.write_login(
            ORIGIN, store.LoginToken("read", "refresh", 1, "metrics:read")
        )
        store.write_write_token(
            ORIGIN,
            store.WriteToken("access", 9999999999, "metrics:read access:write"),
            scope="access:write",
        )
    result = CliRunner().invoke(
        app, ["ask", "limits", "set", "--project-day", "5", "--url", ORIGIN, "--json"]
    )
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "access.scope_required"
    assert refusal["suggestion"] == f"mb login --scopes limits:write --url {ORIGIN}"
    with store.login_lock(ORIGIN):
        store.write_write_token(
            ORIGIN,
            store.WriteToken("limits", 9999999999, "metrics:read limits:write"),
            scope="limits:write",
        )
    assert access_credential(ORIGIN, scope="limits:write").bearer == "limits"
    assert access_credential(ORIGIN).bearer == "access"


@pytest.mark.parametrize(
    "options",
    [
        [],
        ["--person", "alex@example.com"],
        ["--month", "5"],
        ["--project-day", "much"],
    ],
)
def test_set_refuses_what_it_cannot_send(options: list[str]) -> None:
    result = CliRunner().invoke(app, ["ask", "limits", "set", *options, "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == "usage"
