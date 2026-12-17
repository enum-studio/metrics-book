"""Single-attempt sync upserts and declared connection actions. No grants issued.

Only reviewed adapters or deployed connection operations bind a sender.
Each call resolves and vets all
addresses, then dials one numeric address with the original TLS identity. The
caller (dlt) owns retries and must consume authorization before calling send.
Results contain counts and closed failure codes, never peer text or exceptions.
"""

import asyncio
import ipaddress
import socket
import ssl
import threading
import time
import zlib
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Literal
from urllib.parse import quote, urlsplit

import certifi
import h11

from metrics_book.project.connection_operations import (
    ConnectionOperation,
    load_connection_operation,
)
from metrics_book.project.notification_operations import (
    NOTIFICATION_OPERATIONS,
    NotificationOperation,
)
from metrics_book.project.sync_adapters import ADAPTERS, AdapterDescriptor
from metrics_book.project.syncs import public_origin

Reason = Literal[
    "ok",
    "invalid",
    "address",
    "network",
    "timeout",
    "too_large",
    "redirect",
    "http",
    "callback",
]


@dataclass(frozen=True)
class SendResult:
    reason: Reason
    status: int | None
    request_bytes: int
    response_bytes: int
    elapsed_ms: int


# Exact API vet() policy, tested against the same corpus. is_global differs
# across Python releases and admits IPv6 ranges outside the API's allowlist.
_REFUSED_V4 = tuple(
    map(
        ipaddress.IPv4Network,
        (
            "0.0.0.0/8",
            "10.0.0.0/8",
            "100.64.0.0/10",
            "127.0.0.0/8",
            "169.254.0.0/16",
            "172.16.0.0/12",
            "192.0.0.0/24",
            "192.0.2.0/24",
            "192.88.99.0/24",
            "192.168.0.0/16",
            "198.18.0.0/15",
            "198.51.100.0/24",
            "203.0.113.0/24",
            "224.0.0.0/4",
            "240.0.0.0/4",
        ),
    )
)
_REFUSED_V6 = tuple(
    map(
        ipaddress.IPv6Network,
        (
            "2001::/23",
            "2001:db8::/32",
            "2002::/16",
            "3fff::/20",
        ),
    )
)
_UNICAST = ipaddress.IPv6Network("2000::/3")
_NAT64 = ipaddress.IPv6Network("64:ff9b::/96")


def is_public_address(text: str) -> bool:
    try:
        address = ipaddress.ip_address(text)
    except ValueError:
        return False
    if "%" in text:
        return False
    if isinstance(address, ipaddress.IPv6Address):
        if address in _NAT64:
            address = ipaddress.IPv4Address(int(address) & 0xFFFFFFFF)
        else:
            return address in _UNICAST and not any(
                address in network for network in _REFUSED_V6
            )
    return not any(address in network for network in _REFUSED_V4)


async def _thread_call[T](call: Callable[[], T], failure: Reason) -> T:
    # Daemon work cannot delay asyncio.run shutdown after the shared deadline.
    # DNS holds only a hostname; acknowledgement holds only a bounded response.
    loop = asyncio.get_running_loop()
    result: asyncio.Future[T] = loop.create_future()

    def finish(value: tuple[T, ...]) -> None:
        if not result.done():
            if value:
                result.set_result(value[0])
            else:
                result.set_exception(_RefusedError(failure))

    def run() -> None:
        value: tuple[T, ...] = ()
        try:
            value = (call(),)
        except BaseException:
            # Even a callback's BaseException must not reach threading's
            # traceback logger with reflected credentials or row values.
            value = ()
        try:
            loop.call_soon_threadsafe(finish, value)
        except RuntimeError:
            # The deadline already closed this request's event loop.
            return

    threading.Thread(target=run, daemon=True).start()
    return await result


async def _resolve(host: str) -> list[str]:
    def lookup() -> list[str]:
        records = socket.getaddrinfo(
            host, 443, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP
        )
        return [str(record[4][0]) for record in records]

    return await _thread_call(lookup, "network")


def _tls_context() -> ssl.SSLContext:
    # Do not inherit a proxy, client identity or environment-selected CA file.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=certifi.where())
    context.set_alpn_protocols(["http/1.1"])
    return context


