"""Real HTTPS; DNS, numeric dial, test CA and TLS shutdown backstop differ.

The 120-second shutdown backstop outlasts the peer's 60-second give-up so an
incorrect graceful close reaches peer release rather than its own timeout.
"""

import asyncio
import base64
import gzip
import json
import socket
import ssl
import subprocess
import threading
import time
import zlib
from collections.abc import Iterator
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote

import pytest

from metrics_book.project.sync_adapters import AdapterDescriptor
from metrics_book_runner import handler_lane
from metrics_book_runner import sync_sender as sender

ADDRESSES = json.loads(
    (Path(__file__).parents[2] / "tests/fixtures/public_addresses.json").read_text()
)
CORPUS = [
    dict(address=address, public=kind == "public")
    for kind, addresses in ADDRESSES.items()
    for address in addresses
]
PUBLIC = "8.8.8.8"
TOKEN = "synthetic/destination+credential="
DESCRIPTOR = AdapterDescriptor(
    "fixture",
    "a" * 40,
    "PUT",
    "/records/{key}",
    "Authorization",
    (("text", "utf8"),),
    "idempotent",
    "all_rows_or_raise",
)


class Receiver(ThreadingHTTPServer):
    daemon_threads = True
    requests: list[tuple[str, str, dict[str, str], bytes]]
    mode = "ok"
    peer_release: threading.Event
    peer_done: threading.Event
    peer_threads: list[threading.Thread]

    def stall(self) -> None:
        self.peer_threads.append(threading.current_thread())
        self.peer_release.wait(60)
        self.peer_done.set()


class Handler(BaseHTTPRequestHandler):
    server: Receiver
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: object) -> None:
        # The fixture must not print reflected credentials or payloads either.
        return

    def do_PUT(self) -> None:
        payload = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.requests.append(
            (self.command, self.path, dict(self.headers), payload)
        )
        mode = self.server.mode
        if mode in ("slow_headers", "cumulative"):
            if mode == "cumulative":
                self.server.peer_threads.append(threading.current_thread())
                time.sleep(2.6)
            else:
                self.server.stall()
        body = b"answer"
        if mode in (
            "exact",
            "large",
            "chunked",
            "chunked_exact",
            "gzip_large",
            "gzip_exact",
        ):
            body = b"x" * (65536 + (not mode.endswith("exact")))
        if mode in ("echo", "error"):
            body = "|".join(
                (
                    TOKEN,
                    quote(TOKEN, safe=""),
                    base64.b64encode(TOKEN.encode()).decode(),
                )
            ).encode()
        status = 302 if mode == "redirect" else 500 if mode == "error" else 200
        self.send_response(status)
        if mode == "redirect":
            self.send_header("Location", "https://private.test/target")
        if mode.startswith("gzip"):
            body = gzip.compress(body)
            self.send_header("Content-Encoding", "gzip")
        if mode == "deflate":
            body = zlib.compress(body)
            self.send_header("Content-Encoding", "deflate")
        if mode == "gzip_truncated":
            body = body[:-1]
        if mode == "gzip_trailing":
            body += gzip.compress(b"extra")
        if mode == "unknown_encoding":
            self.send_header("Content-Encoding", "unknown")
        if mode.startswith("chunked"):
            self.send_header("Transfer-Encoding", "chunked")
        else:
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            if mode in ("slow_body", "cumulative"):
                self.wfile.write(body[:1])
                self.wfile.flush()
                if mode == "cumulative":
                    time.sleep(2.6)
                else:
                    self.server.stall()
                self.wfile.write(body[1:])
            elif mode.startswith("chunked"):
                for chunk in (body[:32768], body[32768:]):
                    self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
            else:
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
            # Deadline tests deliberately close the client before this write.
            self.close_connection = True

    def do_PATCH(self) -> None:
        self.do_PUT()


