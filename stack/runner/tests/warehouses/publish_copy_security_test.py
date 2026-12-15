import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path
from types import FrameType

import pytest

from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import (
    copy_refusal,
    parse_copy_answer,
    run_publish_copy,
)
from metrics_book_runner.warehouses.publish_copy import hash_file


def test_the_digest_is_of_the_bytes_written_when_the_source_changes_meanwhile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    size = 3 * 1024 * 1024 + 7
    source, target = tmp_path / "source", tmp_path / "target"
    source.write_bytes(os.urandom(size))
    write = os.write
    # A disk may take less than it is given.
    monkeypatch.setattr(os, "write", lambda fd, data: write(fd, data[:300_000]))
    with source.open("r+b") as changing, target.open("wb") as output:
        digest = hash_file(
            changing.fileno(),
            size,
            output=output.fileno(),
            on_chunk=lambda: os.pwrite(changing.fileno(), os.urandom(size), 0) and None,
        )
    copied = target.read_bytes()
    assert len(copied) == size
    assert digest == hashlib.sha256(copied).hexdigest()


def test_copy_without_a_fingerprint_preserves_bytes(tmp_path: Path) -> None:
    source, target = tmp_path / "source", tmp_path / "target"
    content = b"served but not synced" * 100000
    source.write_bytes(content)
    with source.open("rb") as reader, target.open("wb") as writer:
        assert (
            hash_file(
                reader.fileno(), len(content), output=writer.fileno(), fingerprint=False
            )
            == ""
        )
    assert target.read_bytes() == content


@pytest.mark.parametrize(
    "answer",
    [None, [], "files", 1, True, {}]
    + [
        dict(code="export_changed", field="file", value=1) | {key: value}
        for key, values in (
            ("code", (None, 1, [], {})),
            ("field", (None, 1, [], {})),
            ("value", (None, "1", 1.0, True, [], {})),
        )
        for value in values
    ]
    + [{"code": "export_changed"}, {"code": "export_changed", "field": "file"}]
    + [{"files": value} for value in (None, [], "files", 1, True, {}, {"extra": {}})]
    + [
        {"files": {name: {"size": 12, "sha256": "a" * 64} for name in names}}
        for names in (("extra",), ("fct_orders", "extra"))
    ]
    + [
        {"files": {"fct_orders": value}}
        for value in (None, [], 1, {}, {"size": 1}, {"sha256": "a" * 64})
    ]
    + [
        {"files": {"fct_orders": {"size": 12, "sha256": "a" * 64} | {key: value}}}
        for key, values in (
            ("size", (-1, True, None, "12", 12.0)),
            ("sha256", (None, 1, "a" * 63, "a" * 65, "A" * 64, "g" * 64)),
            ("extra", (1,)),
        )
        for value in values
    ],
)
def test_bad_copy_answer_refuses_cleanly(answer: object) -> None:
    with pytest.raises(WarehouseError) as caught:
        parse_copy_answer(json.dumps(answer).encode(), 0, ("fct_orders",))
    refused = json.loads(str(caught.value))
    assert (refused["code"], refused["field"]) == ("export_copy_failed", "copy_answer")
    assert refused["rule"] and refused["suggestion"]


def test_copy_answer_preserves_files_and_refusals() -> None:
    files = {"fct_orders": {"sha256": "a" * 64, "size": 12}}
    assert (
        parse_copy_answer(json.dumps({"files": files}).encode(), 0, ("fct_orders",))
        == files
    )
    answer = dict(code="export_changed", field="file.mode", value=0o600)
    answer["rule_key"] = "export_mode"
    with pytest.raises(WarehouseError) as caught:
        parse_copy_answer(json.dumps(answer).encode(), 0, ("fct_orders",))
    assert str(caught.value) == str(copy_refusal(**answer))


def lake_file(
    root: Path, mart: str = "fct_orders", name: str = "0.parquet"
) -> tuple[Path, dict[str, object]]:
    """One file below root and the copy request item that names it."""
    path = root / mart / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"published bytes")
    item: dict[str, object] = dict(
        mart=mart, file=name, path=[mart, name], size=path.stat().st_size, hash=True
    )
    return path, item


def copy(
    root: Path,
    items: list[dict[str, object]],
    staged: Path | None,
    owner: int | None = None,
) -> object:
    """run_publish_copy over items, walked from root, copied into staged or hashed
    in place when staged is None."""
    parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    target = None if staged is None else os.open(staged, os.O_RDONLY | os.O_DIRECTORY)
    try:
        return run_publish_copy(
            dict(
                mode="hash" if staged is None else "copy",
                root=parent,
                staged=target,
                files=items,
                owner=os.getuid() if owner is None else owner,
                max_bytes=1024,
                margin_bytes=0,
            )
        )
    finally:
        os.close(parent)
        if target is not None:
            os.close(target)


