import json
import shlex
import socket
import sys
import time
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app


def test_dry_run_succeeds_without_credentials_and_sends_nothing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    for name in ("MB_URL", "MB_API_KEY", "MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
        monkeypatch.delenv(name, raising=False)
    reply = CliRunner().invoke(
        app,
        [
            "ops",
            "rollback",
            "--expect",
            REQUEST_ID,
            "--dry-run",
            "--url",
            "http://127.0.0.1:1",
            "--json",
        ],
    )
    assert reply.exit_code == 0, reply.stdout
    document = json.loads(reply.stdout)
    assert document["authorization_checked"] is False
    assert document["dry_run"] is True
    assert '+  "job": "rollback"' in document["diff"]
    assert f'+    "expected_run_id": "{REQUEST_ID}"' in document["diff"]
    assert document["changed"] == []
    assert "next" not in document
    assert list(home.rglob("*")) == []


@pytest.mark.parametrize("status", ["passed", "failed"])
def test_a_finished_rollback_names_the_verify_command_next(
    status: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    final = request(status, report() if status == "passed" else None)
    with listener([(202, request(), {}), (200, final, {})]) as (origin, _):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "5", "--json"]
        )
    document = json.loads(reply.stdout)
    assert reply.exit_code == (0 if status == "passed" else 1), document
    if status == "failed":
        assert "next" not in document
        return
    assert shlex.split(document["next"]) == [
        "mb",
        "verify",
        "--url",
        origin,
        "--sha",
        "SHA",
        "--baseline",
        "FILE",
        "--pr-body",
        "NOTE",
        "--json",
    ]