async def _connect(
    address: str, host: str
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    # asyncio recognizes numeric hosts, so no second DNS lookup can rebind it.
    return await asyncio.open_connection(
        address,
        443,
        ssl=_tls_context(),
        server_hostname=host,
    )


def _header_value(value: str, limit: int) -> bool:
    return (
        bool(value) and len(value) <= limit and all(32 <= ord(c) <= 126 for c in value)
    )


class _RefusedError(Exception):
    def __init__(self, reason: Reason) -> None:
        self.reason = reason


class SyncSender:
    """Bind a reviewed descriptor and exact origin; rows supply only key/body.

    No production dial, DNS, CA, headers, method or path overrides exist. Test
    seams are private module functions, confined by sync-sender-test-seams.
    Acknowledgement sees only a bounded successful body; its failures become a
    fixed callback result. Acknowledgement must be a pure response validator:
    a timed-out daemon may finish later, so it must never checkpoint or send.
    No exception text, response headers or body survives
    in the result, including reflected/encoded destination credentials.
    """

    def __init__(
        self,
        descriptor: AdapterDescriptor | ConnectionOperation | NotificationOperation,
        origin: str,
    ) -> None:
        if isinstance(descriptor, ConnectionOperation):
            declared = load_connection_operation(
                descriptor.root, descriptor.connection, descriptor.operation
            )
            admitted = descriptor == declared and origin == declared.origin
        elif isinstance(descriptor, NotificationOperation):
            admitted = (
                descriptor in NOTIFICATION_OPERATIONS and origin == descriptor.origin
            )
        else:
            admitted = descriptor in ADAPTERS
        if not admitted or not public_origin(origin):
            raise ValueError("sync sender configuration refused")
        host = urlsplit(origin).hostname
        if host is None:
            raise ValueError("sync sender configuration refused")
        self._descriptor = descriptor
        self._host = host

    async def send(
        self,
        key: str,
        body: bytes,
        credential: str,
        *,
        acknowledge: Callable[[bytes], None] | None = None,
        fields: dict[str, object] | None = None,
        secrets: Mapping[str, str] | None = None,
        send_id: str = "",
    ) -> SendResult:
        started = time.monotonic()
        status: int | None = None
        received = 0
        writer: asyncio.StreamWriter | None = None
        reason: Reason = "ok"
        try:
            async with asyncio.timeout(5):
                if len(body) > 32768:
                    raise _RefusedError("too_large")
                if not isinstance(self._descriptor, ConnectionOperation) and (
                    key in ("", ".", "..")
                    or len(key.encode()) > 8192
                    or fields is not None
                    or secrets is not None
                ):
                    raise _RefusedError("invalid")
                if secrets is None:
                    if not _header_value(credential, 8192):
                        raise _RefusedError("invalid")
                    authentication = [(self._descriptor.auth_header, credential)]
                if isinstance(self._descriptor, ConnectionOperation):
                    try:
                        if secrets is None:
                            target = self._descriptor.target(fields or {})
                        else:
                            target, authentication = self._descriptor.request(
                                secrets,
                                body,
                                fields=fields or {},
                                send_id=send_id,
                                timestamp=int(time.time()),
                            )
                    except (ValueError, KeyError):
                        raise _RefusedError("invalid") from None
                    # A secret may expand to base64 beyond its own bound.
                    if not all(
                        _header_value(value, 16384) for _, value in authentication
                    ):
                        raise _RefusedError("invalid")
                else:
                    target = (
                        self._descriptor.path
                        if isinstance(self._descriptor, NotificationOperation)
                        else self._descriptor.path.replace("{key}", quote(key, safe=""))
                    )
                # A DELETE without a body is framed without one.
                framing = [
                    (
                        "Content-Type",
                        self._descriptor.content_type
                        if isinstance(self._descriptor, NotificationOperation)
                        else "application/json",
                    ),
                    ("Content-Length", str(len(body))),
                ]
                if not body and self._descriptor.method == "DELETE":
                    framing = []
                addresses = await _resolve(self._host)
                if not addresses or not all(map(is_public_address, addresses)):
                    raise _RefusedError("address")
                reader, writer = await _connect(addresses[0], self._host)
                connection = h11.Connection(h11.CLIENT)
                request = h11.Request(
                    method=self._descriptor.method,
                    target=target,
                    headers=[
                        ("Host", self._host),
                        *authentication,
                        *framing,
                        ("Connection", "close"),
                        ("Accept-Encoding", "gzip, deflate"),
                    ],
                )
                # Yield between upload chunks so backpressure remains under the
                # same deadline as DNS, TLS and response consumption.
                for outgoing in (
                    request,
                    *(
                        h11.Data(data=body[offset : offset + 4096])
                        for offset in range(0, len(body), 4096)
                    ),
                    h11.EndOfMessage(),
                ):
                    wire = connection.send(outgoing)
                    if wire is not None:
                        writer.write(wire)
                    await writer.drain()
                decoded = bytearray()
                decoder: zlib._Decompress | None = None
                encoded = 0
                while True:
                    event = connection.next_event()
                    if event is h11.NEED_DATA:
                        connection.receive_data(await reader.read(8192))
                    elif isinstance(event, h11.InformationalResponse):
                        if event.status_code == 101:
                            raise _RefusedError("invalid")
                    elif isinstance(event, h11.Response):
                        status = event.status_code
                        if 300 <= status < 400:
                            raise _RefusedError("redirect")
                        encodings = [
                            value.lower()
                            for name, value in event.headers
                            if name == b"content-encoding"
                        ]
                        if encodings:
                            if encodings not in ([b"gzip"], [b"deflate"]):
                                raise _RefusedError("invalid")
                            decoder = zlib.decompressobj(
                                31 if encodings == [b"gzip"] else 15
                            )
                    elif isinstance(event, h11.Data):
                        encoded += len(event.data)
                        if encoded > 131072:
                            raise _RefusedError("too_large")
                        chunk = (
                            bytes(event.data)
                            if decoder is None
                            else decoder.decompress(event.data, 65537 - received)
                        )
                        if received + len(chunk) > 65536:
                            raise _RefusedError("too_large")
                        decoded.extend(chunk)
                        received += len(chunk)
                        if decoder is not None and (
                            decoder.unconsumed_tail or decoder.unused_data
                        ):
                            raise _RefusedError("invalid")
                    elif isinstance(event, h11.EndOfMessage):
                        if decoder is not None and not decoder.eof:
                            raise _RefusedError("invalid")
                        break
                    else:
                        raise _RefusedError("network")
                if status is None or not 200 <= status < 300:
                    raise _RefusedError("http")
                if acknowledge is not None:
                    await _thread_call(lambda: acknowledge(bytes(decoded)), "callback")
        except _RefusedError as error:
            reason = error.reason
        except TimeoutError:
            reason = "timeout"
        except (OSError, ssl.SSLError, h11.ProtocolError, zlib.error, ValueError):
            # TLS, DNS and protocol errors can contain peer-controlled text.
            reason = "network"
        finally:
            if writer is not None:
                # abort has no TLS shutdown wait which could extend the deadline.
                writer.transport.abort()
        return SendResult(
            reason,
            status,
            len(body),
            received,
            int((time.monotonic() - started) * 1000),
        )
