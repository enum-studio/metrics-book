"""mb ops refresh: what it asks to be confirmed, the grant it spends, and what it
never sends twice."""

import json
import shlex
import time
from pathlib import Path

import pytest
from test_ops_jobs import listener, transport_credential
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote.authentication import write_credential

REQUEST = "50f0d235-7495-4000-8000-000000000002"
RESTORED = "6f1c0a52-1f3a-4a63-9a53-5a7cf5b5d0aa"
PLANNED = "2026-12-18T02:00:00.000Z"
STARTED = {"request_id": REQUEST, "replaces": None, "alert_rules": 4, "syncs": 2}
REFUSED = {"message": "m", "field": "request_id", "rule": "r", "suggestion": "s"}

type Reply = tuple[int, object, dict[str, str]]


@pytest.fixture(autouse=True)
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in ("MB_URL", "MB_API_KEY", "MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
        monkeypatch.delenv(name, raising=False)


def status(
    state: str | None = None,
    *,
    replaces: str | None = None,
    rollback_run: str | None = None,
    blocked: dict[str, str] | None = None,
) -> Reply:
    request = state and {
        "id": REQUEST,
        "state": state,
        "requested_at": "2026-12-18T01:00:00.000Z",
        "started_at": None,
        "finished_at": None,
    }
    start = {
        "replaces": replaces,
        "rollback_run": rollback_run,
        "usual_seconds": 600,
        "alert_rules": 4,
        "syncs": 2,
        "blocked": blocked,
    }
    return (200, {"request": request, "start": start}, {})


def run(*arguments: str) -> tuple[int, dict[str, object]]:
    reply = CliRunner().invoke(app, ["ops", *arguments, "--json"])
    document = json.loads(reply.stdout)
    assert isinstance(document, dict)
    return reply.exit_code, document


def refusals(document: dict[str, object]) -> list[dict[str, str]]:
    found = document["refusals"]
    assert isinstance(found, list)
    return found


def test_a_start_spends_one_grant_and_says_what_it_sets_off(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent: list[dict[str, object]] = []
    with listener([status(), (202, STARTED, {})], sent) as (origin, calls):
        transport_credential(origin, monkeypatch)
        exit_code, document = run("refresh")
        assert exit_code == 0, document
        assert calls == ["GET /api/v1/ops/chain", "POST /api/v1/ops/chain"]
        assert [each["authorization"] for each in sent] == [
            "Bearer synthetic-read",
            "Bearer synthetic-write",
        ]
        assert json.loads(str(sent[1]["body"])) == {}
        assert document["data"] == STARTED
        assert "note" not in document
        assert write_credential(origin) is None


def test_each_confirmation_is_asked_for_with_its_command_and_spends_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    needs = status(replaces=PLANNED, rollback_run=RESTORED)
    with listener([needs, status(), needs, needs, (202, STARTED, {})]) as (
        origin,
        calls,
    ):
        transport_credential(origin, monkeypatch)
        command = (
            f"mb ops refresh --confirm-replaces {PLANNED} "
            f"--confirm-rollback {RESTORED} --url {origin} --json"
        )
        exit_code, document = run("refresh")
        assert exit_code == 1
        assert [(each["field"], each["value"]) for each in refusals(document)] == [
            ("confirm.replaces", PLANNED),
            ("confirm.rollback_run", RESTORED),
        ]
        for each in refusals(document):
            assert each["code"] == "ops.confirmation_required"
            assert command in each["suggestion"]
        # A planned run that has passed since, then another than the one due.
        for given in (
            ["--confirm-replaces", PLANNED],
            [
                "--confirm-replaces",
                "2026-12-19T02:00:00Z",
                "--confirm-rollback",
                RESTORED,
            ],
        ):
            exit_code, document = run("refresh", *given)
            assert exit_code == 1
            assert [each["field"] for each in refusals(document)] == [
                "confirm.replaces"
            ]
        assert all(call.startswith("GET") for call in calls)
        assert write_credential(origin) is not None
        # The same moment written another way is the same planned run.
        exit_code, document = run(
            "refresh",
            "--confirm-replaces",
            "2026-12-18T03:00:00+01:00",
            "--confirm-rollback",
            RESTORED,
        )
        assert exit_code == 0, document


def test_a_replaced_run_is_said_to_leave_the_schedule_alert(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    replies = [status(replaces=PLANNED), (202, {**STARTED, "replaces": PLANNED}, {})]
    with listener(replies) as (origin, _):
        transport_credential(origin, monkeypatch)
        _, document = run("refresh", "--confirm-replaces", PLANNED)
        assert "missed-schedule alert may still fire" in str(document["note"])


def test_a_dry_run_shows_the_body_and_sends_no_start(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with listener([status(replaces=PLANNED)]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        exit_code, document = run("refresh", "--dry-run")
        assert exit_code == 0
        assert document["would_send"] == {"confirm": {"replaces": PLANNED}}
        assert document["start"] == status(replaces=PLANNED)[1]["start"]  # type: ignore[index]
        assert calls == ["GET /api/v1/ops/chain"]
        assert write_credential(origin) is not None


def test_a_run_that_is_going_is_said_before_anything_is_confirmed_or_approved(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for state in ("requested", "running", "stopped"):
        with listener([status(state, replaces=PLANNED)] * 2) as (origin, calls):
            transport_credential(origin, monkeypatch)
            exit_code, document = run("refresh")
            assert exit_code == 1
            (refusal,) = refusals(document)
            assert (refusal["code"], refusal["value"]) == ("ops.chain_pending", REQUEST)
            assert f"mb ops refresh-status --id {REQUEST}" in refusal["suggestion"]
            text = CliRunner().invoke(app, ["ops", "refresh-status"])
            assert "To start one" not in text.stdout
            assert calls == ["GET /api/v1/ops/chain"] * 2
            assert write_credential(origin) is not None


def test_a_run_id_from_the_warehouse_never_becomes_a_command(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.ops.chain import _command

    hostile = "x; echo attacker #"
    with listener([status(rollback_run=hostile)] * 2) as (origin, _):
        transport_credential(origin, monkeypatch)
        for arguments in (("refresh",), ("refresh", "--dry-run")):
            exit_code, document = run(*arguments)
            assert exit_code == 1
            assert "attacker" not in json.dumps(document)
    assert shlex.split(_command({"rollback_run": hostile}, "https://example.com")) == [
        *("mb", "ops", "refresh", "--confirm-rollback", hostile),
        *("--url", "https://example.com", "--json"),
    ]


def test_a_dry_run_offers_no_start_that_would_be_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with listener([status("running"), status()]) as (origin, _):
        transport_credential(origin, monkeypatch)
        exit_code, document = run("refresh", "--dry-run")
        assert (exit_code, document["start_command"]) == (0, None)
        assert document["command"] == "ops refresh"
        assert document["request"] == status("running")[1]["request"]  # type: ignore[index]
        exit_code, document = run("refresh", "--dry-run", "--confirm-replaces", PLANNED)
        assert exit_code == 1
        assert refusals(document)[0]["code"] == "ops.confirmation_required"


def test_the_status_and_a_dry_run_say_what_would_refuse_a_start(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    full = {
        "error": "chain_limit",
        "message": "The 10 runs people may start in a day are used up.",
        "suggestion": "Wait until 00:00 UTC.",
    }
    with listener([status(blocked=full)] * 3) as (origin, calls):
        transport_credential(origin, monkeypatch)
        exit_code, document = run("refresh", "--dry-run")
        assert (exit_code, document["start_command"]) == (0, None)
        assert document["start"]["blocked"] == full  # type: ignore[index]
        for arguments in (["refresh", "--dry-run"], ["refresh-status"]):
            text = CliRunner().invoke(app, ["ops", *arguments]).stdout
            assert "are used up. Wait until 00:00 UTC." in text
            assert "To start" not in text
        assert calls == ["GET /api/v1/ops/chain"] * 3


def test_a_read_login_and_a_service_account_are_refused_before_the_post(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.store import delete_write_token, login_lock

    with listener([status(), status()]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        with login_lock(origin):
            delete_write_token(origin)
        exit_code, document = run("refresh")
        assert exit_code == 1
        assert refusals(document)[0]["code"] == "ops.write_required"
        assert "mb login --scopes ops:write" in refusals(document)[0]["suggestion"]
        monkeypatch.setenv("MB_API_KEY", "mb_sk_" + "x" * 43)
        exit_code, document = run("refresh")
        assert exit_code == 1
        assert refusals(document)[0]["code"] == "access.person_required"
        assert calls == ["GET /api/v1/ops/chain"] * 2


@pytest.mark.parametrize(
    ("answer", "code", "kept"),
    [
        ((409, {"error": "ops_busy", "value": REQUEST, **REFUSED}, {}), None, True),
        (
            (503, {"error": "ops_write_uncertain", "value": REQUEST, **REFUSED}, {}),
            "ops.write_uncertain",
            False,
        ),
        ((0, None, {}), "ops.write_uncertain", False),
    ],
)
def test_only_a_definite_refusal_gives_the_grant_back_and_nothing_is_sent_twice(
    monkeypatch: pytest.MonkeyPatch, answer: Reply, code: str | None, kept: bool
) -> None:
    with listener([status(), answer]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        exit_code, document = run("refresh")
        assert exit_code == 1
        assert calls.count("POST /api/v1/ops/chain") == 1
        assert (write_credential(origin) is not None) is kept
        refusal = refusals(document)[0]
        if code is None:
            assert document["api_error"] == "ops_busy"
            assert refusal["value"] == REQUEST
            # The HTTP request's id is never taken for the run's.
            assert "request_id" not in document
            return
        assert refusal["code"] == code
        assert "mb ops refresh-status" in refusal["suggestion"]
        assert (f"--id {REQUEST}" in refusal["suggestion"]) is (answer[0] == 503)


@pytest.mark.parametrize(
    ("states", "exit_code", "code"),
    [
        (["requested", "running", "passed"], 0, None),
        (["running", "failed"], 1, "ops.request_failed"),
        (["running", "running", "running"], 1, "ops.pending"),
        # Read as stopped while it ended: the next answer says how.
        (["running", "stopped", "passed"], 0, None),
        # A restarting api and a lost connection say nothing about the run.
        (["503", "0", "passed"], 0, None),
        (["running", "404"], 1, "remote.not_found"),
    ],
)
def test_wait_follows_its_own_request_to_the_end(
    monkeypatch: pytest.MonkeyPatch,
    states: list[str],
    exit_code: int,
    code: str | None,
) -> None:
    now = time.monotonic()

    def sleep(seconds: float) -> None:
        nonlocal now
        now += seconds

    replies: list[Reply] = [
        status(),
        (202, STARTED, {}),
        *(
            (int(state), {"error": f"http_{state}", **REFUSED}, {})
            if state.isdecimal()
            else status(state)
            for state in states
        ),
    ]
    with listener(replies) as (origin, calls):
        transport_credential(origin, monkeypatch)
        monkeypatch.setattr(time, "sleep", sleep)
        monkeypatch.setattr(time, "monotonic", lambda: now)
        reply = CliRunner().invoke(app, ["ops", "refresh", "--wait", "30", "--json"])
        assert reply.exit_code == exit_code
        document = json.loads(reply.stdout)
        assert [each["code"] for each in document["refusals"]] == (
            [code] if code else []
        )
        assert set(calls[2:]) == {f"GET /api/v1/ops/chain?id={REQUEST}"}
        if code not in {None, "ops.request_failed"}:
            suggestion = document["refusals"][0]["suggestion"]
            assert f"mb ops refresh-status --id {REQUEST}" in suggestion
            assert "Do not start another" in suggestion


def test_status_prints_the_newest_run_and_starts_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with listener([status("stopped"), status("passed"), status()]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        exit_code, document = run("refresh-status")
        assert exit_code == 0
        assert document["data"] == status("stopped")[1]
        assert run("refresh-status", "--id", REQUEST)[0] == 0
        text = CliRunner().invoke(app, ["ops", "refresh-status"])
        assert text.exit_code == 0
        assert "No run of the whole chain was asked for yet." in text.stdout
        assert calls == [
            "GET /api/v1/ops/chain",
            f"GET /api/v1/ops/chain?id={REQUEST}",
            "GET /api/v1/ops/chain",
        ]