@pytest.mark.parametrize("mode", [0o600, 0o644])
def test_republish_mode_refusal_names_the_required_mode(
    tmp_path: Path, mode: int
) -> None:
    path, item = lake_file(tmp_path)
    path.chmod(mode)
    with pytest.raises(WarehouseError) as caught:
        copy(tmp_path, [item], None)
    refusal = json.loads(str(caught.value))
    assert refusal["code"] == "export_changed"
    assert refusal["field"] == "fct_orders/0.parquet.mode"
    assert refusal["value"] == mode
    assert refusal["rule"] == "A published file a sync reads must have mode 0640."
    assert refusal["suggestion"] == "Build a new run and publish it."


@pytest.mark.parametrize(
    "path",
    [
        ["/etc", "passwd"],
        ["..", "fct_orders", "0.parquet"],
        ["fct_orders", "..", "fct_orders", "0.parquet"],
        ["", "0.parquet"],
        [".", "fct_orders", "0.parquet"],
        ["fct_orders/0.parquet"],
        ["fct_orders", "0.parquet\x00"],
        [],
        [1, "0.parquet"],
    ],
)
def test_copy_child_refuses_an_absolute_or_dotted_lake_path(
    tmp_path: Path, path: list[object]
) -> None:
    lake, staged = tmp_path / "lake", tmp_path / "staged"
    _, item = lake_file(lake)
    (staged / "fct_orders").mkdir(parents=True)
    with pytest.raises(WarehouseError) as caught:
        copy(lake, [item | {"path": path}], staged)
    refusal = json.loads(str(caught.value))
    assert refusal["code"] == "export_changed"
    assert refusal["rule"] == (
        "A lake path is folders and a file name, never absolute, `..` or empty."
    )
    assert not any((staged / "fct_orders").iterdir())


@pytest.mark.parametrize("planted", ["folder_link", "file_link", "fifo", "hardlink"])
def test_copy_child_refuses_a_planted_link_or_fifo_in_the_lake(
    tmp_path: Path, planted: str
) -> None:
    lake, staged, outside = tmp_path / "lake", tmp_path / "staged", tmp_path / "x"
    path, item = lake_file(lake)
    (staged / "fct_orders").mkdir(parents=True)
    outside.mkdir()
    (outside / "0.parquet").write_bytes(path.read_bytes())
    if planted == "folder_link":
        path.unlink()
        path.parent.rmdir()
        path.parent.symlink_to(outside, target_is_directory=True)
    elif planted == "file_link":
        path.unlink()
        path.symlink_to(outside / "0.parquet")
    elif planted == "fifo":
        path.unlink()
        os.mkfifo(path)
        item["size"] = 0
    else:
        os.link(path, outside / "linked.parquet")
    with pytest.raises(WarehouseError) as caught:
        copy(lake, [item], staged)
    assert json.loads(str(caught.value))["code"] == "export_changed"
    assert not any((staged / "fct_orders").iterdir())


def test_copy_child_refuses_a_size_the_catalog_does_not_record(
    tmp_path: Path,
) -> None:
    lake, staged = tmp_path / "lake", tmp_path / "staged"
    _, item = lake_file(lake)
    (staged / "fct_orders").mkdir(parents=True)
    with pytest.raises(WarehouseError) as caught:
        copy(lake, [item | {"size": int(item["size"]) - 1}], staged)  # type: ignore[call-overload]
    refusal = json.loads(str(caught.value))
    assert (refusal["code"], refusal["field"]) == (
        "export_changed",
        "fct_orders/0.parquet.size",
    )
    assert not any((staged / "fct_orders").iterdir())


def test_copy_child_refuses_a_file_another_uid_owns(tmp_path: Path) -> None:
    """The child expects the step's uid. A file owned by anyone else, here by the
    running user while the child expects another, is refused with no root needed."""
    lake, staged = tmp_path / "lake", tmp_path / "staged"
    _, item = lake_file(lake)
    (staged / "fct_orders").mkdir(parents=True)
    with pytest.raises(WarehouseError) as caught:
        copy(lake, [item], staged, owner=os.getuid() + 1)
    refusal = json.loads(str(caught.value))
    assert (refusal["code"], refusal["field"]) == (
        "export_changed",
        "fct_orders/0.parquet.uid",
    )