@pytest.fixture(scope="module")
def https(tmp_path_factory: pytest.TempPathFactory) -> Iterator[tuple[Receiver, Path]]:
    tmp_path = tmp_path_factory.mktemp("sync-sender-tls")
    private = tmp_path / "private.pem"
    certificate = tmp_path / "certificate.pem"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=public.test",
            "-addext",
            "subjectAltName=DNS:public.test",
            "-keyout",
            str(private),
            "-out",
            str(certificate),
        ],
        check=True,
        capture_output=True,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, private)
    server = Receiver(("127.0.0.1", 0), Handler)
    server.requests = []
    server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, certificate
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.fixture
def dial(https: tuple[Receiver, Path], monkeypatch: pytest.MonkeyPatch) -> Receiver:
    server, _ = https
    server.requests.clear()
    server.mode = "ok"
    server.peer_release = threading.Event()
    server.peer_done = threading.Event()
    server.peer_threads = []
    monkeypatch.setattr(sender, "ADAPTERS", (DESCRIPTOR,))

    async def resolve(host: str) -> list[str]:
        return [PUBLIC]

    real_open = asyncio.open_connection

    async def open_connection(
        address: str, port: int, *, ssl: ssl.SSLContext, server_hostname: str
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        assert sender.is_public_address(address)
        assert port == 443
        # A graceful shutdown must reach the peer's release before its backstop.
        return await real_open(
            "127.0.0.1",
            server.server_port,
            ssl=ssl,
            server_hostname=server_hostname,
            ssl_shutdown_timeout=120,
        )

    monkeypatch.setattr(sender, "_resolve", resolve)
    monkeypatch.setattr(asyncio, "open_connection", open_connection)
    return server


@pytest.fixture
def transport(
    dial: Receiver, https: tuple[Receiver, Path], monkeypatch: pytest.MonkeyPatch
) -> Receiver:
    monkeypatch.setattr(
        sender, "_tls_context", lambda: ssl.create_default_context(cafile=https[1])
    )
    return dial


def test_production_tls_context(dial: Receiver) -> None:
    context = sender._tls_context()
    assert deliver().reason == "network"
    assert dial.requests == []
    assert context.check_hostname is True
    assert context.verify_mode == ssl.CERT_REQUIRED


def test_programming_error_raises(transport: Receiver) -> None:
    class BrokenKey(str):
        def encode(self, encoding: str = "utf-8", errors: str = "strict") -> bytes:
            raise RuntimeError("programming error")

    with pytest.raises(RuntimeError, match="programming error"):
        deliver(key=BrokenKey("key"))
    assert transport.requests == []


def deliver(
    key: str = "one", body: bytes = b"{}", **kwargs: object
) -> sender.SendResult:
    return asyncio.run(
        sender.SyncSender(DESCRIPTOR, "https://public.test").send(
            key,
            body,
            TOKEN,
            **kwargs,
        )
    )


@pytest.mark.parametrize("case", CORPUS, ids=lambda case: case["address"])
def test_shared_address_policy(case: dict[str, object]) -> None:
    assert sender.is_public_address(str(case["address"])) is case["public"]


@pytest.mark.parametrize("case", CORPUS, ids=lambda case: case["address"])
def test_dns_policy_before_dial(
    case: dict[str, object], transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def resolve(host: str) -> list[str]:
        return [str(case["address"])]

    monkeypatch.setattr(sender, "_resolve", resolve)
    result = deliver()
    assert result.reason == ("ok" if case["public"] else "address")
    assert len(transport.requests) == int(bool(case["public"]))
    if not case["public"]:
        assert result.status is None
        assert result.response_bytes == 0


def test_bound_path_headers_and_no_proxy(
    transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(name, "http://127.0.0.1:1")
    monkeypatch.setenv("OTHER_DESTINATION_TOKEN", "synthetic-other-token")
    assert deliver("//evil.test/a?b#c%2f").reason == "ok"
    method, path, headers, body = transport.requests[0]
    assert method == "PUT"
    assert path == "/records/%2F%2Fevil.test%2Fa%3Fb%23c%252f"
    assert headers == {
        "Host": "public.test",
        "Authorization": TOKEN,
        "Content-Type": "application/json",
        "Content-Length": "2",
        "Connection": "close",
        "Accept-Encoding": "gzip, deflate",
    }
    assert body == b"{}"


@pytest.mark.parametrize("key", ["", ".", ".."])
def test_no_dot_segment_keys(key: str, transport: Receiver) -> None:
    assert deliver(key).reason == "invalid"
    assert transport.requests == []


@pytest.mark.parametrize(
    "origin",
    [
        "http://public.test",
        "https://public.test:8443",
        "https://public.test/row",
        "https://public.test?token=x",
        "https://u:p@public.test",
        "https://public.test#fragment",
        "https://localhost",
        "https://foo.localhost",
        "https://public.test\\@private.test",
        "https://public.test\n",
    ],
)
def test_origin_refusals(origin: str, transport: Receiver) -> None:
    with pytest.raises(ValueError, match="sync sender configuration refused"):
        sender.SyncSender(DESCRIPTOR, origin)
    assert transport.requests == []


def test_only_registered_descriptors(transport: Receiver) -> None:
    with pytest.raises(ValueError, match="sync sender configuration refused"):
        sender.SyncSender(replace(DESCRIPTOR, revision="b" * 40), "https://public.test")


def test_put_patch_and_selected_credential_header(
    transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    descriptor = replace(DESCRIPTOR, method="PATCH", auth_header="X-API-Key")
    monkeypatch.setattr(sender, "ADAPTERS", (descriptor,))
    result = asyncio.run(
        sender.SyncSender(descriptor, "https://public.test:443").send(
            "key", b"{}", TOKEN
        )
    )
    assert result.reason == "ok"
    assert transport.requests[0][0] == "PATCH"
    assert transport.requests[0][2]["X-API-Key"] == TOKEN
    assert "Authorization" not in transport.requests[0][2]


def test_request_limit_and_header_injection(transport: Receiver) -> None:
    assert deliver(body=b"x" * 32768).reason == "ok"
    assert deliver(body=b"x" * 32769).reason == "too_large"
    assert (
        asyncio.run(
            sender.SyncSender(DESCRIPTOR, "https://public.test").send(
                "key", b"{}", "synthetic\r\nOther: injected"
            )
        ).reason
        == "invalid"
    )
    assert len(transport.requests) == 1


@pytest.mark.parametrize(
    ("mode", "reason"),
    [
        ("exact", "ok"),
        ("large", "too_large"),
        ("chunked", "too_large"),
        ("chunked_exact", "ok"),
        ("gzip_exact", "ok"),
        ("gzip_truncated", "invalid"),
        ("gzip_trailing", "invalid"),
        ("unknown_encoding", "invalid"),
        ("deflate", "ok"),
        ("gzip", "ok"),
        ("gzip_large", "too_large"),
        ("redirect", "redirect"),
        ("error", "http"),
    ],
)
def test_responses(mode: str, reason: str, transport: Receiver) -> None:
    transport.mode = mode
    result = deliver()
    assert result.reason == reason
    assert len(transport.requests) == 1
    assert not hasattr(result, "body")
    assert not hasattr(result, "headers")
    assert result.response_bytes <= 65536
    assert TOKEN not in repr(result)
    assert quote(TOKEN, safe="") not in repr(result)
    assert base64.b64encode(TOKEN.encode()).decode() not in repr(result)


@pytest.mark.parametrize("exception_type", [ValueError, SystemExit, KeyboardInterrupt])
def test_callback_and_reflected_credentials_are_not_diagnostics(
    transport: Receiver,
    exception_type: type[BaseException],
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    transport.mode = "echo"

    def acknowledge(body: bytes) -> None:
        assert TOKEN.encode() in body
        raise exception_type(body.decode())

    result = deliver(acknowledge=acknowledge)
    assert result.reason == "callback"
    assert result.status == 200
    captured = capsys.readouterr()
    diagnostics = repr(result) + captured.out + captured.err + caplog.text
    assert TOKEN not in diagnostics
    assert quote(TOKEN, safe="") not in diagnostics
    assert base64.b64encode(TOKEN.encode()).decode() not in diagnostics
    assert "answer" not in repr(result)
    assert len(transport.requests) == 1


def test_mixed_answers_and_rebinding(
    transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    lookups = 0

    async def resolve(host: str) -> list[str]:
        nonlocal lookups
        lookups += 1
        return [PUBLIC] if lookups == 1 else [PUBLIC, "127.0.0.1"]

    monkeypatch.setattr(sender, "_resolve", resolve)
    bound = sender.SyncSender(DESCRIPTOR, "https://public.test")
    assert asyncio.run(bound.send("key", b"{}", TOKEN)).reason == "ok"
    assert asyncio.run(bound.send("key", b"{}", TOKEN)).reason == "address"
    assert lookups == 2
    assert len(transport.requests) == 1


def test_production_connect_uses_numeric_address_and_original_sni(
    https: tuple[Receiver, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    server, certificate = https
    monkeypatch.setattr(
        sender, "_tls_context", lambda: ssl.create_default_context(cafile=certificate)
    )
    real_open = asyncio.open_connection
    calls: list[tuple[str, int, str]] = []

    async def open_connection(
        host: str, port: int, *, ssl: ssl.SSLContext, server_hostname: str
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        calls.append((host, port, server_hostname))
        return await real_open(
            "127.0.0.1", server.server_port, ssl=ssl, server_hostname=server_hostname
        )

    monkeypatch.setattr(asyncio, "open_connection", open_connection)

    async def connect() -> None:
        _, writer = await sender._connect(PUBLIC, "public.test")
        writer.close()
        await writer.wait_closed()

    asyncio.run(connect())
    assert calls == [(PUBLIC, 443, "public.test")]


def test_certificate_verification(
    transport: Receiver, monkeypatch: pytest.MonkeyPatch
) -> None:
    transport.requests.clear()
    result = asyncio.run(
        sender.SyncSender(DESCRIPTOR, "https://other.test").send("key", b"{}", TOKEN)
    )
    assert result.reason == "network"
    monkeypatch.setattr(sender, "_tls_context", ssl.create_default_context)
    assert deliver().reason == "network"
    assert transport.requests == []


@pytest.mark.parametrize(
    "phase", ["dns", "tls", "slow_headers", "slow_body", "cumulative", "upload"]
)
def test_whole_deadline(
    phase: str,
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
    https: tuple[Receiver, Path],
    sender_deadlines: list[asyncio.Timeout],
) -> None:
    transport.mode = phase
    if phase == "dns":

        def lookup() -> list[str]:
            transport.stall()
            return [PUBLIC]

        async def resolve(host: str) -> list[str]:
            return await sender._thread_call(lookup, "network")

        monkeypatch.setattr(sender, "_resolve", resolve)
    writers: list[asyncio.StreamWriter] = []
    buffered: list[int] = []
    aborted: list[str] = []
    if phase in ("tls", "upload"):
        listener = socket.socket()
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024)
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        _, certificate = https
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certificate, certificate.parent / "private.pem")

        def accept() -> None:
            peer, _ = listener.accept()
            with peer:
                if phase == "upload":
                    try:
                        with context.wrap_socket(peer, server_side=True) as stream:
                            transport.stall()
                            while stream.recv(8192):
                                pass
                            stream.unwrap()
                    except OSError:
                        # The normal abort resets this real peer after release.
                        return
                else:
                    transport.stall()

        thread = threading.Thread(target=accept, daemon=True)
        thread.start()
        real_open = asyncio.streams.open_connection

        async def connect(
            address: str, host: str
        ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
            reader, writer = await real_open(
                "127.0.0.1",
                listener.getsockname()[1],
                ssl=ssl.create_default_context(cafile=certificate),
                server_hostname=host,
                ssl_shutdown_timeout=120,
            )
            abort = writer.transport.abort

            def observed_abort() -> None:
                aborted.append(phase)
                abort()

            monkeypatch.setattr(writer.transport, "abort", observed_abort)
            writer.get_extra_info("socket").setsockopt(
                socket.SOL_SOCKET, socket.SO_SNDBUF, 1024
            )
            # Constrain both real TCP and TLS queues to force upload pressure
            # with a legal 32 KiB request. No client or response is simulated.
            writer.transport._ssl_protocol._transport.set_write_buffer_limits(high=1)
            writer.transport.set_write_buffer_limits(high=1)
            writers.append(writer)
            asyncio.get_running_loop().call_later(
                0.2, lambda: buffered.append(writer.transport.get_write_buffer_size())
            )
            return reader, writer

        monkeypatch.setattr(sender, "_connect", connect)
    try:
        result = deliver(body=b"x" * 32768)
        if phase != "cumulative":
            assert not transport.peer_done.is_set(), "delivery waited for its peer"
            assert transport.peer_threads
            assert all(thread.is_alive() for thread in transport.peer_threads)
        if phase == "upload":
            assert phase in aborted, "delivery returned without aborting its transport"
        assert result.reason == "timeout"
        assert len(sender_deadlines) == 1 and sender_deadlines[0].expired()
    finally:
        transport.peer_release.set()
        for peer_thread in transport.peer_threads:
            peer_thread.join(timeout=60)
            assert not peer_thread.is_alive()
        if phase in ("tls", "upload"):
            listener.close()
            thread.join(timeout=60)
            assert not thread.is_alive()
    if phase == "upload":
        assert len(writers) == 1
        assert buffered and buffered[0] > 0
    assert len(transport.requests) <= 1


def test_production_dns_cancellation_does_not_wait_for_executor(
    transport: Receiver,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    released = threading.Event()
    entered = threading.Event()
    finished = threading.Event()
    daemon: list[bool] = []
    # transport changes only the resolver seam, so restore the production worker.
    monkeypatch.undo()
    monkeypatch.setattr(sender, "ADAPTERS", (DESCRIPTOR,))

    def getaddrinfo(*args: object, **kwargs: object) -> list[object]:
        daemon.append(threading.current_thread().daemon)
        entered.set()
        released.wait(60)
        finished.set()
        return []

    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)
    try:
        assert deliver().reason == "timeout"
        assert entered.is_set()
        assert daemon == [True]
        assert not finished.is_set()
    finally:
        released.set()
    assert transport.requests == []


def test_callback_cannot_extend_deadline(transport: Receiver) -> None:
    released = threading.Event()
    entered = threading.Event()
    finished = threading.Event()
    daemon: list[bool] = []

    def acknowledge(body: bytes) -> None:
        daemon.append(threading.current_thread().daemon)
        entered.set()
        released.wait(60)
        finished.set()

    try:
        assert deliver(acknowledge=acknowledge).reason == "timeout"
        assert entered.is_set()
        assert daemon == [True]
        assert not finished.is_set()
    finally:
        released.set()
    assert len(transport.requests) == 1


@pytest.fixture
def sender_deadlines(monkeypatch: pytest.MonkeyPatch) -> list[asyncio.Timeout]:
    deadlines: list[asyncio.Timeout] = []
    timeout = asyncio.timeout

    def observed_timeout(delay: float | None) -> asyncio.Timeout:
        assert delay == 5
        deadline = timeout(delay)
        deadlines.append(deadline)
        return deadline

    monkeypatch.setattr(asyncio, "timeout", observed_timeout)
    return deadlines


def test_an_answer_is_read_up_to_64_kib_and_a_handlers_up_to_1_mib() -> None:
    # Both are shared with the test of an action, which may not widen them here.
    assert (sender._RESPONSE_BYTES, handler_lane.ANSWER_BYTES) == (65536, 1048576)
