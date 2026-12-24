"""A connection signs in through the guarded sender, and what it holds stays there.

One local TLS server plays two hosts, the service and the one that gives its
tokens. It answers over real sockets; only DNS and the dialled port differ.
"""

import asyncio
import base64
import inspect
import io
import json
import re
import ssl
import subprocess
import threading
import time
from collections.abc import Iterator
from contextlib import nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, quote_plus

import psycopg
import pytest
import yaml
from action_lane_security_test import delivered, enqueue, operation_project, redeclare
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from metrics_book.project.connection_operations import load_connection_operation
from metrics_book_runner import action_lane, sync_sender, sync_worker
from metrics_book_runner.action_lane import deliver_pending

PUBLIC = "8.8.8.8"
ID, SECRET, REFRESH, KEY = (
    f"CONNECTION__CRM__{name}"
    for name in ("CLIENT_ID", "CLIENT_SECRET", "REFRESH_TOKEN", "KEY")
)
TOKEN_URL = "https://login.test/oauth/token"
CREDENTIALS = {ID: "synthetic id", SECRET: "synthetic/secret+value="}
FETCHED = "synthetic/fetched+token="


class Service(ThreadingHTTPServer):
    daemon_threads = True
    # Host, path, headers and body of every request, in order.
    requests: list[tuple[str, str, dict[str, str], bytes]]
    answers: dict[str, tuple[int, dict[str, str], bytes]]
    dialled: list[tuple[str, str]]
    addresses: dict[str, list[str]]
    release: threading.Event
    # What the named host does with a whole request instead of answering it.
    lost: dict[str, str]


class Handler(BaseHTTPRequestHandler):
    server: Service
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: object) -> None:
        return

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers["Content-Length"]))
        host = self.headers["Host"]
        self.server.requests.append((host, self.path, dict(self.headers), body))
        lost = self.server.lost.get(host)
        if lost == "closes":
            self.close_connection = True
            return
        if lost == "waits" or self.path == "/oauth/slow":
            self.server.release.wait(30)
        status, headers, answer = self.server.answers[host]
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        try:
            self.wfile.write(answer)
        except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
            # A deadline or an answer over the cap closes the client first.
            self.close_connection = True


@pytest.fixture(scope="module")
def tls(tmp_path_factory: pytest.TempPathFactory) -> Iterator[tuple[Service, Path]]:
    folder = tmp_path_factory.mktemp("sign-in-tls")
    private, certificate = folder / "private.pem", folder / "certificate.pem"
    subprocess.run(
        [
            *("openssl", "req", "-x509", "-newkey", "ec", "-nodes", "-days", "1"),
            *("-pkeyopt", "ec_paramgen_curve:prime256v1", "-subj", "/CN=public.test"),
            *("-addext", "subjectAltName=DNS:public.test,DNS:login.test"),
            *("-keyout", str(private), "-out", str(certificate)),
        ],
        check=True,
        capture_output=True,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, private)
    server = Service(("127.0.0.1", 0), Handler)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, certificate
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def token_answer(**fields: object) -> tuple[int, dict[str, str], bytes]:
    return 200, {}, json.dumps({"access_token": FETCHED, **fields}).encode()


