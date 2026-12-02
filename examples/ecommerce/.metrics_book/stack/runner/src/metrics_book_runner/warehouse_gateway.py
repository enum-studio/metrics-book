"""The secret-free CONNECT boundary for the closed query sidecar."""

import asyncio
import ipaddress
import json
import re
import socket
import sys
from collections.abc import Awaitable, Callable
from pathlib import Path

HOST = re.compile(r"[a-z0-9](?:[a-z0-9._-]{0,251}[a-z0-9])?", re.ASCII)
IDLE_SECONDS = 600
HEAD_SECONDS = 10
MAX_CONNECTIONS = 16
BUFFER = 8192
BLOCKED = tuple(
    map(
        ipaddress.ip_network,
        ("::/96", "::ffff:0:0/96", "::ffff:0:0:0/96", "64:ff9b::/96", "fec0::/10"),
    )
)
Streams = tuple[asyncio.StreamReader, asyncio.StreamWriter]


async def resolve(host: str) -> list[tuple[int, str]]:
    answers = await asyncio.get_running_loop().getaddrinfo(
        host, 443, type=socket.SOCK_STREAM
    )
    return [(answer[0], str(answer[4][0])) for answer in answers]


async def dial(address: str, family: int) -> Streams:
    return await asyncio.open_connection(address, 443, family=family, limit=BUFFER)


def tune(writer: asyncio.StreamWriter) -> None:
    connection = writer.get_extra_info("socket")
    for option in (socket.SO_SNDBUF, socket.SO_RCVBUF):
        connection.setsockopt(socket.SOL_SOCKET, option, 128 * 1024)
    writer.transport.set_write_buffer_limits(high=BUFFER, low=BUFFER // 2)


async def pipe(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    deadline: asyncio.Timeout,
    counts: list[int],
    direction: int,
) -> None:
    while data := await reader.read(BUFFER):
        counts[direction] += len(data)
        writer.write(data)
        await writer.drain()
        deadline.reschedule(asyncio.get_running_loop().time() + IDLE_SECONDS)
    if writer.can_write_eof():
        writer.write_eof()


class Gateway:
    def __init__(
        self,
        path: Path,
        *,
        resolver: Callable[[str], Awaitable[list[tuple[int, str]]]] = resolve,
        dialer: Callable[[str, int], Awaitable[Streams]] = dial,
    ) -> None:
        if not path.is_file():
            raise ValueError(
                "allowlist_missing: run prepare_serving before the gateway"
            )
        self.path, self.resolver, self.dialer = path, resolver, dialer
        self.active = 0
        self.hosts()

    def hosts(self) -> set[str]:
        try:
            value = json.loads(self.path.read_text())
        except (OSError, ValueError, RecursionError):
            return set()
        if not isinstance(value, list) or not all(isinstance(h, str) for h in value):
            return set()
        return {host.lower().rstrip(".") for host in value}

    async def handle(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        host, allowed, counts, reason = "-", False, [0, 0], "capacity"
        upstream = None
        empty = False
        self.active += 1
        try:
            tune(writer)
            if self.active > MAX_CONNECTIONS:
                raise ValueError(reason)
            reason = "head"
            async with asyncio.timeout(HEAD_SECONDS):
                try:
                    header = await reader.readuntil(b"\r\n\r\n")
                except asyncio.IncompleteReadError as error:
                    empty = not error.partial
                    if empty:
                        return
                    raise ValueError(reason) from error
            reason = "request"
            method, authority, version = (
                header.split(b"\r\n", 1)[0].decode("ascii").split()
            )
            reason = "method"
            if method != "CONNECT":
                raise ValueError(reason)
            reason = "authority"
            candidate, port = authority.rsplit(":", 1)
            candidate = candidate.lower().rstrip(".")
            if not HOST.fullmatch(candidate):
                raise ValueError(reason)
            host = candidate
            reason = "port"
            if port != "443":
                raise ValueError(reason)
            reason = "version"
            if version not in {"HTTP/1.0", "HTTP/1.1"}:
                raise ValueError(reason)
            reason = "metadata"
            if host == "metadata.google.internal":
                raise ValueError(reason)
            reason = "allowlist"
            if host not in self.hosts():
                raise ValueError(reason)
            async with asyncio.timeout(HEAD_SECONDS):
                reason = "dns"
                addresses = await self.resolver(host)
                reason = "address"
                for _, address in addresses:
                    ip = ipaddress.ip_address(address)
                    if (
                        not ip.is_global
                        or ip.is_multicast
                        or any(ip in network for network in BLOCKED)
                    ):
                        raise ValueError(reason)
                if not addresses:
                    raise ValueError(reason)
                # Dial the checked numeric address, without a second DNS lookup.
                reason = "dial"
                upstream_reader, upstream = await self.dialer(
                    addresses[0][1], addresses[0][0]
                )
            tune(upstream)
            allowed = True
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
            reason = "idle"
            async with asyncio.timeout(IDLE_SECONDS) as deadline:
                try:
                    async with asyncio.TaskGroup() as group:
                        group.create_task(pipe(reader, upstream, deadline, counts, 0))
                        group.create_task(
                            pipe(upstream_reader, writer, deadline, counts, 1)
                        )
                    reason = "complete"
                except* OSError:
                    reason = "peer_reset"
        except (ValueError, OSError, TimeoutError, asyncio.LimitOverrunError):
            if not allowed:
                status = (
                    b"503 Service Unavailable"
                    if reason == "capacity"
                    else b"502 Bad Gateway"
                    if reason in {"dns", "dial"}
                    else b"403 Forbidden"
                )
                body = json.dumps(
                    {
                        "code": "warehouse_gateway_" + reason,
                        "field": "tunnel_bytes",
                        "value": 0,
                        "rule": "CONNECT to listed public hosts on port 443 only.",
                        "suggestion": "Use an approved public host on port 443.",
                    }
                ).encode()
                writer.write(
                    b"HTTP/1.1 "
                    + status
                    + b"\r\nContent-Length: "
                    + str(len(body)).encode()
                    + b"\r\n\r\n"
                    + body
                )
                await writer.drain()
        finally:
            # close() can retain megabytes after the counter drops; abort frees them.
            writer.transport.abort()
            if upstream is not None:
                upstream.transport.abort()
            self.active -= 1
            if not empty:
                print(
                    json.dumps(
                        {
                            "host": host,
                            "decision": "allowed" if allowed else "denied",
                            "reason": reason,
                            "bytes_out": counts[0],
                            "bytes_in": counts[1],
                        }
                    ),
                    flush=True,
                )


async def main() -> None:
    gateway = Gateway(Path("/data/anfra_config/outbound_hosts.json"))
    interface = socket.gethostbyname("warehouse_gateway_internal")
    async with await asyncio.start_server(
        gateway.handle, interface, 3128, limit=BUFFER
    ) as server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except ValueError as error:
        print(str(error), flush=True)
        sys.exit(1)
