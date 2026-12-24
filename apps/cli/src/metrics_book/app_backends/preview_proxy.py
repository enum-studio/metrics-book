"""The one way out of the browser that `mb apps preview` starts: an HTTP proxy on
127.0.0.1, up for one run (docs/security/threat_model.md, the app preview).

It forwards plain HTTP and CONNECT, which websockets use, to the host and port
pairs it was given, and refuses everything else. A pair's connection goes to the
literal loopback addresses given with it, so no name is ever looked up. A request
on a connection is judged alone: the proxy answers it and closes, and a tunnel
leads to the one address it was opened to. The browser follows redirects itself,
so each hop arrives here as a request of its own. Standard library only."""

import http.client
import re
import selectors
import socket
import socketserver
import threading
from collections.abc import Iterable
from contextlib import suppress
from dataclasses import dataclass
from types import TracebackType
from typing import Self
from urllib.parse import urlsplit

# Head, body and time limits of one request, and how long a quiet tunnel stays.
_BODY_BYTES = 32 * 1024 * 1024
_LINE_BYTES = 16 * 1024
_SECONDS = 30.0
_QUIET_SECONDS = 120.0
_CHUNK = 64 * 1024
# How many such reads are taken of what a client sends after its one request.
_DRAINED = 64
# What the blocked list holds at most: a page that asks for thousands of addresses
# must not fill the answer.
_BLOCKED = 100
_PATH = 200
_METHOD = re.compile(r"[A-Z]{1,20}")
_PRINTABLE = re.compile(r"[\x21-\x7e]+")
_HOST = re.compile(r"[a-z0-9._:-]{1,255}")
# Headers of one hop, which are never passed on.
_HOP = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authorization",
        "proxy-authenticate",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    }
)


@dataclass(frozen=True)
class Target:
    """A host and port the browser may reach, and where the connection goes."""

    # As a URL writes it, lower case and without the brackets of IPv6.
    host: str
    port: int
    # Literal loopback addresses, tried in order.
    addresses: tuple[str, ...]


@dataclass(frozen=True, order=True)
class Blocked:
    """What was asked for and refused. Never a query, a header or a body."""

    scheme: str
    host: str
    port: int
    path: str


class Gate:
    """What may be reached, and what was refused."""

    def __init__(self, targets: Iterable[Target]) -> None:
        self._targets = {(each.host, each.port): each for each in targets}
        self._blocked: dict[Blocked, None] = {}
        self._lock = threading.Lock()

    def target(self, host: str, port: int) -> Target | None:
        return self._targets.get((host, port))

    def refuse(self, scheme: str, host: str, port: int, path: str) -> None:
        # A host is what a page wrote, so it is held to a host's characters.
        shown = host if _HOST.fullmatch(host) else "(not a host)"
        with self._lock:
            if len(self._blocked) < _BLOCKED:
                self._blocked[Blocked(scheme, shown, port, path[:_PATH])] = None

    def seen(self, url: str) -> None:
        """Lists an address outside the pairs, as the browser says a page asked for
        it, which tells the path the proxy never sees of an https one. An address
        that names no web host reaches nothing and is not listed."""
        try:
            parts = urlsplit(url)
            port = parts.port
        except ValueError:
            return
        default = {"http": 80, "ws": 80, "https": 443, "wss": 443}.get(parts.scheme)
        if default is None or parts.hostname is None:
            return
        if self.target(parts.hostname, port or default) is None:
            self.refuse(parts.scheme, parts.hostname, port or default, parts.path)

    def blocked(self) -> list[Blocked]:
        """Each refused address once. A CONNECT, which has no scheme or path, is
        left out where the browser told the address itself."""
        with self._lock:
            found = list(self._blocked)
        told = {(each.host, each.port) for each in found if each.scheme != "connect"}
        return sorted(
            each
            for each in found
            if each.scheme != "connect" or (each.host, each.port) not in told
        )


def connect_to(authority: str) -> tuple[str, int] | None:
    """The host and port a CONNECT names, or None for anything else."""
    if not _PRINTABLE.fullmatch(authority) or any(c in authority for c in "@/?#\\"):
        return None
    try:
        parts = urlsplit(f"//{authority}")
        port = parts.port
    except ValueError:
        return None
    if parts.hostname is None or not port:
        return None
    return parts.hostname, port


def forward_to(url: str) -> tuple[str, int, str, str] | None:
    """Of a plain request's absolute address: the host, the port, the Host header
    and what to ask the server for. None for anything but http without a user."""
    if not _PRINTABLE.fullmatch(url) or "\\" in url:
        return None
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme != "http" or parts.hostname is None or "@" in parts.netloc:
        return None
    asked = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
    return parts.hostname, 80 if port is None else port, parts.netloc, asked


def _connect(target: Target) -> socket.socket:
    failure: OSError = OSError("no address")
    for address in target.addresses:
        try:
            return socket.create_connection((address, target.port), timeout=_SECONDS)
        except OSError as error:
            failure = error
    raise failure


def _relay(first: socket.socket, second: socket.socket) -> None:
    with selectors.DefaultSelector() as selector:
        selector.register(first, selectors.EVENT_READ, second)
        selector.register(second, selectors.EVENT_READ, first)
        while events := selector.select(timeout=_QUIET_SECONDS):
            for key, _ in events:
                source = key.fileobj
                assert isinstance(source, socket.socket)
                data = source.recv(_CHUNK)
                if not data:
                    return
                key.data.sendall(data)


