"""What the supervisor takes from the uid 1000 catalog parser, and from a lake
folder a step controls. The parser's reply is data a step could shape, so every
bound here is one a hostile reply must hit."""

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from metrics_book_runner.artifacts import ArtifactError
from metrics_book_runner.warehouses import WarehouseRefusal, lake, lake_catalog

PAGE = {"key": "tables", "rows": []}


def line(message: object) -> bytes:
    return json.dumps(message).encode() + b"\n"


def take(*lines: bytes) -> dict[str, Any]:
    catalog: dict[str, Any] = {}
    pending = bytearray(b"".join(lines))
    lake_catalog.take_lines(pending, catalog, None)
    return catalog


@pytest.mark.parametrize(
    "reply",
    [
        pytest.param(b"not json\n", id="malformed"),
        pytest.param(b"[1]\n", id="not_an_object"),
        pytest.param(line({"key": "tables"}), id="page_without_rows"),
        pytest.param(line({"key": "secrets", "rows": []}), id="unknown_key"),
        pytest.param(line({"key": 1, "rows": []}), id="key_is_a_number"),
        pytest.param(line({"key": "tables", "rows": {}}), id="rows_is_an_object"),
        pytest.param(line({"key": "tables", "rows": [], "x": 1}), id="extra_member"),
        pytest.param(b'{"key": "tables", "key": "files", "rows": []}\n', id="dup_key"),
        pytest.param(b'{"key": "tables", "rows": [NaN]}\n', id="nan"),
        pytest.param(line({"done": "7"}), id="done_is_text"),
        pytest.param(line({"done": True}), id="done_is_a_bool"),
        pytest.param(line({"hello": 1}), id="unknown_message"),
        pytest.param(
            b"[" * 100_000 + b"\n", id="nesting_deep_enough_to_exhaust_the_stack"
        ),
        pytest.param(b"x" * (lake_catalog.LINE_MAX_BYTES + 1) + b"\n", id="long_line"),
    ],
)
def test_a_reply_that_is_not_a_known_message_is_refused(reply: bytes) -> None:
    with pytest.raises(WarehouseRefusal) as refusal:
        take(reply)
    assert refusal.value.code == "publish.lake_refused"


def test_the_parsers_own_error_is_a_refusal_not_a_crash() -> None:
    with pytest.raises(WarehouseRefusal) as refusal:
        take(line({"error": "not_a_catalog"}))
    assert refusal.value.code == "publish.lake_refused"


def child(code: str) -> subprocess.Popen[bytes]:
    return subprocess.Popen(
        [sys.executable, "-c", code],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    )


def spam(page: str) -> str:
    return (
        f"import sys\nwhile True:\n    sys.stdout.write({page!r})\n"
        "    sys.stdout.flush()\n"
    )


def converse(process: subprocess.Popen[bytes], tmp_path: Path, cap: int) -> None:
    source = tmp_path / "source"
    source.write_bytes(b"x" * 10)
    descriptor = os.open(source, os.O_RDONLY)
    try:
        lake_catalog.converse(process, descriptor, 10, cap)  # type: ignore[arg-type]
    finally:
        os.close(descriptor)
        process.kill()
        process.wait()


def test_a_reply_with_no_end_of_line_is_refused_at_the_line_bound(
    tmp_path: Path,
) -> None:
    process = child(
        "import sys\n"
        "while True:\n"
        "    sys.stdout.buffer.write(b'x' * 65536)\n"
        "    sys.stdout.buffer.flush()\n"
    )
    with pytest.raises(WarehouseRefusal) as refusal:
        converse(process, tmp_path, cap=1 << 30)
    assert refusal.value.code == "publish.lake_refused"


def test_a_reply_over_the_cap_is_refused(tmp_path: Path) -> None:
    page = json.dumps({"key": "files", "rows": [[1, 2, "x" * 1000]] * 100}) + "\n"
    process = child(spam(page))
    with pytest.raises(WarehouseRefusal) as refusal:
        converse(process, tmp_path, cap=1 << 20)
    assert refusal.value.code == "publish.lake_refused"


