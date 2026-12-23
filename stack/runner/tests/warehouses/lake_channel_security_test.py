"""What the supervisor serves a lake step, and what it refuses to.

A step is uid 1000 project code. It names a served file only by position in the
publication record, and nothing else it sends is trusted: a request that is not
exactly that gets a refusal or the end of the channel, never a byte of a file."""

import json
import os
import socket
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from metrics_book_runner.warehouses import WarehouseRefusal, lake_generation
from metrics_book_runner.warehouses.changed_partitions import (
    MAX_PARTITIONS,
    Layout,
    ServedMart,
)
from metrics_book_runner.warehouses.lake_steps import (
    MAX_REQUEST_BYTES,
    REFUSED,
    Served,
    Server,
    counted_mart,
    served_generation,
)

BODY = b"parquet bytes"


@pytest.fixture
def generation(tmp_path: Path) -> Iterator[Served]:
    folder = tmp_path / "run"
    (folder / "fct_orders").mkdir(parents=True)
    (folder / "fct_orders" / "0.parquet").write_bytes(BODY)
    parent = os.open(folder, lake_generation.FOLDER_FLAGS)
    record: dict[str, Any] = {
        "files": {
            "fct_orders": [{"path": "marts/fct_orders/a.parquet", "size": len(BODY)}]
        }
    }
    try:
        yield Served(parent, record, os.getuid())
    finally:
        os.close(parent)


def conversation(served: Served, tmp_path: Path, request: bytes) -> bytes:
    """Everything the supervisor sends back for one request, until it stops."""
    supervisor, step = socket.socketpair()
    server = Server(supervisor, served, catalog_limit=1 << 20, folder=tmp_path, floor=0)
    server.start()
    try:
        step.sendall(request)
        step.settimeout(10)
        received = b""
        while True:
            try:
                data = step.recv(65536)
            except TimeoutError:
                break
            if not data:
                break
            received += data
            if received.endswith(REFUSED):
                break
        server.stop.set()
        server.join(timeout=10)
        return received
    finally:
        step.close()
        server.stop.set()


def files(*wanted: object) -> bytes:
    return json.dumps({"op": "files", "wanted": list(wanted)}).encode() + b"\n"


def test_a_listed_file_is_served_by_its_position(
    generation: Served, tmp_path: Path
) -> None:
    received = conversation(generation, tmp_path, files(["fct_orders", 0]))
    assert BODY in received and REFUSED not in received


@pytest.mark.parametrize(
    "request_bytes",
    [
        pytest.param(b'{"op": "delete"}\n', id="unknown_op"),
        pytest.param(b'{"no_op": 1}\n', id="no_op"),
        pytest.param(b"[1, 2]\n", id="not_an_object"),
        pytest.param(b"not json\n", id="malformed_json"),
        pytest.param(files(["other_mart", 0]), id="mart_not_in_the_record"),
        pytest.param(files(["fct_orders", 1]), id="index_past_the_end"),
        pytest.param(files(["fct_orders", -1]), id="negative_index"),
        pytest.param(files(["fct_orders", "0"]), id="index_is_text"),
        pytest.param(files(["fct_orders", True]), id="index_is_a_bool"),
        pytest.param(files(["fct_orders", 0.0]), id="index_is_a_float"),
        pytest.param(files(["../fct_orders", 0]), id="mart_is_a_path"),
        pytest.param(files([0, 0]), id="mart_is_a_number"),
        pytest.param(files(*([["fct_orders", 0]] * 2000)), id="too_many_files"),
        pytest.param(b'{"op": "space", "needed": -1}\n', id="negative_space"),
        pytest.param(b'{"op": "space", "needed": "1"}\n', id="text_space"),
        pytest.param(
            b"x" * (MAX_REQUEST_BYTES + 1), id="request_over_the_cap_with_no_end"
        ),
    ],
)
def test_the_supervisor_refuses_what_is_not_a_position_in_the_record(
    generation: Served, tmp_path: Path, request_bytes: bytes
) -> None:
    received = conversation(generation, tmp_path, request_bytes)
    assert BODY not in received
    assert received in (b"", REFUSED)


def test_a_file_that_is_not_the_recorded_size_is_not_served(
    generation: Served, tmp_path: Path
) -> None:
    generation.record["files"]["fct_orders"][0]["size"] = len(BODY) + 1  # type: ignore[index]
    received = conversation(generation, tmp_path, files(["fct_orders", 0]))
    assert BODY not in received


def test_a_file_another_uid_owns_is_not_served(
    generation: Served, tmp_path: Path
) -> None:
    generation.owner = os.getuid() + 1
    received = conversation(generation, tmp_path, files(["fct_orders", 0]))
    assert BODY not in received


SECRET = b"outside the generation"


@pytest.mark.parametrize("plant", ["link", "fifo", "mart_link"])
def test_a_served_file_swapped_for_a_link_or_fifo_is_never_followed(
    generation: Served, tmp_path: Path, plant: str
) -> None:
    # A step cannot write the generation, but the supervisor opens by position and
    # must not follow what it finds there: O_NOFOLLOW on the file and the mart
    # folder, a regular-file check on the descriptor, a non-blocking open.
    outside = tmp_path / "outside.parquet"
    outside.write_bytes(SECRET.ljust(len(BODY), b"\0"))
    mart = tmp_path / "run" / "fct_orders"
    served_file = mart / "0.parquet"
    if plant == "link":
        served_file.unlink()
        served_file.symlink_to(outside)
    elif plant == "fifo":
        served_file.unlink()
        os.mkfifo(served_file)
    else:
        moved = tmp_path / "moved"
        mart.rename(moved)
        mart.symlink_to(moved)
    received = conversation(generation, tmp_path, files(["fct_orders", 0]))
    assert SECRET not in received
    if plant != "mart_link":
        assert BODY not in received
    assert received in (b"", REFUSED)


