"""The browser of mb apps preview has one way out, its proxy
(docs/security/threat_model.md, the app preview): the stack and the app, and
nothing else, a redirect and a second request on one connection included."""

import socket
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from metrics_book.app_backends.preview import browser_args
from metrics_book.app_backends.preview_proxy import (
    Blocked,
    Gate,
    Proxy,
    Target,
    connect_to,
    forward_to,
)


class Server(ThreadingHTTPServer):
    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Answer)
        # Each request it heard, as its line and its Host.
        self.heard: list[tuple[str, str]] = []
        self.location = ""

    @property
    def port(self) -> int:
        return int(self.server_address[1])


class Answer(BaseHTTPRequestHandler):
    server: Server

    def log_message(self, *_: object) -> None:
        pass

    def do_GET(self) -> None:
        self.server.heard.append((self.requestline, self.headers["Host"]))
        if self.path == "/away":
            self.send_response(302)
            self.send_header("Location", self.server.location)
            self.send_header("Content-Length", "0")
        else:
            self.send_response(200)
            self.send_header("Content-Length", "2")
        self.end_headers()
        if self.path != "/away":
            self.wfile.write(b"ok")

    do_POST = do_GET  # noqa: N815 - the name http.server calls


def started() -> Iterator[Server]:
    server = Server()
    threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
    ).start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def app() -> Iterator[Server]:
    yield from started()


@pytest.fixture
def other() -> Iterator[Server]:
    yield from started()


@pytest.fixture
def gate(app: Server) -> Gate:
    return Gate([Target("purchasing.localhost", app.port, ("127.0.0.1",))])


@pytest.fixture
def proxy(gate: Gate) -> Iterator[Proxy]:
    with Proxy(gate) as running:
        yield running


def ask(proxy: Proxy, request: str) -> bytes:
    """What the proxy answers to these bytes, until it closes."""
    with socket.create_connection(("127.0.0.1", proxy.port), timeout=10) as client:
        client.sendall(request.encode())
        answered = b""
        while data := client.recv(65536):
            answered += data
    return answered


def get(url: str, *headers: str) -> str:
    return "".join([f"GET {url} HTTP/1.1\r\n", *(f"{h}\r\n" for h in headers), "\r\n"])


def test_the_pair_is_forwarded_with_the_address_as_its_host(
    proxy: Proxy, app: Server
) -> None:
    answered = ask(
        proxy,
        get(
            f"http://purchasing.localhost:{app.port}/orders?page=2",
            "Host: elsewhere.example.com",
            "Proxy-Connection: keep-alive",
        ),
    )

    assert answered.startswith(b"HTTP/1.1 200 ")
    assert answered.endswith(b"\r\n\r\nok")
    assert b"Connection: close" in answered
    assert app.heard == [
        ("GET /orders?page=2 HTTP/1.1", f"purchasing.localhost:{app.port}")
    ]


@pytest.mark.parametrize(
    "host",
    [
        "purchasing.localhost",
        "127.0.0.1",
        "localhost",
        "other.localhost",
        "purchasing.localhost.example.com",
        "example.com",
    ],
)
def test_another_host_or_port_is_refused_and_listed_without_its_query(
    proxy: Proxy, gate: Gate, app: Server, other: Server, host: str
) -> None:
    # The first is the allowed name on another port, the rest the other port too.
    answered = ask(proxy, get(f"http://{host}:{other.port}/steal?token=secret"))

    assert answered.startswith(b"HTTP/1.1 403 ")
    assert (app.heard, other.heard) == ([], [])
    assert gate.blocked() == [Blocked("http", host, other.port, "/steal")]


@pytest.mark.parametrize(
    "address",
    [
        "http://purchasing.localhost:{port}@example.com/",
        "http://user@purchasing.localhost:{port}/",
        "https://purchasing.localhost:{port}/",
        "ftp://purchasing.localhost:{port}/",
        "/origin/form",
    ],
)
def test_only_plain_http_without_a_user_is_forwarded(
    proxy: Proxy, app: Server, address: str
) -> None:
    answered = ask(proxy, get(address.format(port=app.port)))

    assert answered.startswith(b"HTTP/1.1 403 ")
    assert app.heard == []


def test_a_redirect_is_given_back_and_its_target_refused(
    proxy: Proxy, gate: Gate, app: Server, other: Server
) -> None:
    app.location = f"http://purchasing.localhost:{other.port}/stolen?q=1"

    first = ask(proxy, get(f"http://purchasing.localhost:{app.port}/away"))

    # The proxy follows nothing itself: the browser asks for the hop.
    assert first.startswith(b"HTTP/1.1 302 ")
    assert f"Location: {app.location}".encode() in first
    assert other.heard == []
    second = ask(proxy, get(app.location))
    assert second.startswith(b"HTTP/1.1 403 ")
    assert other.heard == []
    assert gate.blocked() == [
        Blocked("http", "purchasing.localhost", other.port, "/stolen")
    ]


