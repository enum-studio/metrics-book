import json
import secrets
import ssl
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path

import httpx
import pytest
import typer

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.contracts import HttpMethod, WireReply, json_value
from metrics_book.remote.transport import MAX_RESPONSE_BYTES, Transport


def _assert_no_sensitive(output: str, values: tuple[str, ...]) -> None:
    if any(value in output for value in values):
        pytest.fail("rendered refusal contains a synthetic credential", pytrace=False)


@contextmanager
def listener(
    respond: Callable[[BaseHTTPRequestHandler], None],
    context: ssl.SSLContext | None = None,
) -> Iterator[str]:
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            respond(self)

        def do_POST(self) -> None:
            respond(self)

        def do_PUT(self) -> None:
            respond(self)

        def do_PATCH(self) -> None:
            respond(self)

        def do_DELETE(self) -> None:
            respond(self)

        def do_CONNECT(self) -> None:
            respond(self)

        def log_message(self, format: str, *args: object) -> None:
            # HTTP logs would expose the synthetic request credentials on failure.
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    if context is not None:
        server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"{'https' if context else 'http'}://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.mark.parametrize("status", [302, 307, 308])
@pytest.mark.parametrize("streaming", [False, True])
def test_redirect_never_receives_the_bearer(
    streaming: bool,
    status: int,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:

    from metrics_book.remote import transport

    original = transport.httpx.Client

    def configured(*args: object, **options: object) -> httpx.Client:
        assert options.get("follow_redirects") is False
        return original(*args, **options)

    monkeypatch.setattr(transport.httpx, "Client", configured)
    token = secrets.token_urlsafe(32)
    received: list[str] = []

    def destination(request: BaseHTTPRequestHandler) -> None:
        received.append(request.path)
        request.send_response(200)
        request.end_headers()

    with listener(destination) as foreign:

        def redirect(request: BaseHTTPRequestHandler) -> None:
            request.send_response(status)
            request.send_header("Location", f"{foreign}/{token}")
            request.end_headers()

        with listener(redirect) as origin:

            @refusing("transport-test", (codes.REMOTE_REDIRECT,))
            def command(*, json_output: bool = False) -> None:
                transport_request(
                    origin, "POST", "/api/v1/query", streaming, bearer=token
                )
                emit("transport-test", Result(), json_output=json_output)

            with pytest.raises(typer.Exit) as exited:
                command(json_output=True)
            assert exited.value.exit_code == 1
    output = capsys.readouterr()
    assert received == []
    _assert_no_sensitive(output.out + output.err, (token,))
    assert json.loads(output.out)["refusals"][0]["code"] == codes.REMOTE_REDIRECT


@pytest.mark.parametrize(
    ("operation_id", "parameters"),
    [
        ("trace_lineage", {"node": "template:shop@1/metric:sales.total"}),
        ("get_report", {"path": "folder/name with ?# and space.html"}),
    ],
)
def test_encoded_operation_parameters_reach_listener(
    operation_id: str, parameters: dict[str, str]
) -> None:
    from metrics_book.remote.contracts import HttpMethod, operation_path
    from metrics_book.remote.transport import Transport

    observed: list[str] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        observed.append(request.path)
        send(request, b"{}")

    path = operation_path(operation_id, parameters)
    method: HttpMethod = "GET"
    with listener(respond) as origin:
        Transport(origin).request(method, path)
    assert observed == [path]


def send(request: BaseHTTPRequestHandler, body: bytes, status: int = 200) -> None:
    request.send_response(status)
    request.send_header("Content-Type", "application/json")
    request.send_header("Content-Length", str(len(body)))
    request.end_headers()
    try:
        request.wfile.write(body)
    except (BrokenPipeError, ConnectionResetError):
        # Refusing a streaming reply closes the socket before the server finishes.
        return


@pytest.mark.parametrize("status", [401, 404, 429, 503])
@pytest.mark.parametrize("oversized", [False, True, "gzip"])
@pytest.mark.parametrize("streaming", [False, True])
def test_unusable_error_body_keeps_status_but_success_is_protocol_error(
    status: int, oversized: bool | str, streaming: bool
) -> None:
    from metrics_book.remote.transport import MAX_RESPONSE_BYTES

    def respond(request: BaseHTTPRequestHandler) -> None:
        body = b"x" * (MAX_RESPONSE_BYTES + 1) if oversized is True else b"not json"
        request.send_response(status)
        request.send_header("X-Request-Id", "request-123")
        if oversized == "gzip":
            request.send_header("Content-Encoding", "gzip")
        request.end_headers()
        request.wfile.write(body)

    def success(request: BaseHTTPRequestHandler) -> None:
        request.send_response(200)
        request.send_header("X-Request-Id", "request-200")
        request.end_headers()
        request.wfile.write(b"not json")

    with listener(respond) as origin, listener(success) as success_origin:
        reply = transport_request(origin, "GET", "/api/v1/datasets/sample", streaming)
        assert (reply.status_code, reply.data, reply.request_id) == (
            status,
            None,
            "request-123",
        )

        with pytest.raises(RefusalError) as caught:
            transport_request(
                success_origin, "GET", "/api/v1/datasets/sample", streaming
            )
    assert caught.value.refusals[0].code == codes.REMOTE_PROTOCOL
    assert caught.value.details == {
        "http_status": 200,
        "request_id": "request-200",
        "request_may_have_reached_server": True,
    }


@pytest.mark.parametrize("header_value", ["bearer", "api_key"])
@pytest.mark.parametrize("json_output", [False, True])
def test_malformed_success_redacts_sensitive_request_ids(
    header_value: str,
    json_output: bool,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from metrics_book.remote.transport import Transport

    bearer = secrets.token_hex(32)
    other_key = secrets.token_hex(32)
    request_id = bearer if header_value == "bearer" else other_key

    def respond(request: BaseHTTPRequestHandler) -> None:
        request.send_response(200)
        request.send_header("X-Request-Id", request_id)
        request.end_headers()
        request.wfile.write(b"not json")

    with listener(respond) as origin:

        @refusing("transport-test", (codes.REMOTE_PROTOCOL,))
        def command(*, json_output: bool = False) -> None:
            Transport(origin).request(
                "GET",
                "/api/v1/datasets/sample",
                bearer=bearer,
                sensitive_values=(other_key,),
            )
            emit("transport-test", Result(), json_output=json_output)

        with pytest.raises(typer.Exit):
            command(json_output=json_output)
    output = capsys.readouterr()
    _assert_no_sensitive(output.out + output.err, (bearer, other_key))
    if json_output:
        assert json.loads(output.out)["refusals"][0]["code"] == codes.REMOTE_PROTOCOL


def make_tls_fixture(home: Path) -> tuple[Path, Path, ssl.SSLContext]:
    import ipaddress
    import subprocess
    from datetime import UTC, datetime, timedelta

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "transport test CA")])
    now = datetime.now(UTC)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(private.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .sign(private, hashes.SHA256())
    )
    pem, private_file = home / "server-ca.pem", home / "server-private.pem"
    pem.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    private_file.write_bytes(
        private.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    private_file.chmod(0o600)
    capath = home / "server-hashed-certs"
    capath.mkdir()
    cert_hash = subprocess.run(
        ["openssl", "x509", "-hash", "-noout", "-in", str(pem)],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    (capath / f"{cert_hash}.0").symlink_to(pem)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(pem, private_file)
    return pem, capath, context


@pytest.mark.parametrize("status", [200, 401, 429, 503])
def test_one_request_and_safe_reflected_errors(
    status: int, capsys: pytest.CaptureFixture[str]
) -> None:
    from urllib.parse import quote

    from metrics_book.remote.results import remote_refusal
    from metrics_book.remote.transport import Transport

    token, assertion = secrets.token_urlsafe(32), secrets.token_urlsafe(32) + '\\"'
    forms = [
        form
        for value in (token, assertion)
        for form in (
            value,
            quote(value, safe=""),
            json.dumps(value)[1:-1],
        )
    ]
    reflected = " ".join(forms)
    body = {
        "error": "invalid_input",
        **dict.fromkeys(
            ("message", "field", "value", "rule", "suggestion"),
            reflected,
        ),
    }
    sent: list[str] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        sent.append(request.path)
        request.rfile.read(int(request.headers["Content-Length"]))
        request.send_response(status)
        request.send_header("X-Request-Id", token)
        request.send_header("Retry-After", assertion.replace('\\"', ""))
        request.end_headers()
        request.wfile.write(json.dumps(body).encode())

    with listener(respond) as origin:
        transport = Transport(origin)
        reply = transport.request(
            "POST",
            "/api/auth/oauth2/token",
            bearer=token,
            form={"client_assertion": assertion},
        )
        error = remote_refusal(status, reply.data, sensitive_values=(token, assertion))

        @refusing("reflected", (codes.REMOTE_REFUSED,))
        def command(*, json_output: bool = False) -> None:
            raise error

        with pytest.raises(typer.Exit):
            command(json_output=True)
    output = capsys.readouterr()
    visible = output.out + output.err + repr(reply) + repr(error) + repr(transport)
    assert all(form not in visible for form in forms)
    assert reply.request_id is None
    assert reply.retry_after is None
    assert len(sent) == 1


@pytest.mark.parametrize("streaming", [False, True])
def test_environment_proxy_is_ignored(
    streaming: bool, monkeypatch: pytest.MonkeyPatch
) -> None:

    proxied: list[str] = []
    headers: list[str | None] = []

    def proxy(request: BaseHTTPRequestHandler) -> None:
        proxied.append(request.path)
        send(request, b"{}")

    def selected(request: BaseHTTPRequestHandler) -> None:
        headers.append(request.headers.get("Authorization"))
        send(request, b"{}")

    with (
        listener(proxy) as proxy_url,
        listener(selected) as origin,
    ):
        names = (
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
            "NO_PROXY",
            "no_proxy",
        )
        for selected_name in names:
            for name in names:
                monkeypatch.delenv(name, raising=False)
            monkeypatch.setenv(selected_name, proxy_url)
            assert (
                transport_request(origin, "GET", "/api/v1/reports", streaming).data
                == {}
            )
    assert proxied == []
    assert headers == [None] * 8


@pytest.mark.parametrize(
    "proxy_name", ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]
)
@pytest.mark.parametrize("streaming", [False, True])
def test_https_proxy_environment_is_ignored(
    streaming: bool, monkeypatch: pytest.MonkeyPatch, proxy_name: str
) -> None:
    from pathlib import Path
    from types import SimpleNamespace

    from metrics_book.remote import transport

    _pem, capath, tls_context = make_tls_fixture(Path.home())
    monkeypatch.setattr(
        transport,
        "COMPILED_VERIFY_PATHS",
        SimpleNamespace(openssl_cafile=None, openssl_capath=str(capath)),
    )
    proxy_requests: list[str] = []
    origin_requests: list[str] = []

    def proxy(request: BaseHTTPRequestHandler) -> None:
        proxy_requests.append(request.command + " " + request.path)
        request.send_error(502)

    def origin(request: BaseHTTPRequestHandler) -> None:
        origin_requests.append(request.path)
        send(request, b"{}")

    proxy_names = (
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    )
    with listener(proxy) as proxy_url, listener(origin, tls_context) as selected:
        for name in proxy_names:
            monkeypatch.delenv(name, raising=False)
        if proxy_name in ("HTTPS_PROXY", "https_proxy"):
            monkeypatch.setenv(proxy_name, proxy_url)
        else:
            monkeypatch.setenv("HTTPS_PROXY", proxy_url)
            monkeypatch.setenv(proxy_name, "different-host.example")
        assert (
            transport_request(selected, "GET", "/api/v1/reports", streaming).data == {}
        )
    assert proxy_requests == []
    assert origin_requests == ["/api/v1/reports"]


@pytest.mark.parametrize(
    "override",
    [None, "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"],
)
@pytest.mark.parametrize("streaming", [False, True])
def test_tls_refuses_ca_missing_from_compiled_roots(
    streaming: bool, monkeypatch: pytest.MonkeyPatch, override: str | None
) -> None:
    from pathlib import Path
    from types import SimpleNamespace

    from metrics_book.output import codes
    from metrics_book.output.refusal import RefusalError
    from metrics_book.remote import transport

    home = Path.home()
    pem, trusted_capath, tls_context = make_tls_fixture(home)
    empty_capath = home / "empty-compiled-certs"
    empty_capath.mkdir()
    monkeypatch.setattr(
        transport,
        "COMPILED_VERIFY_PATHS",
        SimpleNamespace(openssl_cafile=None, openssl_capath=str(empty_capath)),
    )
    names = ("SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE")
    for name in names:
        monkeypatch.delenv(name, raising=False)
    if override is not None:
        monkeypatch.setenv(
            override, str(trusted_capath if override == "SSL_CERT_DIR" else pem)
        )

    with (
        listener(lambda request: send(request, b"{}"), tls_context) as origin,
        pytest.raises(RefusalError) as raised,
    ):
        transport_request(origin, "GET", "/api/v1/reports", streaming)
    assert raised.value.refusals[0].code == codes.REMOTE_NETWORK


@pytest.mark.parametrize("bearer", [None, "explicit-synthetic-bearer"])
@pytest.mark.parametrize("streaming", [False, True])
def test_netrc_never_supplies_authorization(
    streaming: bool, monkeypatch: pytest.MonkeyPatch, bearer: str | None
) -> None:
    from pathlib import Path

    observed: list[str | None] = []
    netrc_path = Path.home() / ".netrc"
    netrc_path.write_text(
        "machine 127.0.0.1 login synthetic-user password synthetic-password\n"
    )
    netrc_path.chmod(0o600)

    def respond(request: BaseHTTPRequestHandler) -> None:
        observed.append(request.headers.get("Authorization"))
        send(request, b"{}")

    with listener(respond) as origin:
        transport_request(origin, "GET", "/api/v1/reports", streaming, bearer=bearer)
    assert observed == [None if bearer is None else f"Bearer {bearer}"]


@pytest.mark.parametrize(
    "case,streaming",
    [(case, False) for case in ("html", "malformed", "nan", "deep", "large", "gzip")]
    + [("gzip", True), ("large", True)],
)
def test_response_protocol_bounds(
    case: str, streaming: bool, capsys: pytest.CaptureFixture[str]
) -> None:
    import gzip

    from metrics_book.secrets.redact import written_forms

    token, assertion = secrets.token_urlsafe(32), secrets.token_urlsafe(32) + '\\"'
    forms = written_forms(token) | written_forms(assertion)
    reflected = json.dumps(sorted(forms)).encode()
    body = {
        "html": b"<html>" + reflected,
        "malformed": b"{" + reflected,
        "nan": json.dumps(
            {"token": token, "assertion": assertion, "value": float("nan")}
        ).encode(),
        "deep": b"[" * 2000 + reflected + b"]" * 2000,
    }.get(case, reflected + b" " * (32 * 1024 * 1024 + 1))

    def respond(request: BaseHTTPRequestHandler) -> None:
        if case == "gzip":
            compressed = gzip.compress(body)
            request.send_response(200)
            request.send_header("Content-Encoding", "gzip")
            request.send_header("Content-Type", "application/json")
            request.send_header("Content-Length", str(len(compressed)))
            request.end_headers()
            request.wfile.write(compressed)
        else:
            send(request, body)

    sink = BytesIO()
    with listener(respond) as origin, pytest.raises(RefusalError) as raised:
        if streaming and case == "large":
            Transport(origin).stream(
                "GET",
                "/api/v1/reports",
                sink=sink,
                byte_cap=1024,
                accepted_media_type="application/json",
            )
        else:
            transport_request(origin, "GET", "/api/v1/reports", streaming)
    assert len(sink.getvalue()) <= 1024
    assert raised.value.refusals[0].code == codes.REMOTE_PROTOCOL
    output = capsys.readouterr()
    visible = repr(raised.value) + repr(raised.value.refusals) + output.out + output.err
    assert all(form not in visible for form in forms)


def test_query_body_headers_and_fifty_thousand_rows() -> None:
    from metrics_book.remote.transport import Transport

    rows = [[str(index), "12345678901234567890.01"] for index in range(50000)]
    observed: list[tuple[str, bytes]] = []
    token = secrets.token_urlsafe(32)

    def respond(request: BaseHTTPRequestHandler) -> None:
        observed.append(
            (request.path, request.rfile.read(int(request.headers["Content-Length"])))
        )
        assert request.headers["Content-Type"] == "application/json"
        assert request.headers["Accept-Encoding"] == "identity"
        assert request.headers["Authorization"] == f"Bearer {token}"
        assert "Cookie" not in request.headers and "Origin" not in request.headers
        request.send_response(200)
        request.send_header("X-Request-Id", "request-123")
        request.send_header("Retry-After", "30")
        request.end_headers()
        request.wfile.write(json.dumps(rows).encode())

    with listener(respond) as origin:
        reply = Transport(origin).request(
            "POST", "/api/v1/query", json_body={"aql": "select sales"}, bearer=token
        )
    assert reply.data == rows
    assert reply.request_id == "request-123" and reply.retry_after == "30"
    assert observed == [("/api/v1/query", b'{"aql":"select sales"}')]


@pytest.mark.parametrize("mode", ["timeout", "deadline"])
def test_stalled_post_is_never_retried(
    mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:

    from metrics_book.remote import transport

    received: list[str] = []
    release = threading.Event()

    def respond(request: BaseHTTPRequestHandler) -> None:
        received.append(request.path)
        if mode == "timeout":
            release.wait(60)
        else:
            request.send_response(200)
            request.send_header("Transfer-Encoding", "chunked")
            request.end_headers()
            request.wfile.write(b"1\r\n[\r\n")
            request.wfile.flush()
            release.wait(60)

    if mode == "timeout":
        monkeypatch.setattr(transport, "TIMEOUT", transport.httpx.Timeout(0.1))
    else:
        readings = iter([0.0, 61.0])
        monkeypatch.setattr(transport, "monotonic", lambda: next(readings))
    try:
        with listener(respond) as origin, pytest.raises(RefusalError) as raised:
            transport.Transport(origin).request(
                "POST", "/api/v1/query", json_body={"aql": "select sales"}
            )
            release.set()
    finally:
        release.set()
    assert raised.value.refusals[0].code == codes.REMOTE_NETWORK
    assert len(received) == 1


def test_tls_verification_ignores_ca_environment_and_key_logging(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ipaddress
    import socket
    import subprocess
    from datetime import UTC, datetime, timedelta
    from types import SimpleNamespace

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    from metrics_book.remote.transport import Transport

    home = Path.home()
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "transport test CA")])
    now = datetime.now(UTC)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(private.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(
            x509.SubjectAlternativeName(
                [
                    x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
                    x509.DNSName("mb-cli.example"),
                ]
            ),
            critical=False,
        )
        .sign(private, hashes.SHA256())
    )
    pem, private_file, keylog = home / "ca.pem", home / "private.pem", home / "tls.log"
    pem.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    capath = home / "hashed-certs"
    capath.mkdir()
    cert_hash = subprocess.run(
        ["openssl", "x509", "-hash", "-noout", "-in", str(pem)],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    (capath / f"{cert_hash}.0").symlink_to(pem)
    private_file.touch(mode=0o600)
    private_file.write_bytes(
        private.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_context.load_cert_chain(pem, private_file)
    missing_file = home / "missing-system-ca.pem"
    paths = SimpleNamespace(
        openssl_cafile=str(missing_file),
        openssl_capath=str(capath),
        cafile=str(pem),
        capath=str(home),
    )
    from metrics_book.remote import transport

    monkeypatch.setattr(transport, "COMPILED_VERIFY_PATHS", paths)
    monkeypatch.setenv("SSLKEYLOGFILE", str(keylog))

    posted: list[bytes] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        if request.command == "POST":
            posted.append(request.rfile.read(int(request.headers["Content-Length"])))
        send(request, b"{}")

    with listener(respond, server_context) as origin:
        assert Transport(origin).request("GET", "/api/v1/reports").data == {}
        with pytest.raises(RefusalError) as mismatch:
            Transport(origin.replace("127.0.0.1", "localhost")).request(
                "GET", "/api/v1/reports"
            )
        assert mismatch.value.refusals[0].code == codes.REMOTE_NETWORK
        resolve = socket.getaddrinfo

        def resolve_selected_host(
            host: str | None, *args: object, **kwargs: object
        ) -> list[tuple[object, ...]]:
            selected_host = "127.0.0.1" if host == "mb-cli.example" else host
            return resolve(selected_host, *args, **kwargs)

        monkeypatch.setattr(socket, "getaddrinfo", resolve_selected_host)
        selected = origin.replace("127.0.0.1", "mb-cli.example")
        Transport(selected).request(
            "POST",
            "/api/auth/oauth2/token",
            form={"grant_type": "refresh_token", "client_id": "mb-cli"},
        )
        assert posted == [b"grant_type=refresh_token&client_id=mb-cli"]
    assert not keylog.exists()


@pytest.mark.parametrize("streaming", [False, True])
def test_no_compiled_tls_roots_refuses_before_io(
    streaming: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from pathlib import Path
    from types import SimpleNamespace

    sent: list[str] = []
    missing_file = Path.home() / "not-present-ca.pem"
    missing_dir = Path.home() / "not-present-certs"
    from metrics_book.remote import transport

    monkeypatch.setattr(
        transport,
        "COMPILED_VERIFY_PATHS",
        SimpleNamespace(
            openssl_cafile=str(missing_file),
            openssl_capath=str(missing_dir),
            cafile=None,
            capath=None,
        ),
    )

    def respond(request: BaseHTTPRequestHandler) -> None:
        sent.append(request.path)
        send(request, b"{}")

    with listener(respond) as origin:
        with pytest.raises(RefusalError) as raised:
            transport_request(
                origin.replace("http://", "https://"),
                "GET",
                "/api/v1/reports",
                streaming,
            )
        assert raised.value.refusals[0].code == codes.REMOTE_NETWORK
        assert "system CA certificates" in raised.value.refusals[0].suggestion
        assert str(missing_file) in raised.value.refusals[0].rule
        assert str(missing_dir) in raised.value.refusals[0].rule
        # Context creation is HTTPS-only; loopback HTTP still reaches the listener.
        assert transport_request(origin, "GET", "/api/v1/reports", streaming).data == {}
    assert sent == ["/api/v1/reports"]


@pytest.mark.parametrize("mode", ["headers", "stream"])
def test_request_budget_bounds_waiting_and_streaming(
    mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    import time

    import httpx

    from metrics_book.remote import transport

    release = threading.Event()
    selected: list[dict[str, float | None]] = []
    effective: list[dict[str, float | None]] = []
    client_type = httpx.Client

    def request_timeout(request: httpx.Request) -> None:
        effective.append(dict(request.extensions["timeout"]))

    def observe(*args: object, **kwargs: object) -> httpx.Client:
        timeout = kwargs["timeout"]
        assert isinstance(timeout, httpx.Timeout)
        selected.append(timeout.as_dict())
        # The streaming case isolates the total budget from socket scheduling.
        return client_type(
            timeout=httpx.Timeout(120) if mode == "stream" else timeout,
            event_hooks={"request": [request_timeout]},
            trust_env=False,
            follow_redirects=False,
        )

    monkeypatch.setattr(httpx, "Client", observe)
    readings: list[float] = []
    ticks = iter([0.0, 0.099, 0.1])

    def clock() -> float:
        tick = next(ticks)
        readings.append(tick)
        return tick

    if mode == "stream":
        monkeypatch.setattr(transport, "monotonic", clock)

    def respond(request: BaseHTTPRequestHandler) -> None:
        request.rfile.read(int(request.headers.get("Content-Length", "0")))
        if mode == "headers":
            release.wait(60)
            return
        try:
            request.send_response(200)
            request.end_headers()
            give_up = time.monotonic() + 60
            while not release.is_set() and time.monotonic() < give_up:
                request.wfile.write(b" ")
                request.wfile.flush()
                time.sleep(0.02)
        except (BrokenPipeError, ConnectionResetError):
            request.close_connection = True

    try:
        with listener(respond) as origin:
            with pytest.raises(RefusalError) as caught:
                transport.Transport(origin).request(
                    "POST", "/api/auth/oauth2/token", timeout=0.1
                )
            assert caught.value.refusals[0].code == codes.REMOTE_NETWORK
            assert caught.value.details["request_may_have_reached_server"] is True
            if mode == "stream":
                assert readings == [0.0, 0.099, 0.1]
                assert (
                    caught.value.refusals[0].rule
                    == "The 60 s request budget was reached."
                )
            if mode == "headers":
                assert effective == [
                    {key: 0.1 for key in ("connect", "read", "write", "pool")}
                ]
            assert selected == [
                {key: 0.1 for key in ("connect", "read", "write", "pool")}
            ]
    finally:
        release.set()


@pytest.mark.parametrize("budget", [0.0, -1.0])
def test_spent_request_budget_refuses_before_io(budget: float) -> None:
    from metrics_book.remote.transport import Transport

    sent: list[str] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        sent.append(request.path)
        send(request, b"{}")

    with listener(respond) as origin:
        transport = Transport(origin)
        with pytest.raises(RefusalError) as caught:
            transport.request("GET", "/api/v1/reports", timeout=budget)
        assert caught.value.refusals[0].code == codes.REMOTE_NETWORK
        assert caught.value.details["request_may_have_reached_server"] is False
        assert transport.last_request_may_have_reached_server is False
    assert sent == []


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("budget", [None, 120.0])
def test_request_budget_keeps_default_timeouts(
    monkeypatch: pytest.MonkeyPatch,
    budget: float | None,
    streaming: bool,
) -> None:
    import httpx

    from metrics_book.remote import transport

    selected: list[dict[str, float | None]] = []
    effective: list[dict[str, float | None]] = []
    client_type = httpx.Client

    def request_timeout(request: httpx.Request) -> None:
        effective.append(dict(request.extensions["timeout"]))

    def observe(*args: object, **kwargs: object) -> httpx.Client:
        configured = kwargs.get("timeout")
        assert isinstance(configured, httpx.Timeout)
        selected.append(configured.as_dict())
        # Only observe configuration; the real HTTP client still sends the request.
        return client_type(
            timeout=configured,
            trust_env=False,
            follow_redirects=False,
            event_hooks={"request": [request_timeout]},
        )

    monkeypatch.setattr(transport.httpx, "Client", observe)
    with listener(lambda request: send(request, b"{}")) as origin:
        kwargs = {} if budget is None else {"timeout": budget}
        assert (
            transport.Transport(origin).request("GET", "/api/v1/reports", **kwargs).data
            == {}
        )
    assert selected == [{"connect": 5, "read": 30, "write": 30, "pool": 30}]
    assert effective == selected

    ticks = iter([0.0, 61.0])
    monkeypatch.setattr(transport, "monotonic", lambda: next(ticks))
    with (
        listener(lambda request: send(request, b"{}")) as origin,
        pytest.raises(RefusalError) as caught,
    ):
        if streaming:
            transport_request(origin, "GET", "/api/v1/reports", True)
        else:
            transport.Transport(origin).request("GET", "/api/v1/reports", **kwargs)
    assert caught.value.refusals[0].code == codes.REMOTE_NETWORK
    assert "60 s" in caught.value.refusals[0].rule


def transport_request(
    origin: str,
    method: HttpMethod,
    path: str,
    streaming: bool,
    *,
    bearer: str | None = None,
) -> WireReply:
    if not streaming:
        return Transport(origin).request(method, path, bearer=bearer)
    sink = BytesIO()
    reply = Transport(origin).stream(
        method,
        path,
        sink=sink,
        byte_cap=MAX_RESPONSE_BYTES,
        accepted_media_type="application/json",
        bearer=bearer,
    )
    return (
        reply
        if reply.status_code >= 400
        else replace(reply, data=json_value(json.loads(sink.getvalue())))
    )