class _Handler(socketserver.StreamRequestHandler):
    # Unbuffered, so nothing after a CONNECT's head is held back from the tunnel.
    rbufsize = 0
    timeout = _SECONDS
    server: "_Server"

    def handle(self) -> None:
        try:
            self._answer_one()
        except (OSError, ValueError, http.client.HTTPException):
            # A browser that went away, a head nobody can read, a server that
            # broke off: the connection ends and nothing else does.
            return

    def finish(self) -> None:
        """Ends the answer, then reads off what was sent beyond the one request:
        closing over unread bytes would reset the connection and could take the
        answer with it."""
        with suppress(OSError):
            self.connection.shutdown(socket.SHUT_WR)
            self.connection.settimeout(1.0)
            for _ in range(_DRAINED):
                if not self.connection.recv(_CHUNK):
                    break
        super().finish()

    def _status(self, status: str) -> None:
        self.wfile.write(
            f"HTTP/1.1 {status}\r\nContent-Length: 0\r\n"
            "Connection: close\r\n\r\n".encode()
        )

    def _answer_one(self) -> None:
        line = self.rfile.readline(_LINE_BYTES + 1)
        if not line:
            # A browser opens connections ahead of use.
            return
        words = line.decode("latin-1").rstrip("\r\n").split(" ")
        whole = len(line) <= _LINE_BYTES and len(words) == 3
        if not whole or not _METHOD.fullmatch(words[0]):
            self._status("400 Bad Request")
            return
        method, address, _ = words
        headers = http.client.parse_headers(self.rfile)
        gate = self.server.gate
        if method == "CONNECT":
            named = connect_to(address)
            if named is None:
                self._status("400 Bad Request")
                return
            target = gate.target(*named)
            if target is None:
                gate.refuse("connect", named[0], named[1], "")
                self._status("403 Forbidden")
                return
            self._tunnel(target)
            return
        found = forward_to(address)
        if found is None:
            self._refuse_address(address)
            return
        host, port, authority, asked = found
        target = gate.target(host, port)
        if target is None:
            gate.refuse("http", host, port, asked.partition("?")[0])
            self._status("403 Forbidden")
            return
        self._forward(target, method, authority, asked, headers)

    def _refuse_address(self, address: str) -> None:
        """A request that is not plain http to a host: listed where it names one."""
        self.server.gate.seen(address)
        self._status("403 Forbidden")

    def _tunnel(self, target: Target) -> None:
        try:
            upstream = _connect(target)
        except OSError:
            self._status("502 Bad Gateway")
            return
        with upstream:
            self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
            _relay(self.connection, upstream)

    def _body(self, headers: http.client.HTTPMessage) -> bytes | None:
        lengths = set(headers.get_all("content-length", []))
        # A chunked or doubled length is how one request hides another in itself.
        if headers.get("transfer-encoding") is not None or len(lengths) > 1:
            return None
        length = lengths.pop().strip() if lengths else "0"
        if not length.isdecimal() or int(length) > _BODY_BYTES:
            return None
        body = bytearray()
        while len(body) < int(length):
            data = self.rfile.read(int(length) - len(body))
            if not data:
                return None
            body += data
        return bytes(body)

    def _forward(
        self,
        target: Target,
        method: str,
        authority: str,
        asked: str,
        headers: http.client.HTTPMessage,
    ) -> None:
        body = self._body(headers)
        if body is None:
            self._status("400 Bad Request")
            return
        try:
            upstream = _connect(target)
        except OSError:
            self._status("502 Bad Gateway")
            return
        connection = http.client.HTTPConnection(target.host, target.port)
        connection.sock = upstream
        try:
            connection.putrequest(
                method, asked, skip_host=True, skip_accept_encoding=True
            )
            connection.putheader("Host", authority)
            named = {
                each.strip().lower()
                for value in headers.get_all("connection", [])
                for each in value.split(",")
            }
            for name, value in headers.items():
                if name.lower() not in _HOP | named | {"host", "content-length"}:
                    connection.putheader(name, value)
            if body or method in ("POST", "PUT", "PATCH", "DELETE"):
                connection.putheader("Content-Length", str(len(body)))
            connection.putheader("Connection", "close")
            connection.endheaders(body or None)
            self._give_back(connection.getresponse())
        finally:
            connection.close()
            upstream.close()

    def _give_back(self, response: http.client.HTTPResponse) -> None:
        # A chunked answer arrives here unchunked, so it ends with the connection.
        dropped = _HOP | ({"content-length"} if response.chunked else set())
        head = [f"HTTP/1.1 {response.status} {response.reason}"]
        head += [
            f"{name}: {value}"
            for name, value in response.headers.items()
            if name.lower() not in dropped
        ]
        head += ["Connection: close", "", ""]
        self.wfile.write("\r\n".join(head).encode("latin-1"))
        while data := response.read1(_CHUNK):
            self.wfile.write(data)


class _Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    block_on_close = False
    # A browser asks for a page's files all at once.
    request_queue_size = 128

    def __init__(self, gate: Gate) -> None:
        self.gate = gate
        super().__init__(("127.0.0.1", 0), _Handler)


class Proxy:
    """The proxy of one run: up inside the with block, on a port of its own."""

    def __init__(self, gate: Gate) -> None:
        self._gate = gate
        self._server: _Server | None = None

    @property
    def port(self) -> int:
        assert self._server is not None
        port: int = self._server.server_address[1]
        return port

    def __enter__(self) -> Self:
        server = self._server = _Server(self._gate)
        threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True
        ).start()
        return self

    def __exit__(
        self,
        kind: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        assert self._server is not None
        self._server.shutdown()
        self._server.server_close()