@pytest.fixture
def service(
    tls: tuple[Service, Path], monkeypatch: pytest.MonkeyPatch
) -> Iterator[Service]:
    server, certificate = tls
    server.requests, server.dialled = [], []
    server.answers = {"public.test": (200, {}, b"{}"), "login.test": token_answer()}
    server.addresses = {"public.test": [PUBLIC], "login.test": [PUBLIC]}
    server.release = threading.Event()
    server.lost = {}

    async def resolve(host: str) -> list[str]:
        # One entry an answer, so a second lookup would see the next one.
        answers = server.addresses[host]
        return [answers.pop(0) if len(answers) > 1 else answers[0]]

    real_open = asyncio.open_connection

    async def open_connection(
        address: str, port: int, *, ssl: ssl.SSLContext, server_hostname: str
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        assert port == 443
        server.dialled.append((server_hostname, address))
        return await real_open(
            "127.0.0.1", server.server_port, ssl=ssl, server_hostname=server_hostname
        )

    monkeypatch.setattr(sync_sender, "_resolve", resolve)
    monkeypatch.setattr(asyncio, "open_connection", open_connection)
    monkeypatch.setattr(
        sync_sender,
        "_tls_context",
        lambda: ssl.create_default_context(cafile=certificate),
    )
    yield server
    server.release.set()


def project(root: Path, auth: dict[str, Any], names: list[str]) -> Path:
    root = operation_project(root / "project")
    redeclare(root, secret_names=names, auth=auth)
    return root


def client_credentials(root: Path, **changes: Any) -> Path:
    settings = {"url": TOKEN_URL, "client_id": ID, "client_secret": SECRET, **changes}
    return project(root, {"client_credentials": settings}, [ID, SECRET])


def send(
    root: Path, secrets: dict[str, str], *, seconds: float | None = None
) -> sync_sender.SendResult:
    operation = load_connection_operation(root, "crm", "create_task")
    return asyncio.run(
        sync_sender.SyncSender(operation, operation.origin).send(
            "entity",
            b"{}",
            "",
            fields={"note": "one"},
            secrets=secrets,
            send_id="send-1",
            deadline=None if seconds is None else time.monotonic() + seconds,
        )
    )


@pytest.mark.parametrize("how", ["body", "basic"])
def test_a_token_from_another_host_is_fetched_for_one_send(
    tmp_path: Path, database, service: Service, how: str
) -> None:
    root = client_credentials(
        tmp_path, send=how, scope="tasks.write", extra={"tenant": "one"}
    )
    assert delivered(database, root, CREDENTIALS) == ("done", None)
    (host, path, headers, body), call = service.requests
    form = {key: value[0] for key, value in parse_qs(body.decode()).items()}
    assert (host, path) == ("login.test", "/oauth/token")
    assert headers["Content-Type"] == "application/x-www-form-urlencoded"
    expected = {
        "grant_type": "client_credentials",
        "scope": "tasks.write",
        "tenant": "one",
    }
    if how == "body":
        assert form == {
            **expected,
            "client_id": CREDENTIALS[ID],
            "client_secret": CREDENTIALS[SECRET],
        }
        assert "Authorization" not in headers
    else:
        assert form == expected
        pair = base64.b64decode(headers["Authorization"].removeprefix("Basic "))
        assert pair.decode() == ":".join(map(quote_plus, CREDENTIALS.values()))
    assert (call[0], call[1]) == ("public.test", "/tasks/hello")
    assert call[2]["Authorization"] == "Bearer " + FETCHED
    assert CREDENTIALS[SECRET] not in repr(call)


def pem(key: rsa.RSAPrivateKey | ec.EllipticCurvePrivateKey) -> str:
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()


def segments(token: str) -> tuple[dict[str, Any], dict[str, Any], bytes, bytes]:
    decoded = [
        base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))
        for part in token.split(".")
    ]
    message = token.rpartition(".")[0].encode()
    return json.loads(decoded[0]), json.loads(decoded[1]), decoded[2], message


def test_a_whole_service_account_file_is_traded_for_a_token(
    tmp_path: Path, database, service: Service
) -> None:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    # Indented, as the file a person downloads: the secret holds line breaks.
    account = json.dumps(
        {"private_key": pem(key), "client_email": "robot@example.com"}, indent=2
    )
    assert "\n" in account
    root = project(
        tmp_path,
        {
            "jwt": {
                "algorithm": "RS256",
                "key": KEY,
                "key_field": "private_key",
                "issuer": {"field": "client_email"},
                "claims": {"aud": TOKEN_URL, "scope": "sheets"},
                "exchange": {"url": TOKEN_URL},
            }
        },
        [KEY],
    )
    assert delivered(database, root, {KEY: account}) == ("done", None)
    asked, call = service.requests
    form = parse_qs(asked[3].decode())
    assert form["grant_type"] == ["urn:ietf:params:oauth:grant-type:jwt-bearer"]
    header, claims, signature, message = segments(form["assertion"][0])
    key.public_key().verify(signature, message, padding.PKCS1v15(), hashes.SHA256())
    assert header == {"alg": "RS256", "typ": "JWT"}
    assert (claims["iss"], claims["aud"]) == ("robot@example.com", TOKEN_URL)
    assert claims["exp"] - claims["iat"] == 300
    assert call[2]["Authorization"] == "Bearer " + FETCHED


