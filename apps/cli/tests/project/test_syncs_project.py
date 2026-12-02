"""Optional sync declarations use the existing closed project format."""

from pathlib import Path

import pytest
from project_support import STACK, write

from metrics_book.project import ProjectError, load_project, schema_errors
from metrics_book.project.syncs import SyncLimits


def test_absent_and_empty_syncs_leave_format_one_unchanged(tmp_path: Path) -> None:
    write(tmp_path, "stack.yml", STACK)
    before = load_project(tmp_path)
    assert before.syncs == ()
    write(tmp_path, "syncs.yml", "version: 1\nsyncs: []\n")
    assert load_project(tmp_path) == before
    write(tmp_path, "syncs.yml", "")
    assert load_project(tmp_path) == before


@pytest.mark.parametrize(
    "text",
    [
        "version: 1\nsyncs: []\nsql: select 1",
        "version: 1\nversion: 1\nsyncs: []",
        "version: 1\nsyncs: [{name: x, classification: public}]",
    ],
)
def test_closed_schema_and_duplicate_keys(tmp_path: Path, text: str) -> None:
    write(tmp_path, "stack.yml", STACK)
    write(tmp_path, "syncs.yml", text)
    with pytest.raises(ProjectError):
        load_project(tmp_path)


def test_sync_input_link_is_refused_before_read(tmp_path: Path) -> None:
    write(tmp_path, "stack.yml", STACK)
    (tmp_path / "syncs.yml").symlink_to(tmp_path / "missing")
    with pytest.raises(ProjectError, match="regular"):
        load_project(tmp_path)


def test_limits_publish_joint_bounds() -> None:
    default = SyncLimits()
    assert (default.max_rows, default.max_bytes, default.max_requests) == (
        1000,
        262144,
        16,
    )
    assert (default.preflight_seconds, default.read_lease_seconds) == (60, 90)
    with pytest.raises(ProjectError):
        SyncLimits(max_rows=2001)
    with pytest.raises(ProjectError):
        SyncLimits(max_bytes=524289)
    with pytest.raises(ProjectError):
        SyncLimits(max_requests=33)
    with pytest.raises(ProjectError):
        SyncLimits(retry_requests=3)
    with pytest.raises(ProjectError):
        SyncLimits(timeout_seconds=100)
    with pytest.raises(ProjectError):
        SyncLimits(preflight_seconds=120, read_lease_seconds=120)
    assert SyncLimits(
        max_rows=2000,
        max_bytes=524288,
        max_requests=32,
        retry_requests=8,
        preflight_seconds=120,
        read_lease_seconds=150,
        timeout_seconds=600,
    )


def test_schema_rejects_hard_cap(tmp_path: Path) -> None:
    write(tmp_path, "stack.yml", STACK)
    write(
        tmp_path,
        "syncs.yml",
        "version: 1\nsyncs: [{name: x, limits: {max_rows: 2001}}]",
    )
    with pytest.raises(ProjectError):
        load_project(tmp_path)

    errors = schema_errors(
        {"version": 1, "syncs": [{"limits": {"max_rows": 2001}}]}, "syncs"
    )
    assert any(
        list(error.absolute_path) == ["syncs", 0, "limits", "max_rows"]
        and error.validator == "maximum"
        for error in errors
    )


def test_sync_identifier_lengths_are_bounded() -> None:
    entry = {
        "name": "x" * 256,
        "principal": "x" * 256,
        "columns": {"contact_id": "x" * 256},
    }
    errors = schema_errors({"version": 1, "syncs": [entry]}, "syncs")
    assert {
        tuple(error.absolute_path) for error in errors if error.validator == "maxLength"
    } == {
        ("syncs", 0, "name"),
        ("syncs", 0, "principal"),
        ("syncs", 0, "columns", "contact_id"),
    }
