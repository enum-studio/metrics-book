import json
import os
import secrets
import signal
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs

import pytest

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote.store import LoginToken, login_lock, read_login, write_login


def test_partial_key_pair_configuration_never_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.authentication import resolve_credential

    origin = "http://127.0.0.1:1"
    with login_lock(origin):
        write_login(
            origin,
            LoginToken(
                secrets.token_urlsafe(),
                secrets.token_urlsafe(),
                9999999999,
                "metrics:read",
            ),
        )
    monkeypatch.setenv("MB_CLIENT_ID", "sa:sample_reader")
    with pytest.raises(RefusalError) as caught:
        resolve_credential(origin)
    assert caught.value.refusals[0].code == codes.AUTH_CONFIG
    assert caught.value.refusals[0].field == "MB_PRIVATE_KEY_FILE"


@contextmanager
def listener(
    status: int,
    body: object,
    request_id: str = "synthetic-request",
    *,
    raw_body: bytes | None = None,
    declared_length: int | None = None,
) -> Iterator[tuple[str, list[str]]]:
    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _respond(self) -> None:
            requests.append(self.path)
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            self.send_response(status)
            self.send_header("X-Request-Id", request_id)
            self.send_header("Connection", "close")
            if raw_body is not None:
                self.send_header(
                    "Content-Length",
                    str(len(raw_body) if declared_length is None else declared_length),
                )
            self.end_headers()
            self.close_connection = True
            payload = (
                raw_body
                if raw_body is not None
                else (None if body is None else json.dumps(body).encode())
            )
            if payload is not None:
                self.wfile.write(payload)
                if declared_length is not None and declared_length > len(payload):
                    self.close_connection = True

        def do_GET(self) -> None:
            self._respond()

        def do_POST(self) -> None:
            self._respond()

        def do_DELETE(self) -> None:
            self._respond()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", requests
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def save(
    origin: str,
    expires_at: int = 0,
    *,
    access_token: str | None = None,
    refresh_token: str | None = None,
) -> LoginToken:
    login = LoginToken(
        secrets.token_urlsafe() if access_token is None else access_token,
        secrets.token_urlsafe() if refresh_token is None else refresh_token,
        expires_at,
        "metrics:read offline_access",
    )
    with login_lock(origin):
        write_login(origin, login)
    return login


def _contains_sensitive(output: str, values: tuple[str, ...]) -> bool:
    return any(value in output for value in values)


def _assert_no_sensitive(output: str, values: tuple[str, ...]) -> None:
    if _contains_sensitive(output, values):
        pytest.fail("rendered refusal contains a synthetic credential", pytrace=False)


def test_origin_precedence_and_empty_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    from metrics_book.remote.config import resolve_origin

    save("https://stored.example")
    assert resolve_origin(None) == "https://stored.example"
    monkeypatch.setenv("MB_URL", "https://ENV.example:443/")
    assert resolve_origin(None) == "https://env.example"
    assert resolve_origin("https://leaf.example/") == "https://leaf.example"
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    assert resolve_origin("https://leaf.example/") == "https://leaf.example"
    for url in ("", None):
        monkeypatch.setenv("MB_URL", "")
        with pytest.raises(RefusalError) as caught:
            resolve_origin(url)
        assert caught.value.exit_code == 2
        assert caught.value.refusals[0].code == codes.REMOTE_URL