def test_a_served_catalog_with_a_second_link_is_not_served(
    generation: Served, tmp_path: Path
) -> None:
    target = tmp_path / "run" / lake_generation.CATALOG_COPY
    target.write_bytes(b"catalog")
    os.link(target, tmp_path / "second-name")
    received = conversation(generation, tmp_path, b'{"op": "catalog"}\n')
    assert b"catalog" not in received


def record_file(folder: Path, document: object) -> None:
    path = folder / lake_generation.RECORD_FILE
    path.write_text(json.dumps(document))
    path.chmod(lake_generation.MARKER_MODE)


def test_an_unreadable_served_generation_never_becomes_an_empty_lake(
    tmp_path: Path,
) -> None:
    # Starting a build from an empty lake would drop every row an incremental mart
    # keeps only in the served lake (D15), so what cannot be read refuses.
    marts = tmp_path / "marts"
    for name in ("no_record", "bad_record", "no_catalog", "ok"):
        folder = marts / name
        folder.mkdir(parents=True)
    owner = os.getuid()
    (marts / "bad_record" / lake_generation.RECORD_FILE).write_text("{")
    record_file(marts / "no_catalog", {"files": {}, "snapshot": 3, "schema": {}})
    record_file(marts / "ok", {"files": {}, "snapshot": 3, "schema": {}})
    catalog = marts / "ok" / lake_generation.CATALOG_COPY
    catalog.write_bytes(b"catalog")
    catalog.chmod(0o600)
    with served_generation(marts, None, owner) as served:
        assert served.parent is None
    # A generation published before the lake has no record: nothing to restore.
    with served_generation(marts, "no_record", owner) as served:
        assert served.parent is None
    with served_generation(marts, "ok", owner) as served:
        assert served.parent is not None and served.record is not None
    for name in ("gone", "bad_record", "no_catalog"):
        with (
            pytest.raises(WarehouseRefusal) as refusal,
            served_generation(marts, name, owner),
        ):
            pass
        assert refusal.value.code == "publish.lake_refused", name


def test_the_marts_op_names_only_what_the_record_serves(
    generation: Served, tmp_path: Path
) -> None:
    received = conversation(generation, tmp_path, b'{"op": "marts"}\n')
    assert json.loads(received[8:]) == ["fct_orders"]


COUNTED: dict[str, Any] = {
    "op": "counted",
    "mart": "fct_orders",
    "columns": [["day", "DATE"]],
    "partition": [["day", "year"], ["day", "month"]],
    "sort": [["day", "ASC", "NULLS_LAST"], ['"order"', "DESC", "NULLS_LAST"]],
    "rows": [["20260101", 5], ["__NULL__", 1]],
}


def test_a_counted_mart_is_kept_as_data_of_known_kinds() -> None:
    assert counted_mart(COUNTED) == ServedMart(
        Layout(
            (("day", "DATE"),),
            (("day", "year"), ("day", "month")),
            ("day", '"order" DESC NULLS_LAST'),
        ),
        {"20260101": 5, "__NULL__": 1},
    )
    assert counted_mart({**COUNTED, "rows": None}).rows is None


@pytest.mark.parametrize(
    "change",
    [
        {"extra": 1},
        {"columns": "day"},
        {"columns": [["day"]]},
        {"columns": [["day", 1]]},
        {"partition": None},
        {"sort": [["day", "ASC"]]},
        {"rows": {"20260101": 5}},
        {"rows": [["20260101"]]},
        {"rows": [["20260101", "5"]]},
        {"rows": [["20260101", True]]},
        {"rows": [["20260101", 0]]},
        {"rows": [["20260101", -1]]},
        {"rows": [["20260101", 1.0]]},
        {"rows": [[20260101, 5]]},
        {"rows": [["ann@example.com", 5]]},
        {"rows": [["20260101", 5], ["20260101", 5]]},
        {"rows": [[str(10**9 + n), 5] for n in range(MAX_PARTITIONS + 1)]},
    ],
    ids=str,
)
def test_a_counted_mart_of_another_shape_is_refused(change: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match=r"\w"):
        counted_mart({**COUNTED, **change})


def test_only_a_step_that_was_asked_to_count_a_mart_may_answer(
    generation: Served, tmp_path: Path
) -> None:
    # A Server of prepare or maintain wants no mart.
    line = json.dumps(COUNTED).encode() + b"\n"
    assert conversation(generation, tmp_path, line) == REFUSED
    supervisor, step = socket.socketpair()
    server = Server(
        supervisor,
        generation,
        catalog_limit=1 << 20,
        folder=tmp_path,
        floor=0,
        wanted=[("fct_orders", "day", "day")],
    )
    server.start()
    try:
        step.settimeout(10)
        step.sendall(line)
        assert step.recv(8) == bytes(8)
        assert server.counted.keys() == {"fct_orders"}
        # Once: a second count of the same mart would replace the first.
        step.sendall(line)
        assert step.recv(8) == REFUSED
    finally:
        step.close()
        server.stop.set()
        server.join(timeout=10)