def test_a_signed_token_is_sent_as_it_is(tmp_path: Path, service: Service) -> None:
    key = ec.generate_private_key(ec.SECP256R1())
    settings = {"algorithm": "ES256", "key": KEY, "issuer": "app-1", "key_id": "k1"}
    root = project(tmp_path, {"jwt": settings}, [KEY])
    assert send(root, {KEY: pem(key)}).reason == "ok"
    [(host, _, headers, _)] = service.requests
    token = headers["Authorization"].removeprefix("Bearer ")
    header, claims, signature, message = segments(token)
    r, s = (int.from_bytes(half, "big") for half in (signature[:32], signature[32:]))
    key.public_key().verify(
        encode_dss_signature(r, s), message, ec.ECDSA(hashes.SHA256())
    )
    assert (host, header["kid"], claims["iss"]) == ("public.test", "k1", "app-1")


def test_an_app_trades_its_signed_token_as_a_bearer(
    tmp_path: Path, service: Service
) -> None:
    service.answers["login.test"] = (201, {}, b'{"token": "installation-token"}')
    settings = {
        "algorithm": "ES256",
        "key": KEY,
        "issuer": "app-1",
        "exchange": {"url": TOKEN_URL, "grant": "bearer", "token": "token"},
    }
    root = project(tmp_path, {"jwt": settings}, [KEY])
    key = ec.generate_private_key(ec.SECP256R1())
    assert send(root, {KEY: pem(key)}).reason == "ok"
    asked, call = service.requests
    assert asked[2]["Authorization"].startswith("Bearer eyJ")
    assert asked[3] == b""
    assert call[2]["Authorization"] == "Bearer installation-token"


def refreshing(root: Path) -> tuple[Path, dict[str, str]]:
    settings = {
        "url": TOKEN_URL,
        "client_id": ID,
        "client_secret": SECRET,
        "refresh_token": REFRESH,
        "changes": False,
    }
    names = [ID, SECRET, REFRESH]
    secrets = {**CREDENTIALS, REFRESH: "synthetic-refresh"}
    return project(root, {"refresh_token": settings}, names), secrets


@pytest.mark.parametrize("answered", [{}, {"refresh_token": "synthetic-refresh"}])
def test_a_refresh_token_that_stays_the_same_signs_in(
    tmp_path: Path, database, service: Service, answered: dict[str, str]
) -> None:
    root, secrets = refreshing(tmp_path)
    service.answers["login.test"] = token_answer(**answered)
    assert delivered(database, root, secrets) == ("done", None)
    form = parse_qs(service.requests[0][3].decode())
    assert form["grant_type"] == ["refresh_token"]
    assert form["refresh_token"] == ["synthetic-refresh"]


def test_a_refresh_token_that_changes_stops_the_send_and_is_not_shown(
    tmp_path: Path, database, service: Service, capfd: pytest.CaptureFixture[str]
) -> None:
    root, secrets = refreshing(tmp_path)
    service.answers["login.test"] = token_answer(refresh_token="synthetic-next")
    result = send(root, secrets)
    assert result.reason == "token_changes"
    assert "synthetic-next" not in repr(result)
    assert delivered(database, root, secrets) == ("failed", "token_changes")
    assert {host for host, *_ in service.requests} == {"login.test"}
    assert "synthetic-next" not in "".join(capfd.readouterr())


@pytest.mark.parametrize("address", ["127.0.0.1", "10.0.0.1", "169.254.169.254"])
def test_a_token_address_on_a_private_address_is_not_dialled(
    tmp_path: Path, database, service: Service, address: str
) -> None:
    service.addresses["login.test"] = [address]
    root = client_credentials(tmp_path)
    assert send(root, CREDENTIALS).reason == "address"
    assert delivered(database, root, CREDENTIALS) == ("failed", "destination_refused")
    assert service.dialled == []
    assert service.requests == []


