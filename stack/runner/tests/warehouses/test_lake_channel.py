"""The supervisor's side of a lake step's channel under load and failure."""

import os
import socket
import struct
import time
from pathlib import Path
from typing import Any

import pytest

from metrics_book_runner.warehouses import lake_steps
from metrics_book_runner.warehouses.lake_steps import REFUSED, Server


class Stub:
    """What a Server asks of the served generation."""

    def __init__(self, descriptor: int | None, error: Exception | None = None) -> None:
        self.descriptor = descriptor
        self.error = error

    def catalog(self, limit: int) -> int | None:
        if self.error is not None:
            raise self.error
        return self.descriptor


def serve(stub: Stub, folder: Path) -> tuple[Server, socket.socket]:
    supervisor, step = socket.socketpair()
    server = Server(
        supervisor,
        stub,  # type: ignore[arg-type]
        catalog_limit=1 << 30,
        folder=folder,
        floor=0,
    )
    server.start()
    return server, step


def read_all(step: socket.socket, count: int) -> bytes:
    parts = []
    while count:
        data = step.recv(min(count, 1 << 16))
        assert data, "the channel closed before the frame ended"
        parts.append(data)
        count -= len(data)
    return b"".join(parts)


def test_a_slow_step_gets_the_whole_frame(tmp_path: Path) -> None:
    # A step under load can leave the channel unread for longer than the poll
    # that lets the server stop. A send that times out there would cut the
    # frame in half and leave the step waiting for bytes that never come.
    payload = os.urandom(8 << 20)
    catalog = tmp_path / "catalog"
    catalog.write_bytes(payload)
    descriptor = os.open(catalog, os.O_RDONLY)
    server, step = serve(Stub(descriptor), tmp_path)
    try:
        step.sendall(b'{"op": "catalog"}\n')
        time.sleep(lake_steps.POLL_SECONDS * 4)
        (size,) = struct.unpack(">Q", read_all(step, 8))
        assert size == len(payload)
        assert read_all(step, size) == payload
        assert server.failure is None and server.refusal is None
    finally:
        step.close()
        server.stop.set()
        server.join(timeout=10)


def test_a_failure_in_the_server_ends_the_channel(tmp_path: Path) -> None:
    # Whatever stops the server thread must reach the step as a refusal or the end
    # of the channel, never as silence: a step waiting on a dead supervisor would
    # hold the build lock until its timeout.
    for error in (RuntimeError("unexpected"), ValueError("a request"), OSError(5)):
        server, step = serve(Stub(None, error), tmp_path)
        try:
            step.sendall(b'{"op": "catalog"}\n')
            step.settimeout(10)
            received = b""
            while data := step.recv(64):
                received += data
            assert received in (b"", REFUSED)
            server.join(timeout=10)
            assert not server.is_alive()
            assert isinstance(server.failure, type(error))
        finally:
            step.close()
            server.stop.set()


def test_a_failure_in_the_middle_of_a_frame_closes_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The catalog is shorter than its recorded size: the step has read the size
    # and part of the data when the server fails.
    catalog = tmp_path / "catalog"
    catalog.write_bytes(b"x" * 100)
    descriptor = os.open(catalog, os.O_RDONLY)
    original: Any = os.fstat

    def lying(fd: int) -> os.stat_result:
        info = original(fd)
        if fd != descriptor:
            return info
        values = list(info)
        values[6] = 5000
        return os.stat_result(values)

    server, step = serve(Stub(descriptor), tmp_path)
    try:
        monkeypatch.setattr(lake_steps.os, "fstat", lying)
        step.sendall(b'{"op": "catalog"}\n')
        step.settimeout(10)
        (size,) = struct.unpack(">Q", read_all(step, 8))
        assert size == 5000
        received = b""
        while data := step.recv(4096):
            received += data
        assert len(received) < size + 8
        server.join(timeout=10)
        assert not server.is_alive()
    finally:
        step.close()
        server.stop.set()


def test_a_missing_served_run_advises_fresh_volumes_only_on_a_fresh_marts(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.warehouses import WarehouseRefusal

    marts = tmp_path / "marts"
    marts.mkdir()
    owner = os.getuid()

    def refusal(kept: tuple[str, ...]) -> WarehouseRefusal:
        with (
            pytest.raises(WarehouseRefusal) as refused,
            lake_steps.served_generation(marts, "served", owner, kept),
        ):
            pass
        assert refused.value.code == "publish.lake_refused"
        return refused.value

    # Fresh build and marts volumes beside an old anfra config: no run it names
    # is here, so starting empty loses nothing.
    fresh = refusal(("older", "served"))
    assert (fresh.field, fresh.value) == ("served_generation", "served")
    assert fresh.suggestion == lake_steps.FRESH_MARTS_SUGGESTION
    # A marts volume that still holds another kept run lost only the served
    # one: an empty lake would drop rows that run still has (D15).
    (marts / "older").mkdir()
    kept = refusal(("older", "served"))
    assert kept.suggestion != lake_steps.FRESH_MARTS_SUGGESTION
    assert "incident" in kept.suggestion