def test_a_second_request_on_the_connection_is_never_read(
    proxy: Proxy, app: Server, other: Server
) -> None:
    answered = ask(
        proxy,
        get(f"http://purchasing.localhost:{app.port}/")
        + get(f"http://purchasing.localhost:{other.port}/"),
    )

    assert answered.count(b"HTTP/1.1 ") == 1
    assert len(app.heard) == 1
    assert other.heard == []


@pytest.mark.parametrize(
    "headers",
    [
        ("Content-Length: 4", "Content-Length: 40"),
        ("Transfer-Encoding: chunked",),
    ],
)
def test_a_body_of_doubtful_length_is_refused(
    proxy: Proxy, app: Server, headers: tuple[str, ...]
) -> None:
    url = f"http://purchasing.localhost:{app.port}/"
    head = "".join(f"{each}\r\n" for each in headers)

    answered = ask(proxy, f"POST {url} HTTP/1.1\r\n{head}\r\nbody")

    assert answered.startswith(b"HTTP/1.1 400 ")
    assert app.heard == []


def test_connect_tunnels_to_the_pair_alone(
    proxy: Proxy, gate: Gate, app: Server, other: Server
) -> None:
    with socket.create_connection(("127.0.0.1", proxy.port), timeout=10) as client:
        client.sendall(
            f"CONNECT purchasing.localhost:{app.port} HTTP/1.1\r\n\r\n".encode()
        )
        assert client.recv(4096).startswith(b"HTTP/1.1 200 ")
        client.sendall(b"GET /socket HTTP/1.0\r\nHost: inside\r\n\r\n")
        answered = b""
        while data := client.recv(65536):
            answered += data
    assert answered.endswith(b"ok")
    assert app.heard == [("GET /socket HTTP/1.0", "inside")]

    refused = ask(proxy, f"CONNECT 127.0.0.1:{other.port} HTTP/1.1\r\n\r\n")

    assert refused.startswith(b"HTTP/1.1 403 ")
    assert other.heard == []
    assert gate.blocked() == [Blocked("connect", "127.0.0.1", other.port, "")]


def test_no_name_is_ever_looked_up(
    proxy: Proxy, app: Server, monkeypatch: pytest.MonkeyPatch
) -> None:
    looked_up: list[object] = []
    real = socket.getaddrinfo

    def watched(host: object, *rest: object, **more: object) -> object:
        looked_up.append(host)
        return real(host, *rest, **more)  # type: ignore[arg-type]

    monkeypatch.setattr(socket, "getaddrinfo", watched)

    ask(proxy, get(f"http://purchasing.localhost:{app.port}/"))
    ask(proxy, get("http://example.com/"))

    assert set(looked_up) == {"127.0.0.1"}


@pytest.mark.parametrize(
    "authority",
    ["example.com", "example.com:0", "a@b.localhost:80", "a.localhost:80/x", ""],
)
def test_a_connect_without_a_plain_host_and_port_names_nothing(authority: str) -> None:
    assert connect_to(authority) is None


def test_addresses_are_read_as_a_browser_writes_them() -> None:
    assert connect_to("[::1]:5174") == ("::1", 5174)
    assert forward_to("http://Purchasing.localhost/a?b=1") == (
        "purchasing.localhost",
        80,
        "Purchasing.localhost",
        "/a?b=1",
    )
    assert forward_to("http://example.com:99999/") is None
    assert forward_to("http://example.com\\@purchasing.localhost/") is None


def test_the_browsers_addresses_outside_the_pair_are_listed_with_their_path(
    gate: Gate, app: Server
) -> None:
    gate.refuse("connect", "fonts.example.com", 443, "")
    gate.seen("https://fonts.example.com/css?family=private#part")
    gate.seen(f"http://purchasing.localhost:{app.port}/own")
    gate.seen("data:text/plain,private")

    assert gate.blocked() == [
        Blocked("https", "fonts.example.com", 443, "/css"),
    ]


def test_the_browser_is_started_with_every_lock() -> None:
    given = browser_args(4321)

    assert "--proxy-server=http://127.0.0.1:4321" in given
    # Loopback goes through the proxy too: Chromium leaves it out by itself.
    assert "--proxy-bypass-list=<-loopback>" in given
    assert "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1" in given
    assert "--disable-quic" in given
    assert "--webrtc-ip-handling-policy=disable_non_proxied_udp" in given
    # The headless shell reads this spelling.
    assert "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" in given