def test_the_reply_is_bounded_whatever_the_catalog_cap_allows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(lake_catalog, "REPLY_MAX_BYTES", 1 << 20)
    page = json.dumps({"key": "files", "rows": [[1, 2, "x" * 1000]] * 100}) + "\n"
    process = child(spam(page))
    with pytest.raises(WarehouseRefusal):
        converse(process, tmp_path, cap=16 << 30)


def test_a_parser_that_stops_moving_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(lake_catalog, "STALL_SECONDS", 1)
    process = child("import sys, time\nsys.stdin.buffer.read()\ntime.sleep(60)\n")
    with pytest.raises(WarehouseRefusal) as refusal:
        converse(process, tmp_path, cap=1 << 20)
    assert refusal.value.code == "publish.lake_refused"


def settings(folder: Path) -> lake.LakeSettings:
    return lake.LakeSettings(folder, 1 << 20)


def test_a_link_in_the_place_of_the_lake_folder_is_refused(tmp_path: Path) -> None:
    other = tmp_path / "other"
    other.mkdir()
    (other / lake.CATALOG_FILE).write_bytes(b"x")
    link = tmp_path / "lake"
    link.symlink_to(other)
    with (
        pytest.raises(WarehouseRefusal) as refusal,
        lake_catalog.open_folder(settings(link)),
    ):
        pass
    assert refusal.value.code == "publish.lake_refused"


@pytest.mark.parametrize("raised", (ArtifactError("own"), TimeoutError("own wait")))
def test_a_callers_own_error_passes_through_the_lake_folder(
    tmp_path: Path, raised: Exception
) -> None:
    # An OSError the caller raises comes back from directory() as its
    # ArtifactError; neither is the lake folder's refusal.
    folder = tmp_path / "lake"
    folder.mkdir()
    with (
        pytest.raises(type(raised)) as caught,
        lake_catalog.open_folder(settings(folder)),
    ):
        raise raised
    assert caught.value is raised
    assert caught.value.__context__ is None


def test_the_lake_setting_is_not_resolved_through_a_link(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    build = tmp_path / "build"
    build.mkdir()
    (build / "lake").symlink_to(marts)
    monkeypatch.setenv("LAKE_URI", f"file://{build / 'lake'}")
    monkeypatch.setenv("MARTS_URI", f"file://{marts}")
    resolved = lake.lake_settings(build / "build.duckdb")
    # The path stays as configured, so the walk that refuses links decides, and a
    # step cannot move the lake or stop the runner by planting a link.
    assert resolved.folder == build / "lake"
    with pytest.raises(WarehouseRefusal), lake_catalog.open_folder(resolved):
        pass


def test_a_catalog_with_a_second_name_is_refused(tmp_path: Path) -> None:
    folder = tmp_path / "lake"
    folder.mkdir()
    (folder / lake.CATALOG_FILE).write_bytes(b"x")
    os.link(folder / lake.CATALOG_FILE, tmp_path / "second")
    with (
        lake_catalog.open_folder(settings(folder)) as descriptor,
        pytest.raises(WarehouseRefusal) as refusal,
    ):
        lake_catalog.open_catalog(descriptor, settings(folder))
    assert refusal.value.code == "publish.lake_refused"


def test_empty_rows_cannot_exhaust_the_workers_memory() -> None:
    # Each parsed `[]` costs about twenty times its bytes on the wire, so rows are
    # counted as pages arrive, not only the bytes.
    page = line({"key": "files", "rows": [[]] * 100_000})
    catalog: dict[str, Any] = {}
    pending = bytearray()
    with pytest.raises(WarehouseRefusal) as refusal:
        for _ in range(6):
            pending.extend(page)
            lake_catalog.take_lines(pending, catalog, None)
    assert refusal.value.code == "publish.lake_refused"
    assert sum(len(rows) for rows in catalog.values()) <= (
        lake_catalog.REPLY_MAX_ROWS + 100_000
    )


def test_a_row_that_is_not_a_short_list_is_refused() -> None:
    for row in ("text", {"a": 1}, list(range(lake_catalog.ROW_MAX_WIDTH + 1))):
        with pytest.raises(WarehouseRefusal):
            take(line({"key": "files", "rows": [row]}))