def test_a_token_address_that_redirects_is_not_followed(
    tmp_path: Path, service: Service
) -> None:
    location = {"Location": "https://public.test/oauth/token"}
    service.answers["login.test"] = (302, location, b"")
    assert send(client_credentials(tmp_path), CREDENTIALS).reason == "redirect"
    assert [host for host, *_ in service.requests] == ["login.test"]


def test_the_address_checked_is_the_address_dialled(
    tmp_path: Path, service: Service
) -> None:
    # Every later lookup answers with a private address.
    service.addresses["login.test"] = [PUBLIC, "10.0.0.1"]
    assert send(client_credentials(tmp_path), CREDENTIALS).reason == "ok"
    assert service.dialled == [("login.test", PUBLIC), ("public.test", PUBLIC)]
    # The next send looks the host up again, and refuses what it finds.
    assert send(client_credentials(tmp_path / "next"), CREDENTIALS).reason == "address"
    assert len(service.dialled) == 2


def encodings(value: str) -> set[str]:
    raw = value.encode()
    return {
        value,
        quote(value, safe=""),
        quote_plus(value),
        base64.b64encode(raw).decode(),
        base64.urlsafe_b64encode(raw).decode(),
    }


@pytest.mark.parametrize(
    "status,shape,reason",
    [
        (400, "echo", "token_refused"),
        (200, "echo", "token_refused"),
        (200, "no_token", "token_refused"),
        (200, "token", None),
    ],
)
def test_no_secret_or_token_leaves_the_sender_in_any_encoding(
    tmp_path: Path,
    database,
    service: Service,
    capfd: pytest.CaptureFixture[str],
    status: int,
    shape: str,
    reason: str | None,
) -> None:
    held = [CREDENTIALS[SECRET], FETCHED]
    forms = set().union(*map(encodings, held))
    echoed = "|".join(sorted(forms))
    answers = {
        "echo": echoed.encode(),
        "no_token": json.dumps({"error": echoed}).encode(),
        "token": json.dumps({"access_token": FETCHED, "error": echoed}).encode(),
    }
    service.answers["login.test"] = (status, {"X-Echo": echoed}, answers[shape])
    service.answers["public.test"] = (200, {"X-Echo": echoed}, echoed.encode())
    root = client_credentials(tmp_path)
    result = send(root, CREDENTIALS)
    assert result.reason == ("ok" if reason is None else "token_refused")
    recorded = delivered(database, root, CREDENTIALS)
    assert recorded == ("done" if reason is None else "failed", reason)
    with psycopg.connect(database.url("migrator")) as connection:
        kept = connection.execute(
            "select action_send::text from action_send"
        ).fetchall()
    said = repr(result) + repr(kept) + "".join(capfd.readouterr())
    assert not [form for form in forms if form in said]


@pytest.mark.parametrize("token", ["a\r\nX-Evil: 1", "a\nb", "", "é", 7, None])
def test_a_token_that_is_no_header_value_is_refused(
    tmp_path: Path, service: Service, token: object
) -> None:
    service.answers["login.test"] = token_answer(access_token=token)
    assert send(client_credentials(tmp_path), CREDENTIALS).reason == "token_refused"
    assert [host for host, *_ in service.requests] == ["login.test"]


@pytest.mark.parametrize("name", [ID, SECRET])
def test_a_line_break_in_a_secret_that_is_no_key_sends_nothing(
    tmp_path: Path, database, service: Service, name: str
) -> None:
    root = client_credentials(tmp_path, send="basic")
    secrets = {**CREDENTIALS, name: "one\r\nX-Evil: 1"}
    assert delivered(database, root, secrets) == ("failed", "request_refused")
    assert service.requests == []


def test_a_refused_token_is_asked_for_once(tmp_path: Path, service: Service) -> None:
    service.answers["login.test"] = (401, {}, b"{}")
    assert send(client_credentials(tmp_path), CREDENTIALS).reason == "token_refused"
    assert len(service.requests) == 1