@pytest.mark.parametrize("value", [None, "00000000-0000-0000-0000-000000000000"])
def test_rollback_preview_and_nil_refuse_without_a_read(
    value: str | None,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in ("MB_URL", "MB_API_KEY", "MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
        monkeypatch.delenv(name, raising=False)
    args = ["ops", "rollback", "--url", "http://127.0.0.1:1", "--json"]
    args += ["--dry-run"] if value is None else ["--expect", value]
    result = CliRunner().invoke(app, args)
    assert result.exit_code == 1, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "ops.expected_run_required"
    assert refusal["field"] == "expected_run_id"
    assert refusal["value"] == value
    assert "--expect" in refusal["suggestion"]


REQUEST_ID = str(uuid4())


@pytest.fixture(autouse=True)
def fake_poll_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """In-process polls sleep on a fake clock; deadlines keep their arithmetic.

    A poll after an accepted job waits a real second otherwise. Child processes
    of this file keep the real clock.
    """
    from types import SimpleNamespace

    from metrics_book.ops import jobs

    clock = SimpleNamespace(now=0.0)

    def sleep(seconds: float) -> None:
        clock.now += seconds

    monkeypatch.setattr(
        jobs,
        "time",
        SimpleNamespace(monotonic=lambda: clock.now, sleep=sleep, time=time.time),
    )


@pytest.mark.parametrize("enqueue", [False, True])
@pytest.mark.parametrize(
    ("asked", "code"),
    [
        (["rollback", "--expect", REQUEST_ID], "export_unsealed_generation"),
        (["bench", "--scale", "0.1"], "benchmark_warehouse_bills"),
    ],
)
def test_a_refused_job_preserves_the_worker_refusal(
    enqueue: bool, asked: list[str], code: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    refusal = {
        "code": code,
        "field": "source_run_id",
        "value": REQUEST_ID,
        "rule": "Rollback requires sealed inputs.",
        "suggestion": "Build and publish a new run with the current runner.",
    }
    outcome = report()
    outcome["items"] = []
    outcome["checks"] = [dict(refusal, passed=False, evidence="failed")]
    replies = [(202, request(), {})] if enqueue else []
    replies.append((200, request("failed", outcome), {}))
    args = asked if enqueue else ["request", REQUEST_ID]
    with listener(replies) as (origin, _):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(app, ["ops", *args, "--json"])
    document = json.loads(reply.stdout)
    assert reply.exit_code == 1, document
    assert document["refusals"] == [refusal]
    assert document["checks"] == [dict(refusal, passed=False)]


def request(status: str = "queued", report: object = None) -> dict[str, object]:
    return {
        "request_id": REQUEST_ID,
        "run_id": None,
        "status": status,
        "result": report,
    }


def report(passed: bool = True) -> dict[str, object]:
    return {
        "as_of": "2026-11-02T00:00:00Z",
        "git_sha": "a" * 40,
        "items": [
            {
                "kind": "storage",
                "name": "remote\n\x1b[31m|\u202e",
                "values": {"bytes": "9007199254740999", "unknown": None},
            }
        ],
        "checks": [
            {
                "code": "capacity",
                "field": "bytes",
                "value": 123,
                "rule": "enough space",
                "passed": passed,
                "suggestion": "free space",
                "evidence": "measured",
            }
        ],
        "next_cursor": None,
    }


@contextmanager
def listener(
    replies: list[tuple[int, object, dict[str, str]]],
    observed: list[dict[str, object]] | None = None,
    on_request: Callable[[], None] | None = None,
) -> Iterator[tuple[str, list[str]]]:
    responses = deque(replies)
    calls: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.read_reply()

        def do_GET(self) -> None:
            if self.path == "/api/v1/ops/rollback/current":
                # Existing transport cases exercise enqueue and polling replies.
                content = json.dumps({"run_id": REQUEST_ID}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)
                return
            self.read_reply()

        def read_reply(self) -> None:
            calls.append(f"{self.command} {self.path}")
            payload = self.rfile.read(int(self.headers.get("content-length", "0")))
            if observed is not None:
                observed.append(
                    {
                        "body": payload.decode(),
                        "authorization": self.headers.get("authorization"),
                        "path": self.path,
                    }
                )
            status, body, headers = responses.popleft()
            if on_request is not None:
                on_request()
            if status == 0:
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            content = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(content)))
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(content)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", calls
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
        assert not responses, "Expected transport requests were not sent"


@pytest.fixture(autouse=True)
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in ("MB_URL", "MB_API_KEY", "MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
        monkeypatch.delenv(name, raising=False)


def transport_credential(origin: str, monkeypatch: pytest.MonkeyPatch) -> None:
    # This listener tests transport and rendering, never authentication or policy.
    monkeypatch.setenv("MB_URL", origin)
    from metrics_book.remote.store import (
        LoginToken,
        WriteToken,
        login_lock,
        write_login,
        write_write_token,
    )

    with login_lock(origin):
        write_login(
            origin,
            LoginToken(
                "synthetic-read",
                "synthetic-refresh",
                int(time.time()) + 3600,
                "metrics:read offline_access",
            ),
        )
        write_write_token(
            origin,
            WriteToken(
                "synthetic-write", int(time.time()) + 3600, "metrics:read ops:write"
            ),
        )


def test_lost_post_response_is_uncertain_without_a_second_post(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with listener([(0, None, {})]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "0", "--json"]
        )
        assert reply.exit_code == 1
        document = json.loads(reply.stdout)
        assert document["refusals"][0]["code"] == "ops.write_uncertain"
        suggestion = document["refusals"][0]["suggestion"]
        assert "mb ops audit --limit 20 --json" in suggestion
        assert f"--from {document['post_started_at']}" in suggestion
        assert f"--url {origin}" in suggestion
        assert suggestion.count(f"--url {origin}") == 2
        assert "ops_reader" in suggestion and "administrator" in suggestion
        assert "mb ops request <id> --watch --json" in suggestion
        assert "do not submit again" in suggestion.lower()
        assert document["origin"] == origin
        assert calls == ["POST /api/v1/ops/jobs/rollback"]


@pytest.mark.parametrize("status", ["queued", "running", "passed", "failed", "skipped"])
@pytest.mark.parametrize("device", [False, True])
def test_request_single_get_preserves_actual_outcome(
    status: str, monkeypatch: pytest.MonkeyPatch, device: bool
) -> None:
    payload = request(status, report() if status == "passed" else None)
    with listener([(200, payload, {})]) as (origin, calls):
        if device:
            transport_credential(origin, monkeypatch)
        else:
            monkeypatch.setenv("MB_URL", origin)
            monkeypatch.setenv("MB_API_KEY", "mb_sk_" + "x" * 43)
        reply = CliRunner().invoke(app, ["ops", "request", REQUEST_ID, "--json"])
        document = json.loads(reply.stdout)
        assert reply.exit_code == (1 if status in {"failed", "skipped"} else 0)
        assert document["data"] == payload
        assert document["job_request_id"] == REQUEST_ID
        assert calls == [f"GET /api/v1/ops/requests/{REQUEST_ID}"]
        if reply.exit_code:
            assert document["refusals"][0]["code"] == "ops.request_failed"


def test_wait_zero_is_acceptance_and_watch_deadline_is_pending(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with listener([(202, request(), {}), (200, request("running"), {})]) as (
        origin,
        calls,
    ):
        transport_credential(origin, monkeypatch)
        accepted = CliRunner().invoke(app, ["ops", "disk", "--wait", "0", "--json"])
        assert accepted.exit_code == 0
        assert json.loads(accepted.stdout)["data"]["status"] == "queued"
        assert json.loads(accepted.stdout)["job_request_id"] == REQUEST_ID
        assert REQUEST_ID in accepted.stderr and origin in accepted.stderr
        pending = CliRunner().invoke(
            app, ["ops", "request", REQUEST_ID, "--watch", "--wait", "1", "--json"]
        )
        assert pending.exit_code == 1
        document = json.loads(pending.stdout)
        assert document["refusals"][0]["code"] == "ops.pending"
        assert (
            f"mb ops request {REQUEST_ID} --watch --json"
            in document["refusals"][0]["suggestion"]
        )
        assert len(calls) == 2


def test_disk_fetches_full_check_outcome_and_polling_honours_retry_after(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    refusal = {
        "error": "rate_limited",
        "message": "wait",
        "field": "request",
        "value": None,
        "rule": "allowance",
        "suggestion": "wait",
    }
    with listener(
        [
            (202, request(), {}),
            (429, refusal, {"retry-after": "2"}),
            (200, request("passed", report()), {}),
            (200, report(False), {}),
        ]
    ) as (origin, calls):
        transport_credential(origin, monkeypatch)
        clock = 0.0
        sleeps: list[float] = []

        def sleep(seconds: float) -> None:
            nonlocal clock
            sleeps.append(seconds)
            clock += seconds

        from metrics_book.ops import jobs

        monkeypatch.setattr(jobs.time, "sleep", sleep)
        monkeypatch.setattr(jobs.time, "monotonic", lambda: clock)
        reply = CliRunner().invoke(app, ["ops", "disk", "--wait", "6", "--json"])
        assert sleeps == [1.0, 2.0]
        assert reply.exit_code == 1
        document = json.loads(reply.stdout)
        assert document["data"] == report(False)
        assert document["checks"][0]["value"] == 123
        assert document["refusals"][0]["code"] == "ops.check_failed"
        assert calls[-1] == f"GET /api/v1/ops/disk/{REQUEST_ID}"


@pytest.mark.parametrize("status", [403, 503, 202])
def test_definite_refusal_and_uncertain_commit_keep_safe_metadata(
    status: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    body = {
        "error": "ops_scope_required" if status == 403 else "ops_write_uncertain",
        "message": "refused",
        "field": "scope" if status == 403 else "request_id",
        "value": "metrics:read" if status == 403 else REQUEST_ID,
        "rule": "explicit grant",
        "suggestion": "Run mb login --scopes ops:write",
    }
    with listener([(status, body, {"x-request-id": "transport-correlation"})]) as (
        origin,
        calls,
    ):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--json"]
        )
        assert reply.exit_code == 1
        document = json.loads(reply.stdout)
        assert document["refusals"][0]["code"] == (
            "remote.forbidden" if status == 403 else "ops.write_uncertain"
        )
        assert document["http_request_id"] == "transport-correlation"
        assert "request_id" not in document
        assert document["origin"] == origin
        if status == 503:
            assert document["job_request_id"] == REQUEST_ID
            assert REQUEST_ID in document["refusals"][0]["suggestion"]
        elif status == 403:
            assert "--scopes ops:write" in document["refusals"][0]["suggestion"]
        assert len(calls) == 1


def test_dry_run_precedes_origin_credentials_and_filesystem(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.ops.jobs import execute_job

    events: list[str] = []
    active = True

    def audit(event: str, args: tuple[object, ...]) -> None:
        if active and event in {"open", "socket.connect", "os.mkdir", "os.rename"}:
            events.append(event)

    sys.addaudithook(audit)
    try:
        result = execute_job(
            "rollback", {}, url="not even an origin", wait_seconds=60, dry_run=True
        )
    finally:
        active = False
    assert result.ok and result.details["authorization_checked"] is False
    assert events == []


def test_renderer_escapes_and_bounds_without_losing_json(
    capsys: pytest.CaptureFixture[str],
) -> None:
    import typer

    from metrics_book.ops.jobs import _emit, _outcome, job_text
    from metrics_book.remote.contracts import WireReply, json_value

    payload = report()
    payload["items"] = payload["items"] * 100
    before = json.dumps(payload)
    text = job_text(json_value(payload))
    assert len(text.splitlines()) <= 40
    assert "\\u001b" in text and "\\n" in text and "\\u202e" in text
    assert not any(control in text for control in ("\x1b", "\r", "\t", "\u202e"))
    assert json.dumps(payload) == before
    failed = report(False)
    failed["checks"][0]["rule"] = "remote\x1b[31m\n\u202e"
    with pytest.raises(typer.Exit):
        _emit(
            "ops disk", _outcome(WireReply(200, json_value(failed), None, None)), False
        )
    error = capsys.readouterr().err
    assert "\x1b" not in error and "\u202e" not in error
    assert "\\n" in error and "\\u202e" in error


@pytest.mark.parametrize(
    "leaf,args",
    [
        ("explain", ["select 1"]),
        ("bench", []),
        ("bench", ["--scale", "0"]),
        ("bench", ["--scale", "nan"]),
        ("rollback", ["--wait", "301"]),
        ("request", [REQUEST_ID, "--wait", "-1"]),
    ],
)
def test_misuse_is_offline(leaf: str, args: list[str]) -> None:
    assert CliRunner().invoke(app, ["ops", leaf, "--help"]).exit_code == 0
    reply = CliRunner().invoke(app, ["ops", leaf, *args, "--json"])
    assert reply.exit_code == 2
    assert json.loads(reply.stdout)["refusals"][0]["code"] == "usage"


@pytest.mark.parametrize("status", [503, 500, 0, 401, 404, 200])
@pytest.mark.parametrize("stage", ["poll", "disk_report"])
def test_accepted_job_survives_every_poll_failure(
    status: int,
    stage: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failure = (
        {
            "error": "unavailable",
            "message": "retry",
            "field": "request",
            "value": None,
            "rule": "ready",
            "suggestion": "retry",
        }
        if status != 200
        else {}
    )
    replies = [(202, request(), {})]
    if stage == "disk_report":
        replies.append((200, request("passed", report()), {}))
    replies.append((status, failure, {"x-request-id": "poll-correlation"}))
    with listener(replies) as (origin, calls):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(
            app,
            [
                "ops",
                "disk" if stage == "disk_report" else "rollback",
                *(["--expect", REQUEST_ID] if stage == "poll" else []),
                "--wait",
                "5",
                "--json",
            ],
        )
        assert reply.exit_code == 1
        document = json.loads(reply.stdout)
        assert document["job_request_id"] == REQUEST_ID
        assert document["origin"] == origin
        assert document.get("http_request_id") in {None, "poll-correlation"}
        assert "request_id" not in document
        suggestion = document["refusals"][0]["suggestion"]
        assert f"mb ops request {REQUEST_ID} --watch --json" in suggestion
        assert "do not submit again" in suggestion.lower()
        assert sum(call.startswith("POST ") for call in calls) == 1


def test_retry_after_stops_at_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    from metrics_book.ops import jobs

    elapsed = 0.0

    def sleep(seconds: float) -> None:
        nonlocal elapsed
        elapsed += seconds

    monkeypatch.setattr(jobs.time, "monotonic", lambda: elapsed)
    monkeypatch.setattr(jobs.time, "sleep", sleep)
    with listener([(429, {}, {"retry-after": "300"})]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(
            app, ["ops", "request", REQUEST_ID, "--watch", "--wait", "2", "--json"]
        )
        assert reply.exit_code == 1
        assert json.loads(reply.stdout)["refusals"][0]["code"] == "ops.pending"
        assert elapsed == 2
        assert len(calls) == 1


def test_failed_is_terminal_while_watching(monkeypatch: pytest.MonkeyPatch) -> None:
    with listener([(200, request("failed"), {})]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(
            app, ["ops", "request", REQUEST_ID, "--watch", "--wait", "2", "--json"]
        )
        assert reply.exit_code == 1
        assert json.loads(reply.stdout)["refusals"][0]["code"] == "ops.request_failed"
        assert len(calls) == 1


@pytest.mark.parametrize("value", ["not-an-id", "synthetic\nrequest", "12345678" * 4])
def test_uncertain_id_requires_canonical_uuid(
    value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    with listener(
        [
            (
                503,
                {"error": "ops_write_uncertain", "field": "request_id", "value": value},
                {},
            )
        ]
    ) as (origin, _):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--json"]
        )
        document = json.loads(reply.stdout)
        assert reply.exit_code == 1
        assert "job_request_id" not in document
        assert value not in document["refusals"][0]["suggestion"]
        assert "mb ops audit --limit 20 --json" in document["refusals"][0]["suggestion"]


def test_rendered_successful_checks_and_sha_are_escaped() -> None:
    from metrics_book.ops.jobs import job_text
    from metrics_book.remote.contracts import json_value

    hostile = "remote\n\x1b[31m\u202e|text"
    payload = report()
    payload["git_sha"] = hostile
    payload["checks"][0]["rule"] = hostile
    text = job_text(json_value(payload))
    assert hostile not in text and "\u202e" not in text
    assert text.count("\\u202e") == 3
    assert text.count("\\n") == 3
    assert "\\u001b" in text.splitlines()[-1]
    assert "\\|" in text.splitlines()[-1]


def test_complaints_keep_full_json_but_cap_text(
    capsys: pytest.CaptureFixture[str],
) -> None:
    import typer

    from metrics_book.ops.jobs import _emit, _outcome
    from metrics_book.remote.contracts import WireReply, json_value

    payload = report(False)
    payload["checks"] *= 100
    result = _outcome(WireReply(200, json_value(payload), None, None))
    with pytest.raises(typer.Exit):
        _emit("ops disk", result, False)
    assert len(capsys.readouterr().err.splitlines()) <= 40
    assert len(result.document("ops disk")["checks"]) == 100
    assert all(refusal.code == "ops.check_failed" for refusal in result.refusals)


def test_bad_scopes_refuse_even_in_offline_preview() -> None:
    reply = CliRunner().invoke(
        app,
        [
            "login",
            "--scopes",
            "ops:write arbitrary",
            "--dry-run",
            "--url",
            "http://127.0.0.1:1",
            "--json",
        ],
    )
    assert reply.exit_code == 2
    assert json.loads(reply.stdout)["refusals"][0]["code"] == "usage"


def test_write_preview_names_scope_and_separate_file() -> None:
    from metrics_book.remote.store import (
        LoginToken,
        credentials_path,
        login_lock,
        write_login,
    )

    with login_lock("http://127.0.0.1:1"):
        write_login(
            "http://127.0.0.1:1",
            LoginToken("synthetic-read", "synthetic-refresh", 0, "read"),
        )
    before = credentials_path().read_bytes()
    reply = CliRunner().invoke(
        app,
        [
            "login",
            "--scopes",
            "ops:write",
            "--dry-run",
            "--url",
            "http://127.0.0.1:1",
            "--json",
        ],
    )
    assert reply.exit_code == 0
    document = json.loads(reply.stdout)
    assert "metrics:read ops:write" in document["diff"]
    assert "ops-write.json" in document["diff"]
    assert "credentials.json" not in document["diff"]
    assert credentials_path().read_bytes() == before
    assert not credentials_path().with_name("ops-write.json").exists()


# Each reply kind with one requested scope; every scope is sent at least once.
@pytest.mark.parametrize(
    ("reply_kind", "scope"),
    [
        ("valid", "ops:write"),
        ("refresh", "metrics:read ops:write"),
        ("missing_scope", "metrics:read offline_access ops:write"),
        ("long_expiry", "ops:write"),
    ],
)
def test_write_device_grant_never_replaces_or_refreshes_read_login(
    scope: str, reply_kind: str
) -> None:
    from metrics_book.remote.store import (
        LoginToken,
        credentials_path,
        login_lock,
        write_login,
    )

    challenge = {
        "device_code": "synthetic-device-code",
        "user_code": "BCDFGHJK",
        "verification_uri": "",
        "expires_in": 30,
        "interval": 1,
    }
    body = {
        "access_token": "synthetic-write",
        "token_type": "Bearer",
        "expires_in": 3601 if reply_kind == "long_expiry" else 3600,
        "scope": "metrics:read"
        if reply_kind == "missing_scope"
        else "metrics:read ops:write",
    }
    if reply_kind == "refresh":
        body["refresh_token"] = "synthetic-refresh"
    observed: list[dict[str, object]] = []
    with listener([(200, challenge, {}), (200, body, {})], observed) as (origin, calls):
        challenge["verification_uri"] = origin + "/device"
        with login_lock(origin):
            write_login(
                origin,
                LoginToken(
                    "synthetic-read",
                    "synthetic-read-refresh",
                    int(time.time()) + 3600,
                    "metrics:read offline_access",
                ),
            )
        before = credentials_path().read_bytes()
        reply = CliRunner().invoke(
            app, ["login", "--scopes", scope, "--url", origin, "--json"]
        )
        assert credentials_path().read_bytes() == before
        assert json.loads(str(observed[0]["body"]))["scope"] == "metrics:read ops:write"
        path = credentials_path().with_name("ops-write.json")
        document = json.loads(reply.stdout)
        if reply_kind == "valid":
            assert reply.exit_code == 0
            assert path.is_file() and path.stat().st_mode & 0o777 == 0o600
            entry = json.loads(path.read_bytes())[origin]
            assert set(entry) == {"access_token", "expires_at", "scope"}
        else:
            assert reply.exit_code == 1
            assert document["refusals"][0]["code"] == "remote.protocol"
            assert not path.exists()
        assert "synthetic-write" not in reply.stdout + reply.stderr
        assert len(calls) == 2


def test_write_grant_requires_read_login_and_refresh_failure_is_not_job_submission(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.store import LoginToken, login_lock, write_login

    with listener([]) as (origin, calls):
        reply = CliRunner().invoke(
            app, ["login", "--scopes", "ops:write", "--url", origin, "--json"]
        )
        assert reply.exit_code == 1
        assert json.loads(reply.stdout)["refusals"][0]["code"] == "auth.missing"
        assert calls == []
    with listener([(503, {}, {})]) as (origin, calls):
        with login_lock(origin):
            write_login(
                origin,
                LoginToken(
                    "synthetic-read",
                    "synthetic-refresh",
                    0,
                    "metrics:read offline_access",
                ),
            )
        reply = CliRunner().invoke(app, ["ops", "disk", "--url", origin, "--json"])
        document = json.loads(reply.stdout)
        assert reply.exit_code == 1
        assert document["refusals"][0]["code"] == "remote.unavailable"
        assert "mb login" in document["refusals"][0]["suggestion"]
        assert calls == ["POST /api/auth/oauth2/token"]


def test_write_token_is_only_sent_to_its_origin_and_only_for_enqueue() -> None:
    from metrics_book.remote.client import ApiClient
    from metrics_book.remote.store import (
        LoginToken,
        WriteToken,
        credentials_path,
        login_lock,
        write_login,
        write_write_token,
    )

    own: list[dict[str, object]] = []
    foreign: list[dict[str, object]] = []
    with (
        listener([(202, request(), {}), (200, request(), {})], own) as (origin, _),
        listener([(202, request(), {})], foreign) as (other, _),
    ):
        for target, token in (
            (origin, "synthetic-read-one"),
            (other, "synthetic-read-two"),
        ):
            with login_lock(target):
                write_login(
                    target,
                    LoginToken(
                        token,
                        "synthetic-refresh",
                        int(time.time()) + 3600,
                        "metrics:read offline_access",
                    ),
                )
        before = credentials_path().read_bytes()
        with login_lock(origin):
            write_write_token(
                origin,
                WriteToken(
                    "synthetic-write-one",
                    int(time.time()) + 3600,
                    "metrics:read ops:write",
                ),
            )
        client = ApiClient(origin)
        client.call("ops_enqueue_job", path_parameters={"job": "ops_disk"}, body={})
        client.call("ops_request", path_parameters={"id": REQUEST_ID})
        ApiClient(other).call(
            "ops_enqueue_job", path_parameters={"job": "ops_disk"}, body={}
        )
        assert [row["authorization"] for row in own] == [
            "Bearer synthetic-write-one",
            "Bearer synthetic-read-one",
        ]
        assert [row["authorization"] for row in foreign] == [
            "Bearer synthetic-read-two"
        ]
        assert credentials_path().read_bytes() == before


def test_logout_reports_both_removed_credential_files() -> None:
    from metrics_book.remote.device import perform_logout
    from metrics_book.remote.store import (
        LoginToken,
        WriteToken,
        credentials_path,
        login_lock,
        ops_write_path,
        write_login,
        write_write_token,
    )

    origin = "https://one.example"
    with login_lock(origin):
        write_login(
            origin, LoginToken("synthetic-read", "synthetic-refresh", 0, "read")
        )
        write_write_token(
            origin, WriteToken("synthetic-write", 0, "metrics:read ops:write")
        )
    result = perform_logout(origin, dry_run=False)
    assert set(result.changed) == {str(credentials_path()), str(ops_write_path())}
    assert not ops_write_path().exists()


@pytest.mark.parametrize("status", [0, 503, 202])
def test_uncertain_rollback_spends_the_write_grant(
    status: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.remote.store import ops_write_path

    uncertain = {
        "error": "ops_write_uncertain",
        "field": "request_id",
        "value": REQUEST_ID,
    }
    if status == 202:
        uncertain = {"request_id": REQUEST_ID, "status": "invalid"}
    observed: list[dict[str, object]] = []
    with listener([(status, uncertain, {}), (403, {}, {})], observed) as (
        origin,
        calls,
    ):
        transport_credential(origin, monkeypatch)
        result = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "0", "--json"]
        )
        assert result.exit_code == 1
        document = json.loads(result.stdout)
        assert document["refusals"][0]["code"] == "ops.write_uncertain"
        assert not ops_write_path().exists()
        if status:
            assert document["job_request_id"] == REQUEST_ID
            assert f"--url {origin}" in document["refusals"][0]["suggestion"]
        retried = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "0", "--json"]
        )
        assert retried.exit_code == 1
        assert [row["authorization"] for row in observed] == [
            "Bearer synthetic-write",
            "Bearer synthetic-read",
        ]
        assert len(calls) == 2


@pytest.mark.parametrize("status", [403, 409, 429])
def test_definite_refusal_restores_the_write_grant_at_0600(
    status: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.remote.store import ops_write_path

    refusal = {
        "error": "ops_scope_required",
        "message": "denied",
        "field": "scope",
        "value": "read",
        "rule": "permission",
        "suggestion": "Run mb login --scopes ops:write.",
    }
    observed: list[dict[str, object]] = []
    during: list[bool] = []
    with listener(
        [(status, refusal, {})],
        observed,
        lambda: during.append(ops_write_path().exists()),
    ) as (origin, _):
        transport_credential(origin, monkeypatch)
        result = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "0", "--json"]
        )
        assert result.exit_code == 1
        assert during == [False]
        assert ops_write_path().is_file()
        assert ops_write_path().stat().st_mode & 0o777 == 0o600
        assert (
            json.loads(ops_write_path().read_bytes())[origin]["access_token"]
            == "synthetic-write"
        )
        if status == 403:
            assert (
                f"mb login --scopes ops:write --url {origin}"
                in json.loads(result.stdout)["refusals"][0]["suggestion"]
            )


def test_connection_refused_restores_without_sending(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.store import ops_write_path

    with socket.socket() as closed:
        closed.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{closed.getsockname()[1]}"
    transport_credential(origin, monkeypatch)
    result = CliRunner().invoke(
        app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "0", "--json"]
    )
    assert result.exit_code == 1
    assert json.loads(result.stdout)["request_may_have_reached_server"] is False
    assert ops_write_path().stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize("job", ["disk", "rollback"])
def test_rejected_write_token_is_removed_on_401(
    job: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.remote.store import ops_write_path

    observed: list[dict[str, object]] = []
    with listener([(401, {}, {}), (403, {}, {})], observed) as (origin, _):
        transport_credential(origin, monkeypatch)
        result = CliRunner().invoke(
            app,
            [
                "ops",
                job,
                *(["--expect", REQUEST_ID] if job == "rollback" else []),
                "--wait",
                "0",
                "--json",
            ],
        )
        assert result.exit_code == 1
        assert not ops_write_path().exists()
        retried = CliRunner().invoke(
            app,
            [
                "ops",
                job,
                *(["--expect", REQUEST_ID] if job == "rollback" else []),
                "--wait",
                "0",
                "--json",
            ],
        )
        assert retried.exit_code == 1
        assert [row["authorization"] for row in observed] == [
            "Bearer synthetic-write",
            "Bearer synthetic-read",
        ]


def test_spend_failure_sends_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    import errno

    active = False

    def fail_unlink(event: str, args: tuple[object, ...]) -> None:
        if active and event == "os.remove" and args[0] == "ops-write.json":
            raise OSError(errno.EACCES, "synthetic unlink failure")

    sys.addaudithook(fail_unlink)
    with listener([]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        active = True
        try:
            result = CliRunner().invoke(
                app,
                ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "0", "--json"],
            )
        finally:
            active = False
        assert result.exit_code == 1
        document = json.loads(result.stdout)
        assert document["refusals"][0]["code"] == "auth.storage"
        assert "ops-write.json" in document["refusals"][0]["suggestion"]
        assert calls == []


def test_file_fault_after_send_cannot_drop_the_job_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import fcntl

    from metrics_book.remote.store import (
        WriteToken,
        login_lock,
        ops_write_path,
        write_write_token,
    )

    unlocked: list[bool] = []

    def fault() -> None:
        with ops_write_path().with_name(".credentials.lock").open() as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                unlocked.append(False)
            else:
                unlocked.append(True)
        ops_write_path().chmod(0o644)

    with listener(
        [(202, request(), {}), (200, request("passed", report()), {})], on_request=fault
    ) as (origin, calls):
        transport_credential(origin, monkeypatch)
        with login_lock(origin):
            write_write_token(
                "https://other.example",
                WriteToken(
                    "synthetic-other", int(time.time()) + 3600, "metrics:read ops:write"
                ),
            )
        result = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "5", "--json"]
        )
        assert result.exit_code == 0
        assert json.loads(result.stdout)["job_request_id"] == REQUEST_ID
        assert len(calls) == 2
        assert unlocked == [True, True]


@pytest.mark.parametrize("preview", [False, True])
def test_bad_write_store_refuses_before_approval_and_logout_removes_it(
    preview: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.remote.store import credentials_path, ops_write_path

    with listener([]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        before = credentials_path().read_bytes()
        ops_write_path().write_text("{broken")
        result = CliRunner().invoke(
            app,
            [
                "login",
                "--scopes",
                "ops:write",
                "--json",
                *(["--dry-run"] if preview else []),
            ],
        )
        assert result.exit_code == 1
        document = json.loads(result.stdout)
        assert document["refusals"][0]["field"] == "ops-write.json"
        assert "ops-write.json" in document["refusals"][0]["suggestion"]
        assert "credentials.json" not in document["refusals"][0]["suggestion"]
        assert credentials_path().read_bytes() == before
        assert calls == []
        logged_out = CliRunner().invoke(app, ["logout", "--json"])
        assert logged_out.exit_code == 0
        assert not ops_write_path().exists()


def test_write_preview_requires_read_login_and_logout_can_preview_only_grant(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.store import delete_login, login_lock, ops_write_path

    with listener([]) as (origin, calls):
        result = CliRunner().invoke(
            app,
            ["login", "--scopes", "ops:write", "--url", origin, "--dry-run", "--json"],
        )
        assert result.exit_code == 1
        assert json.loads(result.stdout)["refusals"][0]["code"] == "auth.missing"
        transport_credential(origin, monkeypatch)
        with login_lock(origin):
            delete_login(origin)
        result = CliRunner().invoke(
            app, ["logout", "--url", origin, "--dry-run", "--json"]
        )
        assert result.exit_code == 0
        assert "ops-write.json" in json.loads(result.stdout)["diff"]
        assert ops_write_path().exists()
        assert calls == []


@pytest.mark.parametrize("interrupt", ["SIGINT", "SIGKILL"])
def test_interrupt_during_post_leaves_no_write_grant(
    interrupt: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    import signal
    import subprocess
    from threading import Event

    from metrics_book.remote.store import ops_write_path

    started, release = Event(), Event()

    def hold() -> None:
        started.set()
        release.wait()

    with listener([(0, None, {})], on_request=hold) as (origin, _):
        transport_credential(origin, monkeypatch)
        child = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "from metrics_book.cli import app; app()",
                "ops",
                "rollback",
                "--expect",
                REQUEST_ID,
                "--url",
                origin,
                "--json",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            assert started.wait(60)
            assert not ops_write_path().exists()
            child.send_signal(getattr(signal, interrupt))
            child.wait(timeout=60)
            assert not ops_write_path().exists()
        finally:
            release.set()
            if child.poll() is None:
                child.kill()
            child.wait(timeout=60)


def test_job_id_is_flushed_before_the_first_poll_finishes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess
    from threading import Event

    polling, release, announced = Event(), Event(), Event()
    lines: list[str] = []
    count = 0

    def hold_poll() -> None:
        nonlocal count
        count += 1
        if count == 2:
            polling.set()
            release.wait()

    with listener(
        [(202, request(), {}), (200, request("passed", report()), {})],
        on_request=hold_poll,
    ) as (origin, _):
        transport_credential(origin, monkeypatch)
        child = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "from metrics_book.cli import app; app()",
                "ops",
                "rollback",
                "--expect",
                REQUEST_ID,
                "--url",
                origin,
                "--wait",
                "120",
                "--json",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        assert child.stderr is not None

        def read_line() -> None:
            assert child.stderr is not None
            while line := child.stderr.readline():
                if REQUEST_ID in line and origin in line:
                    lines.append(line)
                    announced.set()
                    return

        reader = Thread(target=read_line, daemon=True)
        reader.start()
        try:
            assert polling.wait(60)
            assert announced.wait(60)
            assert REQUEST_ID in lines[0] and origin in lines[0]
        finally:
            release.set()
            child.communicate(timeout=60)
            reader.join(timeout=60)
            if child.poll() is None:
                child.kill()
                child.wait(timeout=60)
        assert child.returncode == 0


def test_parallel_rollbacks_spend_under_one_lock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess

    from metrics_book.remote.store import ops_write_path

    # The listener records which fixture credential is sent, never a policy
    # answer. Prime the read credentials before the gate so their separate
    # refresh lock cannot accidentally serialize the write-grant race.
    script = """
import sys
from metrics_book.remote.client import ApiClient
from metrics_book.remote.authentication import resolve_credential
client = ApiClient(sys.argv[1])
client.credential = resolve_credential(client.origin)
print('ready', flush=True)
sys.stdin.readline()
client.call('ops_enqueue_job', path_parameters={'job':'rollback'}, body={})
"""
    for _round in range(6):
        observed: list[dict[str, object]] = []
        with listener([(202, request(), {})] * 4, observed) as (origin, _):
            transport_credential(origin, monkeypatch)
            path = ops_write_path()
            entry = json.loads(path.read_bytes())[origin]
            path.write_text(
                json.dumps(
                    {
                        origin: entry,
                        **{f"https://other-{i}.example": entry for i in range(2500)},
                    }
                )
            )
            children = [
                subprocess.Popen(
                    [sys.executable, "-c", script, origin],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                )
                for _ in range(4)
            ]
            try:
                for child in children:
                    assert child.stdout is not None
                    assert child.stdout.readline() == "ready\n"
                for child in children:
                    assert child.stdin is not None
                    child.stdin.write("send\n")
                    child.stdin.flush()
                for child in children:
                    child.communicate(timeout=15)
                    assert child.returncode == 0
                assert (
                    sum(
                        row["authorization"] == "Bearer synthetic-write"
                        for row in observed
                    )
                    == 1
                )
            finally:
                for child in children:
                    if child.poll() is None:
                        child.kill()
                    child.wait(timeout=5)


@pytest.mark.parametrize("new_approval", [False, True])
def test_refusal_recovery_preserves_the_reply_and_newer_approval(
    new_approval: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.remote.store import (
        WriteToken,
        login_lock,
        ops_write_path,
        write_write_token,
    )

    def during_post() -> None:
        with login_lock(origin):
            write_write_token(
                origin,
                WriteToken(
                    "synthetic-new-approval",
                    int(time.time()) + 3600,
                    "metrics:read ops:write",
                ),
            )
        if not new_approval:
            ops_write_path().chmod(0o644)

    with listener(
        [(409, {}, {"x-request-id": "refusal-correlation"})], on_request=during_post
    ) as (origin, _):
        transport_credential(origin, monkeypatch)
        result = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "0", "--json"]
        )
        assert result.exit_code == 1
        document = json.loads(result.stdout)
        assert document["http_status"] == 409
        assert document["http_request_id"] == "refusal-correlation"
        if new_approval:
            assert (
                json.loads(ops_write_path().read_bytes())[origin]["access_token"]
                == "synthetic-new-approval"
            )
        else:
            assert document["write_grant_recovery_failed"] is True
            assert "recovery failed" in document["refusals"][0]["suggestion"]


def test_busy_job_inspection_guidance_keeps_its_origin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failure = {
        "error": "ops_busy",
        "message": "This operational job is already pending.",
        "field": "request_id",
        "value": REQUEST_ID,
        "rule": "Only one pending rollback is allowed.",
        "suggestion": f"Inspect with mb ops request {REQUEST_ID}.",
    }
    with listener([(409, failure, {})]) as (origin, calls):
        transport_credential(origin, monkeypatch)
        reply = CliRunner().invoke(
            app, ["ops", "rollback", "--expect", REQUEST_ID, "--wait", "0", "--json"]
        )
        document = json.loads(reply.stdout)
        assert reply.exit_code == 1
        assert document["api_error"] == "ops_busy"
        suggestion = document["refusals"][0]["suggestion"]
        assert (
            f"mb ops request {REQUEST_ID} --watch --json --url {origin}" in suggestion
        )
        assert len(calls) == 1