def test_copy_child_copies_a_good_lake_file(tmp_path: Path) -> None:
    lake, staged = tmp_path / "lake", tmp_path / "staged"
    path, item = lake_file(lake)
    (staged / "fct_orders").mkdir(parents=True)
    answer = copy(lake, [item], staged)
    copied = staged / "fct_orders" / "0.parquet"
    assert copied.read_bytes() == path.read_bytes()
    assert copied.stat().st_nlink == 1 and copied.stat().st_ino != path.stat().st_ino
    assert answer == {
        "fct_orders/0.parquet": {
            "size": path.stat().st_size,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        }
    }


@pytest.mark.parametrize(
    "rule_key,rule",
    [
        ("export_mode", "A published file a sync reads must have mode 0640."),
        ("export_uid", "A published file a sync reads must be owned by the worker."),
    ],
)
def test_copy_rule_does_not_depend_on_the_field(rule_key: str, rule: str) -> None:
    error = copy_refusal("export_changed", "file", 1000, rule_key=rule_key)
    refusal = json.loads(str(error))
    assert refusal["code"] == "export_changed"
    assert (refusal["field"], refusal["value"]) == ("file", 1000)
    assert refusal["rule"] == rule


@pytest.mark.parametrize(
    "code,rule_key",
    [
        ("export_changed", key)
        for key in (
            "unknown",
            [],
            {},
            ["export_mode"],
            {"rule": "export_uid"},
            "",
            "export_bounds",
            "copy_names",
            "copy_unhashed",
            "copy_files",
        )
    ]
    + [("export_bounds", key) for key in ("export_mode", "export_uid")],
)
def test_bad_copy_rule_refuses_cleanly(code: str, rule_key: object) -> None:
    error = copy_refusal(code, "file", 1000, rule_key=rule_key)
    refused = json.loads(str(error))
    assert (refused["code"], refused["field"]) == ("export_copy_failed", "copy_rule")
    assert refused["rule"] and refused["suggestion"]


@pytest.mark.parametrize("code", ["copy_names", "copy_unhashed", "copy_files"])
def test_copy_answer_refuses_request_check_codes(code: str) -> None:
    answer = dict(code=code, field=code, value=0)
    with pytest.raises(WarehouseError) as caught:
        parse_copy_answer(json.dumps(answer).encode(), 1, ("fct_orders",))
    refused = json.loads(str(caught.value))
    assert (refused["code"], refused["field"]) == ("export_copy_failed", "copy_rule")
    assert refused["value"] == 0
    assert refused["rule"] == "Every served mart must be copied and flushed to disk."
    assert refused["suggestion"] == "Check the marts volume, then publish again."


GOOD_ITEM: dict[str, object] = dict(
    mart="fct_orders",
    file="0.parquet",
    path=["fct_orders", "0.parquet"],
    size=1,
    hash=True,
)


@pytest.mark.parametrize(
    "files",
    [None, 1, "fct_orders", {}, [1], [None], ("mart", None)]
    + [[{k: v for k, v in GOOD_ITEM.items() if k != key}] for key in GOOD_ITEM]
    + [[GOOD_ITEM | {"extra": 1}]]
    + [
        [GOOD_ITEM | {key: value}]
        for key, values in (
            ("mart", (None, 1, [])),
            ("file", (None, 1, [])),
            ("path", (None, "fct_orders/0.parquet", {})),
            ("size", (None, "1", 1.0, True)),
            ("hash", (None, 1, "true")),
        )
        for value in values
    ],
)
def test_bad_copy_files_refuse_cleanly(tmp_path: Path, files: object) -> None:
    request: dict[str, object] = dict(
        mode="copy", staged=None, files=files, owner=0, max_bytes=1024, margin_bytes=0
    )
    started = []

    def observe(frame: FrameType, event: str, argument: object) -> None:
        if event == "call" and frame.f_code is subprocess.Popen.__init__.__code__:
            started.append(frame.f_code)

    parent = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    previous = sys.getprofile()
    try:
        request["root"] = parent
        sys.setprofile(observe)
        with pytest.raises(WarehouseError) as caught:
            run_publish_copy(request)
    finally:
        sys.setprofile(previous)
        os.close(parent)
        assert not started
    refused = json.loads(str(caught.value))
    assert refused["code"] == refused["field"] == "copy_files"
    assert refused["value"] == 0 and type(refused["value"]) is int
    assert refused["rule"] == (
        "The copy request files must be a list of {mart, file, path, size, hash}."
    )
    assert refused["suggestion"] == (
        "Pass each file as a mart, a file name, path segments, a size and a hash flag."
    )