def test_a_call_that_writes_is_not_repeated_after_a_401(
    tmp_path: Path, service: Service
) -> None:
    service.answers["public.test"] = (401, {}, b"{}")
    assert send(client_credentials(tmp_path), CREDENTIALS).reason == "http"
    assert [host for host, *_ in service.requests] == ["login.test", "public.test"]


def test_a_token_answer_is_bounded_in_size_and_time(
    tmp_path: Path, service: Service, monkeypatch: pytest.MonkeyPatch
) -> None:
    service.answers["login.test"] = token_answer(padding="x" * 65536)
    assert send(client_credentials(tmp_path / "a"), CREDENTIALS).reason == "too_large"
    monkeypatch.setattr(sync_sender, "_TOKEN_SECONDS", 0.5)
    slow = client_credentials(tmp_path / "b", url="https://login.test/oauth/slow")
    assert send(slow, CREDENTIALS).reason == "timeout"
    assert {host for host, *_ in service.requests} == {"login.test"}


def test_a_token_address_changed_after_the_click_sends_nothing(
    tmp_path: Path, database, service: Service
) -> None:
    root = client_credentials(tmp_path)
    before = load_connection_operation(root, "crm", "create_task").digest
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, before)
        path = root / "connections/crm.yml"
        document = yaml.safe_load(path.read_text())
        document["auth"]["client_credentials"]["url"] = "https://login.test/other"
        path.write_text(yaml.safe_dump(document))
        assert deliver_pending(connection, root, send_id, CREDENTIALS)
        row = connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone()
    assert row == ("failed", "connection_changed")
    assert service.requests == []


@pytest.mark.parametrize("lost", ["closes", "waits"])
def test_a_lost_answer_is_not_called_unreachable(
    tmp_path: Path,
    database,
    service: Service,
    monkeypatch: pytest.MonkeyPatch,
    lost: str,
) -> None:
    monkeypatch.setattr(sync_sender, "_SEND_SECONDS", 1)
    service.lost = {"public.test": lost}
    root = client_credentials(tmp_path)
    result = send(root, CREDENTIALS)
    # The sender's own reason stays, for the syncs and notifications that use it.
    assert result.reason == ("network" if lost == "closes" else "timeout")
    assert result.began
    # The service has the request, so only a person may decide to repeat it.
    assert delivered(database, root, CREDENTIALS) == ("failed", "sender_failed")
    hosts = [host for host, *_ in service.requests]
    assert hosts == ["login.test", "public.test"] * 2


def test_an_answer_that_does_not_read_is_not_called_a_refused_request(
    tmp_path: Path, database, service: Service
) -> None:
    service.answers["public.test"] = (200, {"Content-Encoding": "br"}, b"{}")
    root = client_credentials(tmp_path)
    result = send(root, CREDENTIALS)
    assert (result.reason, result.began) == ("invalid", True)
    assert delivered(database, root, CREDENTIALS) == ("failed", "sender_failed")


def test_a_request_that_cannot_be_built_is_still_refused(
    tmp_path: Path, database, service: Service
) -> None:
    root = client_credentials(tmp_path)
    broken = {**CREDENTIALS, SECRET: "synthetic\nsecret"}
    result = send(root, broken)
    assert (result.reason, result.began) == ("invalid", False)
    assert delivered(database, root, broken) == ("failed", "request_refused")
    assert service.requests == []


@pytest.mark.parametrize("lost", ["closes", "waits"])
def test_a_lost_token_answer_means_nothing_was_sent(
    tmp_path: Path,
    database,
    service: Service,
    monkeypatch: pytest.MonkeyPatch,
    lost: str,
) -> None:
    monkeypatch.setattr(sync_sender, "_TOKEN_SECONDS", 1)
    service.lost = {"login.test": lost}
    root = client_credentials(tmp_path)
    assert not send(root, CREDENTIALS).began
    assert delivered(database, root, CREDENTIALS) == (
        "failed",
        "destination_unavailable",
    )
    assert {host for host, *_ in service.requests} == {"login.test"}


