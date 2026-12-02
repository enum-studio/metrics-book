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


@pytest.mark.parametrize("mode", [0o600, 0o644])
def test_republish_mode_refusal_names_the_required_mode(
    tmp_path: Path, mode: int
) -> None:
    path = tmp_path / "fct_orders.parquet"
    path.write_bytes(b"published bytes")
    path.chmod(mode)
    parent = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        with pytest.raises(WarehouseError) as caught:
            run_publish_copy(
                parent,
                None,
                dict(
                    names=["fct_orders"],
                    parent=parent,
                    staged=None,
                    max_bytes=1024,
                    margin_bytes=0,
                ),
            )
    finally:
        os.close(parent)
    refusal = json.loads(str(caught.value))
    assert refusal["code"] == "export_changed"
    assert refusal["field"] == "fct_orders.parquet.mode"
    assert refusal["value"] == mode
    assert refusal["rule"] == "A published file a sync reads must have mode 0640."
    assert refusal["suggestion"] == "Build a new run and publish it."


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
        )
    ]
    + [("export_bounds", key) for key in ("export_mode", "export_uid")],
)
def test_bad_copy_rule_refuses_cleanly(code: str, rule_key: object) -> None:
    error = copy_refusal(code, "file", 1000, rule_key=rule_key)
    refused = json.loads(str(error))
    assert (refused["code"], refused["field"]) == ("export_copy_failed", "copy_rule")
    assert refused["rule"] and refused["suggestion"]


@pytest.mark.parametrize("code", ["copy_names", "copy_unhashed"])
def test_copy_answer_refuses_request_check_codes(code: str) -> None:
    answer = dict(code=code, field=code, value=0)
    with pytest.raises(WarehouseError) as caught:
        parse_copy_answer(json.dumps(answer).encode(), 1, ("fct_orders",))
    refused = json.loads(str(caught.value))
    assert (refused["code"], refused["field"]) == ("export_copy_failed", "copy_rule")
    assert refused["value"] == 0
    assert refused["rule"] == "Every served mart must be copied and flushed to disk."
    assert refused["suggestion"] == "Check the marts volume, then publish again."


@pytest.mark.parametrize("field", ["names", "unhashed"])
@pytest.mark.parametrize("value", [None, 1, "fct_orders", {}, [1], ("mart", None)])
def test_bad_copy_names_refuse_cleanly(
    tmp_path: Path, field: str, value: object
) -> None:
    request: dict[str, object] = dict(
        names=["fct_orders"], staged=None, max_bytes=1024, margin_bytes=0
    )
    request[field] = value
    started = []

    def observe(frame: FrameType, event: str, argument: object) -> None:
        if event == "call" and frame.f_code is subprocess.Popen.__init__.__code__:
            started.append(frame.f_code)

    parent = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    previous = sys.getprofile()
    try:
        request["parent"] = parent
        sys.setprofile(observe)
        with pytest.raises(WarehouseError) as caught:
            run_publish_copy(parent, None, request)
    finally:
        sys.setprofile(previous)
        os.close(parent)
        assert not started
    refused = json.loads(str(caught.value))
    assert refused["code"] == refused["field"] == f"copy_{field}"
    assert refused["value"] == 0 and type(refused["value"]) is int
    assert refused["rule"] and refused["suggestion"]
    rule = f"The copy request {field} must be a list or tuple of strings."
    assert refused["rule"] == rule
    assert refused["suggestion"] == f"Pass {field} as a list or tuple of strings."
