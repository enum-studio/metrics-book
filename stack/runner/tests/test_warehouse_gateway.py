import asyncio
import json
import socket
from pathlib import Path

import pytest

from metrics_book_runner import warehouse_gateway as module
from metrics_book_runner.warehouse_gateway import Gateway

PUBLIC = "93.184.216.34"


async def probe(
    path: Path,
    message: str,
    addresses: tuple[str, ...],
    *,
    broken: bool = False,
    delayed: bool = False,
) -> tuple[int, list[str], list[str]]:
    dials: list[str] = []
    lookups: list[str] = []
    aborts: list[str] = []
    patch = pytest.MonkeyPatch()
    running: list[asyncio.Task[None]] = []

    def watch(writer: asyncio.StreamWriter, name: str) -> None:
        original = writer.transport.abort

        def abort() -> None:
            aborts.append(name)
            original()

        patch.setattr(writer.transport, "abort", abort)

    async def echo(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        writer.write(await reader.read(8192))
        await writer.drain()
        writer.close()

    async with await asyncio.start_server(echo, "127.0.0.1", 0) as target:

        async def resolve(host: str) -> list[tuple[int, str]]:
            lookups.append(host)
            return [
                (socket.AF_INET6 if ":" in ip else socket.AF_INET, ip)
                for ip in addresses
            ]

        async def dial(
            host: str, family: int
        ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
            dials.append(host)
            if delayed:
                await asyncio.sleep(60)
            if broken:
                raise OSError("test dial failure")
            streams = await asyncio.open_connection(*target.sockets[0].getsockname())
            watch(streams[1], "upstream")
            return streams

        gateway = Gateway(path, resolver=resolve, dialer=dial)

        async def handle(
            reader: asyncio.StreamReader, writer: asyncio.StreamWriter
        ) -> None:
            watch(writer, "client")
            task = asyncio.create_task(gateway.handle(reader, writer))
            running.append(task)
            await task

        async with await asyncio.start_server(
            handle, "127.0.0.1", 0, limit=8192
        ) as server:
            reader, writer = await asyncio.open_connection(
                *server.sockets[0].getsockname()
            )
            failed = True
            try:
                writer.write(
                    message.encode() + b"\r\nProxy-Authorization: header-marker\r\n\r\n"
                )
                await writer.drain()
                head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 1)
                status = int(head.split()[1])
                if status == 200:
                    writer.write(b"tunnel-marker")
                    await writer.drain()
                    assert await reader.readexactly(13) == b"tunnel-marker"
                failed = False
            finally:
                writer.close()
                await asyncio.wait_for(writer.wait_closed(), 1)
                if failed:
                    for task in running:
                        task.cancel()
                    await asyncio.gather(*running, return_exceptions=True)
        patch.undo()
        assert sorted(aborts) == (
            ["client", "upstream"] if status == 200 else ["client"]
        )
        return status, dials, lookups


@pytest.mark.parametrize(
    ("message", "addresses", "reason"),
    [
        ("CONNECT listed.example:443 HTTP/1.1", (PUBLIC, "10.0.0.1"), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", (PUBLIC, "169.254.169.254"), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", ("64:ff9b::a9fe:a9fe",), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", ("fec0::1",), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", ("::a9fe:a9fe",), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", ("::ffff:0:a9fe:a9fe",), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", ("::ffff:0:10.0.0.1",), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", ("224.0.0.1",), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", ("ff0e::1",), "address"),
        ("CONNECT listed.example:443 HTTP/1.1", (), "address"),
        ("CONNECT listed.example:80 HTTP/1.1", (PUBLIC,), "port"),
        ("GET listed.example:443 HTTP/1.1", (PUBLIC,), "method"),
        ("GET http://169.254.169.254/ HTTP/1.1", (PUBLIC,), "method"),
        ("CONNECT metadata.google.internal:443 HTTP/1.1", (PUBLIC,), "metadata"),
        ("CONNECT listed.example:443 HTTP/2", (PUBLIC,), "version"),
        ("CONNECT unlisted.example:443 HTTP/1.1", (PUBLIC,), "allowlist"),
    ],
)
def test_every_guard_refuses_before_dial(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    message: str,
    addresses: tuple[str, ...],
    reason: str,
) -> None:
    path = tmp_path / "hosts.json"
    path.write_text('["listed.example", "metadata.google.internal"]')
    status, dials, _ = asyncio.run(probe(path, message, addresses))
    assert status == 403 and dials == []
    log = json.loads(capsys.readouterr().out)
    assert log["reason"] == reason and log["decision"] == "denied"


def test_public_answers_are_dialled_numerically_once_and_names_are_normalized(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    path = tmp_path / "hosts.json"
    path.write_text('["MYORG-MY_ACCT.snowflakecomputing.com"]')
    status, dials, lookups = asyncio.run(
        probe(
            path, "CONNECT MyOrg-My_Acct.snowflakecomputing.com:443 HTTP/1.1", (PUBLIC,)
        )
    )
    assert status == 200 and dials == [PUBLIC]
    assert lookups == ["myorg-my_acct.snowflakecomputing.com"]
    log = capsys.readouterr().out
    assert "header-marker" not in log and "tunnel-marker" not in log
    assert json.loads(log)["bytes_out"] == 13
    assert json.loads(log)["bytes_in"] == 13
    assert "bytes" not in json.loads(log)


def test_dial_failures_are_502(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "hosts.json"
    path.write_text('["listed.example"]')
    status, dials, _ = asyncio.run(
        probe(path, "CONNECT listed.example:443 HTTP/1.1", (PUBLIC,), broken=True)
    )
    assert status == 502 and dials == [PUBLIC]
    assert json.loads(capsys.readouterr().out)["reason"] == "dial"


def test_file_reread_missing_and_deep_nesting(tmp_path: Path) -> None:
    path = tmp_path / "hosts.json"
    with pytest.raises(ValueError, match="allowlist_missing"):
        Gateway(path)
    path.write_text('["LISTED.example"]')
    gateway = Gateway(path)
    assert gateway.hosts() == {"listed.example"}
    for content in ("[]", "{", "[" * 200000, '["listed.example",1]'):
        path.write_text(content)
        assert gateway.hosts() == set()


@pytest.mark.parametrize("bound", ["head", "capacity", "empty"])
def test_heads_expire_capacity_is_small_and_health_connections_are_quiet(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    bound: str,
) -> None:
    async def check() -> None:
        path = tmp_path / "hosts.json"
        path.write_text("[]")
        gateway = Gateway(path)
        if bound == "head":
            monkeypatch.setattr(module, "HEAD_SECONDS", 0.05)
        async with await asyncio.start_server(gateway.handle, "127.0.0.1", 0) as server:
            clients = [
                await asyncio.open_connection(*server.sockets[0].getsockname())
                for _ in range(17 if bound == "capacity" else 1)
            ]
            try:
                if bound != "empty":
                    reader, writer = clients[-1]
                    if bound == "head":
                        writer.write(b"C")
                        await writer.drain()
                    assert (await asyncio.wait_for(reader.read(), 1)).startswith(
                        b"HTTP/1.1 503" if bound == "capacity" else b"HTTP/1.1 403"
                    )
                    assert gateway.active == (16 if bound == "capacity" else 0)
            finally:
                for _, writer in clients:
                    writer.close()
                    await asyncio.wait_for(writer.wait_closed(), 1)

    asyncio.run(check())
    logs = capsys.readouterr().out
    if bound == "empty":
        assert logs == ""


def test_dial_deadline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    assert module.HEAD_SECONDS == 10
    monkeypatch.setattr(module, "HEAD_SECONDS", 0.05)
    path = tmp_path / "hosts.json"
    path.write_text('["listed.example"]')
    status, dials, _ = asyncio.run(
        probe(path, "CONNECT listed.example:443 HTTP/1.1", (PUBLIC,), delayed=True)
    )
    assert status == 502 and dials == [PUBLIC]


def test_dial_and_transports_bound_buffers(monkeypatch: pytest.MonkeyPatch) -> None:
    async def check() -> None:
        original = asyncio.open_connection
        calls = []

        async def echo(
            reader: asyncio.StreamReader, writer: asyncio.StreamWriter
        ) -> None:
            await reader.read()
            writer.close()

        async with await asyncio.start_server(echo, "127.0.0.1", 0) as server:

            async def connect(
                host: str, port: int, **kwargs: object
            ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
                calls.append((host, port, kwargs))
                return await original(*server.sockets[0].getsockname())

            monkeypatch.setattr(asyncio, "open_connection", connect)
            _, writer = await module.dial(PUBLIC, socket.AF_INET)
            try:
                module.tune(writer)
                assert calls == [
                    (PUBLIC, 443, {"family": socket.AF_INET, "limit": 8192})
                ]
                assert writer.transport.get_write_buffer_limits() == (4096, 8192)
                connection = writer.get_extra_info("socket")
                for option in (socket.SO_SNDBUF, socket.SO_RCVBUF):
                    assert (
                        131072
                        <= connection.getsockopt(socket.SOL_SOCKET, option)
                        <= 262144
                    )
            finally:
                writer.transport.abort()
                await asyncio.wait_for(writer.wait_closed(), 1)

    asyncio.run(check())


def test_partial_head_is_refused(tmp_path: Path) -> None:
    async def check() -> None:
        path = tmp_path / "hosts.json"
        path.write_text("[]")
        gateway = Gateway(path)
        async with await asyncio.start_server(gateway.handle, "127.0.0.1", 0) as server:
            reader, writer = await asyncio.open_connection(
                *server.sockets[0].getsockname()
            )
            writer.write(b"CONNECT")
            writer.write_eof()
            assert (await reader.read()).startswith(b"HTTP/1.1 403")
            writer.close()
            await asyncio.wait_for(writer.wait_closed(), 1)

    asyncio.run(check())


@pytest.mark.parametrize("change", ["allowlist", "idle"])
def test_live_connections_reread_allowlist_and_expire_idle(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    change: str,
) -> None:
    assert module.IDLE_SECONDS == 600

    async def check() -> None:
        path = tmp_path / "hosts.json"
        path.write_text('["listed.example"]')

        async def resolve(host: str) -> list[tuple[int, str]]:
            return [(socket.AF_INET, PUBLIC)]

        peers = []

        async def target(
            reader: asyncio.StreamReader, writer: asyncio.StreamWriter
        ) -> None:
            peers.append(writer)
            await reader.read()
            writer.close()

        async with await asyncio.start_server(target, "127.0.0.1", 0) as upstream:

            async def dial(host: str, family: int) -> module.Streams:
                return await asyncio.open_connection(*upstream.sockets[0].getsockname())

            gateway = Gateway(path, resolver=resolve, dialer=dial)
            monkeypatch.setattr(module, "IDLE_SECONDS", 0.1)
            async with await asyncio.start_server(
                gateway.handle, "127.0.0.1", 0
            ) as server:

                async def connect() -> tuple[
                    asyncio.StreamReader, asyncio.StreamWriter, bytes
                ]:
                    reader, writer = await asyncio.open_connection(
                        *server.sockets[0].getsockname()
                    )
                    writer.write(b"CONNECT listed.example:443 HTTP/1.1\r\n\r\n")
                    await writer.drain()
                    return (
                        reader,
                        writer,
                        await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 1),
                    )

                reader, writer, head = await connect()
                second = None
                try:
                    assert b" 200 " in head
                    if change == "allowlist":
                        path.write_text("[]")
                        _, second, head = await connect()
                        assert b" 403 " in head
                    else:
                        assert await asyncio.wait_for(reader.read(), 0.5) == b""
                        assert gateway.active == 0
                finally:
                    writer.transport.abort()
                    if second is not None:
                        second.transport.abort()
                    for peer in peers:
                        peer.transport.abort()

    asyncio.run(check())
    logs = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert any(
        line["reason"] == ("allowlist" if change == "allowlist" else "idle")
        for line in logs
    )
