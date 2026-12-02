"""Synchronous, bounded receipts over a private inherited Unix socket."""

import json
import os
from collections.abc import Callable
from dataclasses import dataclass
from threading import Lock
from uuid import UUID

from metrics_book_runner.identity import child_receipt_pair, child_receipt_socket
from metrics_book_runner.records import Connection

RECEIPT_FD = "MB_WAREHOUSE_PIPELINE_RECEIPT_FD"
MAX_FRAME = 512


@dataclass(frozen=True)
class Submission:
    key: str
    project: str
    location: str
    query_id: str | None


def read_submissions(
    connection: Connection, engine: str, invocation: UUID
) -> list[Submission]:
    return [
        Submission(*row)
        for row in connection.execute(
            "select submission_id,project,location,query_id "
            "from public.warehouse_resource_pipeline_submissions(%s,%s)",
            (engine, invocation),
        ).fetchall()
    ]


class ReceiptClient:
    def __init__(self) -> None:
        self.socket = child_receipt_socket(int(os.environ.pop(RECEIPT_FD)))
        self.socket.set_inheritable(False)
        self.socket.settimeout(15)
        self.lock = Lock()
        self.pid = os.getpid()

    def record(
        self,
        key: str,
        project: str = "",
        location: str = "",
        query_id: str | None = None,
    ) -> None:
        if os.getpid() != self.pid:
            raise RuntimeError("warehouse_pipeline_receipt_fork")
        data = json.dumps([key, project, location, query_id]).encode() + b"\n"
        if len(data) > MAX_FRAME:
            raise RuntimeError("warehouse_pipeline_receipt_size")
        with self.lock:
            if self.socket.fileno() < 0:
                raise RuntimeError("warehouse_pipeline_receipt_closed")
            try:
                self.socket.sendall(data)
                if self.socket.recv(1) != b"1":
                    raise RuntimeError("warehouse_pipeline_receipt_refused")
            except BaseException:
                # A later caller must never consume an acknowledgment from an
                # interrupted earlier request on this inherited stream.
                self.socket.close()
                raise


class ReceiptChannel:
    def __init__(self, record: Callable[[Submission], bool]) -> None:
        self.parent, self.child = child_receipt_pair()
        self.parent.setblocking(False)
        self.record = record
        self.buffer = bytearray()

    def receive(self) -> bool:
        try:
            data = self.parent.recv(MAX_FRAME + 1)
        except BlockingIOError:
            return True
        if not data:
            if self.buffer:
                raise RuntimeError("warehouse_pipeline_receipt_incomplete")
            return False
        self.buffer.extend(data)
        if len(self.buffer) > MAX_FRAME:
            raise RuntimeError("warehouse_pipeline_receipt_size")
        if not self.buffer.endswith(b"\n"):
            return True
        values = json.loads(self.buffer)
        self.buffer.clear()
        if (
            not isinstance(values, list)
            or len(values) != 4
            or not all(type(value) is str for value in values[:3])
            or (values[3] is not None and type(values[3]) is not str)
        ):
            raise RuntimeError("warehouse_pipeline_receipt_shape")
        accepted = self.record(Submission(*values))
        try:
            self.parent.sendall(b"1" if accepted else b"0")
        except BrokenPipeError:
            return False
        if not accepted:
            raise RuntimeError("warehouse_pipeline_receipt_refused")
        return True

    def close(self) -> None:
        self.parent.close()
        self.child.close()