@pytest.mark.parametrize("failure", ["refused", "waits"])
def test_a_service_that_was_never_reached_stays_unavailable(
    tmp_path: Path,
    database,
    service: Service,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    connect = sync_sender._connect

    async def unreachable(
        address: str, host: str
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        if host == "public.test":
            if failure == "waits":
                await asyncio.sleep(30)
            raise ConnectionRefusedError
        return await connect(address, host)

    monkeypatch.setattr(sync_sender, "_SEND_SECONDS", 1)
    monkeypatch.setattr(sync_sender, "_connect", unreachable)
    root = client_credentials(tmp_path)
    assert not send(root, CREDENTIALS).began
    assert delivered(database, root, CREDENTIALS) == (
        "failed",
        "destination_unavailable",
    )
    assert {host for host, *_ in service.requests} == {"login.test"}


def test_nothing_begins_that_the_child_could_not_finish(
    tmp_path: Path, service: Service
) -> None:
    root = client_credentials(tmp_path / "token")
    result = send(root, CREDENTIALS, seconds=sync_sender._SEND_SECONDS - 0.1)
    assert (result.reason, result.began) == ("timeout", False)
    assert service.dialled == []
    # Without a token to fetch, the send itself is refused.
    key = ec.generate_private_key(ec.SECP256R1())
    settings = {"algorithm": "ES256", "key": KEY, "issuer": "app-1"}
    signed = project(tmp_path / "signed", {"jwt": settings}, [KEY])
    assert send(signed, {KEY: pem(key)}, seconds=1).reason == "timeout"
    assert service.dialled == []
    assert send(root, CREDENTIALS, seconds=12).reason == "ok"


def test_a_slow_token_leaves_the_send_its_whole_time(
    tmp_path: Path, service: Service, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = client_credentials(tmp_path, url="https://login.test/oauth/slow")
    started = time.monotonic()
    result = send(root, CREDENTIALS, seconds=sync_sender._SEND_SECONDS + 1)
    assert (result.reason, result.began) == ("timeout", False)
    assert time.monotonic() - started < sync_sender._SEND_SECONDS

    async def late(*_: object) -> str:
        # Work that no timeout can interrupt, such as signing on a busy host.
        time.sleep(0.4)
        return "synthetic"

    monkeypatch.setattr(sync_sender.SyncSender, "_token", late)
    result = send(root, CREDENTIALS, seconds=sync_sender._SEND_SECONDS + 0.3)
    assert (result.reason, result.began) == ("timeout", False)
    assert {host for host, *_ in service.requests} == {"login.test"}


def test_a_send_with_no_time_left_is_recorded_as_not_sent(
    tmp_path: Path, database, service: Service
) -> None:
    root = client_credentials(tmp_path)
    digest = load_connection_operation(root, "crm", "create_task").digest
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        send_id = enqueue(connection, digest)
        assert deliver_pending(
            connection, root, send_id, CREDENTIALS, deadline=time.monotonic() + 1
        )
        row = connection.execute(
            "select status,reason from action_send where id=%s", (send_id,)
        ).fetchone()
    assert row == ("failed", "destination_unavailable")
    assert service.dialled == []


def test_the_child_counts_from_its_start_to_before_its_kill(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[float] = []

    def deliver(*_: object, deadline: float) -> bool:
        seen.append(deadline - time.monotonic())
        return True

    request = json.dumps({"root": "/project", "send_id": "send-1"}).encode()
    monkeypatch.setenv("SYNC_GRANT_DATABASE_URL", "synthetic")
    monkeypatch.setattr(action_lane, "deliver_pending", deliver)
    monkeypatch.setattr(psycopg, "connect", lambda *_, **__: nullcontext())
    monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(request)))
    action_lane.main()
    # The two numbers are one: when the worker's changes, so must the child's.
    source = inspect.getsource(sync_worker.run_action)
    (kill,) = re.findall(r"wait_for_sender\(child, .*, (.+)\)", source)
    assert kill == f"{action_lane._CHILD_SECONDS} + handler_seconds"
    margin = action_lane._CHILD_SECONDS - seen[0]
    assert margin >= action_lane._MARGIN_SECONDS >= 3
    assert seen[0] > sync_sender._SEND_SECONDS + 5