@pytest.mark.parametrize("url,field", [("ftp://x", "--url"), (None, "MB_URL")])
def test_malformed_origin_keeps_remote_url_refusal(
    url: str | None, field: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.remote.config import resolve_origin

    if url is None:
        monkeypatch.setenv("MB_URL", "not a url")
    with pytest.raises(RefusalError) as caught:
        resolve_origin(url)
    assert caught.value.refusals[0].code == codes.REMOTE_URL
    assert caught.value.refusals[0].field == field
    assert caught.value.exit_code == 2


def test_missing_origin_precedes_credentials() -> None:
    from metrics_book.remote.client import remote_client

    with pytest.raises(RefusalError) as caught:
        remote_client(None)
    assert caught.value.exit_code == 2
    assert "MB_URL" in (caught.value.refusals[0].suggestion or "")


@pytest.mark.parametrize(
    "settings,field",
    [
        ({"MB_API_KEY": ""}, "MB_API_KEY"),
        ({"MB_API_KEY": "bad\nheader"}, "MB_API_KEY"),
        ({"MB_PRIVATE_KEY_FILE": "/absent"}, "MB_CLIENT_ID"),
        ({"MB_CLIENT_ID": "reader", "MB_PRIVATE_KEY_FILE": "/absent"}, "MB_CLIENT_ID"),
        (
            {"MB_CLIENT_ID": "sa:reader", "MB_PRIVATE_KEY_FILE": "relative"},
            "MB_PRIVATE_KEY_FILE",
        ),
    ],
)
def test_invalid_configuration(
    settings: dict[str, str], field: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.remote.authentication import credential_source

    for name, value in settings.items():
        monkeypatch.setenv(name, value)
    with pytest.raises(RefusalError) as caught:
        credential_source("https://deployment.example")
    assert caught.value.refusals[0].code == codes.AUTH_CONFIG
    assert caught.value.refusals[0].field == field
    assert caught.value.refusals[0].value is None
    assert caught.value.refusals[0].suggestion


def test_api_key_never_reads_lower_priority_key_or_store(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.authentication import resolve_credential
    from metrics_book.remote.store import credentials_path

    key = "mb_sk_" + secrets.token_urlsafe(32)
    monkeypatch.setenv("MB_API_KEY", key)
    monkeypatch.setenv("MB_PRIVATE_KEY_FILE", "/does/not/exist")
    monkeypatch.setenv("MB_URL", "https://deployment.example")
    credential = resolve_credential("https://deployment.example")
    assert credential.source == "api_key"
    assert credential.bearer == key
    assert key not in repr(credential)
    assert not credentials_path().exists()


def test_source_checks_configuration_without_key_read_or_refresh(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.authentication import credential_source

    origin = "http://127.0.0.1:1"
    with pytest.raises(RefusalError) as caught:
        credential_source(origin)
    assert caught.value.refusals[0].code == codes.AUTH_MISSING
    save(origin)
    assert credential_source(origin) == "device"
    monkeypatch.setenv("MB_CLIENT_ID", "sa:reader")
    monkeypatch.setenv("MB_PRIVATE_KEY_FILE", "/absent")
    monkeypatch.setenv("MB_URL", origin)
    assert credential_source(origin) == "key_pair"


@pytest.mark.parametrize(
    "status,body,deleted,code",
    [
        (400, {"error": "invalid_grant"}, True, codes.AUTH_EXPIRED),
        (401, {"error": "invalid_token"}, True, codes.AUTH_EXPIRED),
        (429, {"error": "rate_limited"}, False, codes.REMOTE_RATE_LIMITED),
        (503, {"error": "unavailable"}, False, codes.REMOTE_UNAVAILABLE),
        (429, None, False, codes.REMOTE_RATE_LIMITED),
        (503, None, False, codes.REMOTE_UNAVAILABLE),
        (500, {"error": "server_error"}, True, codes.AUTH_EXPIRED),
        (200, {"access_token": "incomplete"}, True, codes.AUTH_EXPIRED),
        (200, None, True, codes.AUTH_EXPIRED),
    ],
)
def test_refresh_failure_is_not_replayed(
    status: int, body: object, deleted: bool, code: str
) -> None:
    from metrics_book.remote.authentication import resolve_credential
    from metrics_book.remote.store import read_login

    with listener(status, body) as (origin, requests):
        login = save(origin)
        with pytest.raises(RefusalError) as caught:
            resolve_credential(origin)
        assert caught.value.refusals[0].code == code
        assert (read_login(origin) is None) == deleted
        assert requests == ["/api/auth/oauth2/token"]
        rendered = (
            str(caught.value) + repr(caught.value.refusals) + repr(caught.value.details)
        )
        _assert_no_sensitive(rendered, (login.access_token, login.refresh_token))
        if status == 200:
            assert caught.value.details.get("http_status") == 200
            assert caught.value.details.get("request_id") == "synthetic-request"


@pytest.mark.parametrize("status", [429, 503])
@pytest.mark.parametrize("malformation", ["nan", "truncated"])
def test_malformed_definite_refresh_status_keeps_login(
    status: int, malformation: str
) -> None:
    from metrics_book.remote.authentication import resolve_credential
    from metrics_book.remote.store import read_login

    body = b"NaN" if malformation == "nan" else b'{"partial":'
    declared = len(body) if malformation == "nan" else len(body) + 20
    with listener(
        status,
        None,
        raw_body=body,
        declared_length=declared,
    ) as (origin, requests):
        login = save(origin)
        with pytest.raises(RefusalError) as caught:
            resolve_credential(origin)
        assert requests == ["/api/auth/oauth2/token"]
        assert read_login(origin) == login
    assert caught.value.details.get("http_status") == status
    assert caught.value.details.get("request_id") == "synthetic-request"


def test_malformed_success_reflecting_lowercase_access_token_is_redacted() -> None:
    from metrics_book.remote.authentication import resolve_credential

    access = secrets.token_hex(32)
    with listener(200, None, access, raw_body=b"not json") as (origin, _requests):
        login = save(
            origin,
            access_token=access,
            refresh_token=secrets.token_hex(32),
        )
        with pytest.raises(RefusalError) as caught:
            resolve_credential(origin)
    rendered = (
        str(caught.value) + repr(caught.value.refusals) + repr(caught.value.details)
    )
    _assert_no_sensitive(rendered, (login.access_token,))
    assert caught.value.details.get("http_status") == 200


def test_unchanged_refresh_reply_keeps_sanitized_metadata() -> None:
    from metrics_book.remote.authentication import resolve_credential

    body: dict[str, object] = {}
    with listener(200, body) as (origin, requests):
        current = save(origin)
        body.update(
            access_token=secrets.token_urlsafe(),
            refresh_token=current.refresh_token,
            expires_in=3600,
            scope="metrics:read offline_access",
            token_type="Bearer",
        )
        assert current is not None
        with pytest.raises(RefusalError) as caught:
            resolve_credential(origin)
        assert requests == ["/api/auth/oauth2/token"]
    assert caught.value.details.get("http_status") == 200
    assert caught.value.details.get("request_id") == "synthetic-request"
    _assert_no_sensitive(repr(caught.value.details), (current.refresh_token,))


def test_resource_refusal_redacts_stored_refresh_token() -> None:
    from metrics_book.remote.client import ApiClient

    body: dict[str, object] = {}
    with listener(403, body) as (origin, _requests):
        login = save(
            origin,
            expires_at=9999999999,
            access_token=secrets.token_hex(32),
            refresh_token=secrets.token_hex(32),
        )
        body.update(
            error="forbidden",
            message="denied",
            field="credentials",
            value=login.refresh_token,
            rule="access denied",
            suggestion="ask an administrator",
        )
        with pytest.raises(RefusalError) as caught:
            ApiClient(origin).call("get_dataset", path_parameters={"name": "sample"})
    rendered = (
        str(caught.value) + repr(caught.value.refusals) + repr(caught.value.details)
    )
    _assert_no_sensitive(rendered, (login.refresh_token,))
    assert caught.value.details["http_status"] == 403


def test_wire_validation_precedes_credentials() -> None:
    from metrics_book.remote.client import ApiClient, execute_read

    with pytest.raises(RefusalError) as caught:
        ApiClient("http://127.0.0.1:1").call("query", body={})
    assert caught.value.exit_code == 2
    with pytest.raises(RefusalError) as caught:
        execute_read("query", url="http://127.0.0.1:1")
    assert caught.value.exit_code == 2


@pytest.mark.parametrize("url_configured", [True, False])
def test_environment_api_key_cannot_be_sent_to_an_unbound_origin(
    url_configured: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.remote.client import ApiClient

    key = "mb_sk_" + secrets.token_urlsafe(32)
    monkeypatch.setenv("MB_API_KEY", key)
    if url_configured:
        monkeypatch.setenv("MB_URL", "https://deployment-a.example")
    else:
        monkeypatch.delenv("MB_URL", raising=False)
    with listener(401, {"error": "unauthenticated"}) as (origin, requests):
        with pytest.raises(RefusalError) as caught:
            ApiClient(origin).call("list_reports")
        assert requests == []
    assert caught.value.refusals[0].code == codes.AUTH_CONFIG
    assert caught.value.refusals[0].field == ("--url" if url_configured else "MB_URL")
    suggestion = caught.value.refusals[0].suggestion or ""
    if url_configured:
        assert "--url https://deployment-a.example" in suggestion
    else:
        assert "MB_URL" in suggestion


def test_environment_key_pair_cannot_be_sent_to_an_unbound_origin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.client import ApiClient

    monkeypatch.setenv("MB_CLIENT_ID", "sa:reader")
    monkeypatch.setenv("MB_PRIVATE_KEY_FILE", "/absent/key.pem")
    monkeypatch.setenv("MB_URL", "https://deployment-a.example")
    with listener(200, {"access_token": "unused"}) as (origin, requests):
        with pytest.raises(RefusalError) as caught:
            ApiClient(origin).call("list_reports")
        assert requests == []
    assert caught.value.refusals[0].code == codes.AUTH_CONFIG
    assert caught.value.refusals[0].field == "--url"


def test_malformed_bound_url_names_mb_url_beside_a_valid_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.authentication import resolve_credential

    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    monkeypatch.setenv("MB_URL", "ftp://x")
    with pytest.raises(RefusalError) as caught:
        resolve_credential("https://deployment-a.example")
    refusal = caught.value.refusals[0]
    assert refusal.code == codes.REMOTE_URL
    assert refusal.field == "MB_URL"
    assert refusal.suggestion == "Set MB_URL to https://<deployment>."


def test_resolve_credential_enforces_api_key_deployment_binding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.authentication import resolve_credential

    key = "mb_sk_" + secrets.token_urlsafe(32)
    monkeypatch.setenv("MB_API_KEY", key)
    monkeypatch.setenv("MB_URL", "https://deployment-a.example")
    with pytest.raises(RefusalError) as caught:
        resolve_credential("https://deployment-b.example")
    assert caught.value.refusals[0].code == codes.AUTH_CONFIG
    assert "https://deployment-a.example" in (caught.value.refusals[0].suggestion or "")


@pytest.mark.parametrize("origin_kind", ["closed", "invalid"])
def test_preconnect_refresh_failure_keeps_login(origin_kind: str) -> None:
    import socket

    from metrics_book.remote.authentication import resolve_credential

    if origin_kind == "closed":
        listener_socket = socket.socket()
        listener_socket.bind(("127.0.0.1", 0))
        port = listener_socket.getsockname()[1]
        listener_socket.close()
        origin = f"http://127.0.0.1:{port}"
    else:
        origin = "https://no-such-host.invalid"
    login = save(origin)
    with pytest.raises(RefusalError) as caught:
        resolve_credential(origin)
    assert caught.value.refusals[0].code == codes.REMOTE_NETWORK
    assert read_login(origin) == login


def test_deep_query_reply_is_a_single_protocol_refusal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.client import ApiClient

    nested: object = "value"
    for _ in range(450):
        nested = [nested]
    body = {
        "sql_hash": "hash",
        "columns": [],
        "result": {"fields": ["a"], "records": [[nested]]},
        "has_more": False,
        "timings": {"steps": [], "end_ms": 1},
        "link": None,
        "warnings": [],
    }
    with listener(200, body) as (origin, requests):
        key = "mb_sk_" + secrets.token_urlsafe(32)
        monkeypatch.setenv("MB_API_KEY", key)
        monkeypatch.setenv("MB_URL", origin)
        with pytest.raises(RefusalError) as caught:
            ApiClient(origin).call("query", body={"dataset": "orders", "aql": "x"})
        assert requests == ["/api/v1/query"]
    assert caught.value.refusals[0].code == codes.REMOTE_PROTOCOL
    assert caught.value.details.get("http_status") == 200


def test_device_unauthorized_suggestion_names_login_command() -> None:
    from metrics_book.remote.client import ApiClient

    with listener(401, {"error": "unauthenticated"}) as (origin, _requests):
        save(origin, 9999999999)
        with pytest.raises(RefusalError) as caught:
            ApiClient(origin).call("list_reports")
    assert caught.value.refusals[0].suggestion == f"Run mb login --url {origin}."


def test_credential_redaction_forms_are_built_once_for_cached_credential(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import metrics_book.remote.authentication as authentication
    from metrics_book.remote.client import ApiClient

    key = "mb_sk_" + secrets.token_urlsafe(32)
    calls = 0
    real_written_forms = authentication.written_forms

    def counted_written_forms(value: str) -> set[str]:
        nonlocal calls
        calls += 1
        return real_written_forms(value)

    monkeypatch.setattr(authentication, "written_forms", counted_written_forms)
    monkeypatch.setenv("MB_API_KEY", key)
    with listener(200, []) as (origin, requests):
        monkeypatch.setenv("MB_URL", origin)
        client = ApiClient(origin)
        client.call("list_reports")
        first_call_count = calls
        client.call("list_reports")
        assert requests == ["/api/v1/reports", "/api/v1/reports"]
    assert first_call_count > 0
    assert calls == first_call_count


def test_success_response_echoing_known_device_tokens_fails_closed() -> None:
    from metrics_book.remote.client import ApiClient

    access, refresh = secrets.token_hex(32), secrets.token_hex(32)
    body = [
        {
            "path": "reports/sample.html",
            "label": "Sample",
            "description": refresh,
            "link": "https://example.test/report",
            "answers": access,
            "datasets": [],
            "metrics": [],
        }
    ]
    with listener(200, body) as (origin, requests):
        save(origin, 9999999999, access_token=access, refresh_token=refresh)
        with pytest.raises(RefusalError) as caught:
            ApiClient(origin).call("list_reports")
        assert requests == ["/api/v1/reports"]
    assert caught.value.refusals[0].code == codes.REMOTE_PROTOCOL
    assert caught.value.details.get("http_status") == 200
    assert caught.value.details.get("request_id") == "synthetic-request"
    rendered = (
        str(caught.value) + repr(caught.value.refusals) + repr(caught.value.details)
    )
    _assert_no_sensitive(rendered, (access, refresh))


def test_refreshing_staging_does_not_select_it_over_active_production() -> None:
    from metrics_book.remote.authentication import resolve_credential
    from metrics_book.remote.store import active_origin

    body: dict[str, object] = {}
    with listener(200, body) as (staging, _requests):
        prod = "https://production.example"
        with login_lock(staging):
            write_login(
                staging,
                LoginToken(
                    secrets.token_hex(32), secrets.token_hex(32), 0, "metrics:read"
                ),
            )
            write_login(
                prod,
                LoginToken(
                    secrets.token_hex(32),
                    secrets.token_hex(32),
                    9999999999,
                    "metrics:read",
                ),
            )
        current = read_login(staging)
        assert current is not None
        body.update(
            access_token=secrets.token_hex(32),
            refresh_token=secrets.token_hex(32),
            expires_in=3600,
            scope="metrics:read offline_access",
            token_type="Bearer",
        )
        # Select production after staging is present, then refresh staging.
        with login_lock(prod):
            write_login(
                prod,
                LoginToken(
                    secrets.token_hex(32),
                    secrets.token_hex(32),
                    9999999999,
                    "metrics:read",
                ),
            )
        resolve_credential(staging)
        assert active_origin() == prod


def test_twenty_seconds_left_triggers_refresh() -> None:
    from metrics_book.remote.authentication import resolve_credential

    body: dict[str, object] = {}
    with listener(200, body) as (origin, requests):
        login = save(origin, int(time.time()) + 20)
        body.update(
            access_token=secrets.token_hex(32),
            refresh_token=secrets.token_hex(32),
            expires_in=3600,
            scope="metrics:read offline_access",
            token_type="Bearer",
        )
        credential = resolve_credential(origin)
        assert requests == ["/api/auth/oauth2/token"]
        assert credential.bearer != login.access_token


def test_device_token_accepts_any_positive_server_lifetime() -> None:
    from metrics_book.remote.authentication import resolve_credential

    body: dict[str, object] = {}
    with listener(200, body) as (origin, requests):
        save(origin)
        body.update(
            access_token=secrets.token_hex(32),
            refresh_token=secrets.token_hex(32),
            expires_in=3601,
            scope="metrics:read offline_access",
            token_type="Bearer",
        )
        credential = resolve_credential(origin)
        assert requests == ["/api/auth/oauth2/token"]
        assert credential.expires_at is not None


def test_sigint_after_refresh_send_deletes_the_local_login() -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Event, Thread

    received, release = Event(), Event()

    class SlowHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self) -> None:
            payload = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            parse_qs(payload.decode("ascii"))
            received.set()
            # Keep the response pending while the client is interrupted.
            release.wait()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), SlowHandler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{server.server_port}"
    login = save(origin)
    child_code = (
        "from metrics_book.remote.authentication import resolve_credential; "
        "import sys; resolve_credential(sys.argv[1])"
    )
    child_env = {"HOME": os.environ["HOME"], "PATH": os.environ.get("PATH", "")}
    process = subprocess.Popen(
        [sys.executable, "-c", child_code, origin],
        cwd=os.getcwd(),
        env=child_env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        assert received.wait(60)
        process.send_signal(signal.SIGINT)
        process.wait(timeout=60)
        assert read_login(origin) is None
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=60)
        release.set()
        server.shutdown()
        thread.join(timeout=60)
        server.server_close()
    assert login.refresh_token


def test_two_key_pair_calls_share_one_token_exchange(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    from metrics_book.remote.client import ApiClient
    from metrics_book.remote.key_material import generate_key

    key = generate_key()
    key_path = tmp_path / "client-key.json"
    key_path.write_text(json.dumps(key.private_jwk), encoding="utf-8")
    key_path.chmod(0o600)
    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _respond(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            requests.append(self.path)
            payload = (
                json.dumps(
                    {
                        "access_token": secrets.token_hex(32),
                        "token_type": "Bearer",
                        "expires_in": 600,
                        "scope": "metrics:read",
                    }
                ).encode()
                if self.path == "/api/auth/oauth2/token"
                else b"[]"
            )
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self) -> None:
            self._respond()

        def do_POST(self) -> None:
            self._respond()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    origin = f"http://127.0.0.1:{server.server_port}"
    monkeypatch.setenv("MB_URL", origin)
    monkeypatch.setenv("MB_CLIENT_ID", "sa:sample_reader")
    monkeypatch.setenv("MB_PRIVATE_KEY_FILE", str(key_path))
    try:
        client = ApiClient(origin)
        client.call("list_reports")
        client.call("list_reports")
    finally:
        server.shutdown()
        thread.join()
        server.server_close()
    assert requests == ["/api/auth/oauth2/token", "/api/v1/reports", "/api/v1/reports"]


def test_auth_storage_write_refusal_keeps_its_code_after_invalidation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.output.refusal import refuse
    from metrics_book.remote import authentication

    with listener(
        200,
        {
            "access_token": secrets.token_hex(32),
            "refresh_token": secrets.token_hex(32),
            "expires_in": 600,
            "scope": "metrics:read offline_access",
            "token_type": "Bearer",
        },
    ) as (origin, _requests):
        save(origin)

        def fail_write(
            _origin: str, _token: object, *, select: bool = True
        ) -> tuple[Path, ...]:
            raise refuse(
                codes.AUTH_STORAGE,
                "Synthetic storage refusal.",
                field="credentials",
                suggestion="Check the private credential directory.",
            )

        monkeypatch.setattr(authentication, "write_login", fail_write)
        with pytest.raises(RefusalError) as caught:
            authentication.resolve_credential(origin)
        assert caught.value.refusals[0].code == codes.AUTH_STORAGE
        assert read_login(origin) is None


def test_401_suggestion_names_origin_and_environment_variable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote.client import ApiClient

    key = "mb_sk_" + secrets.token_urlsafe(32)
    with listener(401, {"error": "unauthenticated"}) as (origin, _requests):
        monkeypatch.setenv("MB_API_KEY", key)
        monkeypatch.setenv("MB_URL", origin)
        with pytest.raises(RefusalError) as caught:
            ApiClient(origin).call("list_reports")
    suggestion = caught.value.refusals[0].suggestion or ""
    assert origin in suggestion
    assert "MB_API_KEY" in suggestion


def test_missing_ca_roots_refusal_keeps_an_expired_login(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.remote import transport
    from metrics_book.remote.authentication import resolve_credential

    origin = "https://deployment.example"
    login = save(origin)
    paths = transport.COMPILED_VERIFY_PATHS
    monkeypatch.setattr(
        transport,
        "COMPILED_VERIFY_PATHS",
        type(paths)(None, None, None, None, None, None),
    )
    with pytest.raises(RefusalError) as caught:
        resolve_credential(origin)
    assert caught.value.refusals[0].code == codes.REMOTE_NETWORK
    assert caught.value.details.get("request_may_have_reached_server") is False
    assert read_login(origin) == login


@pytest.mark.parametrize(
    "operation,parameters,body",
    [
        (
            "add_service_account_key",
            {"name": "robot"},
            {"kty": "OKP", "crv": "Ed25519", "x": "public", "kid": "example"},
        ),
        ("revoke_service_account_key", {"name": "robot", "kid": "example"}, None),
        ("create_service_account_api_key", {"name": "robot"}, {}),
        (
            "revoke_service_account_api_key",
            {"name": "robot", "id": "8cb8f693-8081-4caf-98cc-422f8b133a70"},
            None,
        ),
        ("list_connections", None, None),
        ("revoke_connection", {"id": "cli_missing"}, None),
    ],
)
def test_admin_read_login_refuses_without_refresh_or_resource_request(
    operation: str,
    parameters: dict[str, str] | None,
    body: object,
) -> None:
    from metrics_book.remote.client import ApiClient
    from metrics_book.remote.contracts import json_value

    with listener(503, {}) as (origin, requests):
        save(origin, expires_at=0)
        with pytest.raises(RefusalError) as caught:
            ApiClient(origin).call(
                operation, path_parameters=parameters, body=json_value(body)
            )
        assert requests == []
    assert caught.value.refusals[0].code == codes.ACCESS_SCOPE_REQUIRED
    assert (
        caught.value.refusals[0].suggestion
        == f"mb login --scopes access:write --url {origin}"
    )


@pytest.mark.parametrize("status", [200, 403])
def test_admin_write_grant_is_not_kept_as_the_client_credential(status: int) -> None:
    from metrics_book.remote.authentication import resolve_credential
    from metrics_book.remote.client import ApiClient
    from metrics_book.remote.store import WriteToken, write_write_token

    body = {"connections": [], "service_account_credentials": [], "truncated": False}
    with listener(status, body) as (origin, requests):
        save(origin, expires_at=9999999999)
        with login_lock(origin):
            write_write_token(
                origin,
                WriteToken(
                    secrets.token_urlsafe(), 9999999999, "metrics:read access:write"
                ),
                scope="access:write",
            )
        client = ApiClient(origin)
        original = resolve_credential(origin)
        client.credential = original
        if status == 403:
            with pytest.raises(RefusalError):
                client.call("list_connections")
        else:
            client.call("list_connections")
        assert requests == ["/api/v1/admin/connections"]
        assert client.credential is original


@pytest.mark.parametrize("remaining", [5, 0, -1])
def test_unsaved_key_compensation_requires_a_still_live_write_grant(
    remaining: int,
) -> None:
    from metrics_book.remote.client import ApiClient
    from metrics_book.remote.store import WriteToken, write_write_token

    key_id = "8cb8f693-8081-4caf-98cc-422f8b133a70"
    body = {"id": key_id, "account": "robot", "revoked_at": "2026-11-10T00:00:00Z"}
    with listener(200, body) as (origin, requests):
        save(origin, expires_at=0)
        with login_lock(origin):
            write_write_token(
                origin,
                WriteToken(
                    secrets.token_urlsafe(),
                    int(time.time()) + remaining,
                    "metrics:read access:write",
                ),
                scope="access:write",
            )
        client = ApiClient(origin)
        with pytest.raises(RefusalError) as caught:
            client.call("list_connections")
        assert caught.value.refusals[0].code == codes.ACCESS_SCOPE_REQUIRED
        assert requests == []
        if remaining > 0:
            client.revoke_unsaved_api_key("robot", key_id)
            assert requests == [
                f"/api/v1/admin/service-accounts/robot/api-keys/{key_id}"
            ]
        else:
            with pytest.raises(RefusalError) as caught:
                client.revoke_unsaved_api_key("robot", key_id)
            assert caught.value.refusals[0].code == codes.ACCESS_SCOPE_REQUIRED
            assert requests == []
        assert client.credential is None
