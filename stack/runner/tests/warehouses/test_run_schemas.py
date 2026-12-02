import json
import os
import re
from pathlib import Path

import pytest
import yaml

from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import (
    SUPPORT_MODULES,
    WarehouseError,
    warehouse_module,
)
from metrics_book_runner.warehouses import run_schemas as runs
from metrics_book_runner.warehouses.postgres import run_schema as original_schema

A, B, C = "current", "previous", "older"
FULL = [runs.ServedRun(name, False, ("fct",)) for name in (A, B, C)]


def test_schema_names_and_support_modules() -> None:
    run_id = "0f8fad5b-d9cb-469f-a165-70867728950e"
    assert runs.run_schema(run_id) == original_schema(run_id)
    assert re.fullmatch(runs.RUN_SCHEMA, runs.run_schema(run_id))
    assert re.match(runs.RUN_SCHEMA, runs.run_schema(run_id) + "\n") is None
    with pytest.raises(WarehouseError):
        runs.run_schema("../unsafe")
    for name in ("run_schemas", "cloud_sql"):
        assert name in SUPPORT_MODULES
        with pytest.raises(WarehouseError, match="has no module"):
            warehouse_module(WarehouseConfig(name, {}))


def test_retention_and_nonempty_evidence() -> None:
    empty = [runs.ServedRun(str(i), True, ()) for i in range(4)]
    legacy = runs.ServedRun("legacy", False, ())
    assert runs.kept_after([*empty, legacy, *FULL]) == ("0", "1", "2", "legacy")
    assert runs.kept_after(FULL) == (A, B, C)
    assert runs.kept_after([]) == ()
    assert runs.newest_nonempty([*empty, legacy, *FULL]) == A
    assert runs.newest_nonempty(FULL) == B
    assert runs.newest_nonempty(FULL, skip_first=False) == A
    assert runs.newest_nonempty([legacy, *empty]) is None


@pytest.mark.parametrize(
    "history,actual,expected,result",
    [
        (FULL, A, None, (A, B)),
        (FULL, A, (A, B), (A, B)),
        (FULL, B, (A, B), (A, B)),
        (FULL[1:], B, (A, B), (A, B)),
        ([], None, None, "rollback_no_nonempty_run"),
        (FULL, None, None, "rollback_no_nonempty_run"),
        (FULL[:1], A, None, "rollback_no_nonempty_run"),
        (FULL, C, (A, B), "rollback_conflict"),
        (FULL, A, (A, "missing"), "rollback_conflict"),
        (FULL, A, (A, C), "rollback_conflict"),
        ([runs.ServedRun(A, True, ()), *FULL[1:]], A, None, (A, B)),
        ([runs.ServedRun(B, True, ())], B, (A, B), "rollback_empty_target"),
        ([runs.ServedRun(B, False, ())], B, (A, B), "rollback_empty_target"),
    ],
)
def test_check_rollback(
    history: list[runs.ServedRun],
    actual: str | None,
    expected: tuple[str, str] | None,
    result: tuple[str, str] | str,
) -> None:
    if isinstance(result, str):
        with pytest.raises(WarehouseError, match="^" + result) as error:
            runs.check_rollback(history, actual, expected)
        if result != "rollback_no_nonempty_run":
            assert str(error.value) == result
    else:
        assert runs.check_rollback(history, actual, expected) == result


def test_serving_files_are_parseable_and_replace_a_stale_link(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out = tmp_path / "config"
    source = {"connection": {"project_id": "sample"}, "type": "test", "settings": {}}
    runs.write_outbound_hosts(out, {"z.example", "a.example"})
    assert json.loads((out / "gateway/outbound_hosts.json").read_text()) == [
        "a.example",
        "z.example",
    ]
    link = out / "data_sources.yml"
    link.symlink_to("/old/config.yml")
    original_unlink, original_symlink = os.unlink, os.symlink

    def guarded_unlink(path: str | bytes | Path, *, dir_fd: int | None = None) -> None:
        assert Path(os.fsdecode(path)) != link, (
            "The served link must never disappear during replacement"
        )
        original_unlink(path, dir_fd=dir_fd)

    def guarded_symlink(
        target: str | bytes | Path,
        path: str | bytes | Path,
        target_is_directory: bool = False,
        *,
        dir_fd: int | None = None,
    ) -> None:
        assert link.is_symlink(), "The old served link must remain until the rename"
        assert Path(os.fsdecode(path)) != link, (
            "Create the replacement as a staged link"
        )
        original_symlink(
            target, path, target_is_directory=target_is_directory, dir_fd=dir_fd
        )

    monkeypatch.setattr(os, "unlink", guarded_unlink)
    monkeypatch.setattr(os, "symlink", guarded_symlink)
    for _ in range(2):
        runs.write_credentialed_data_source(
            out, source, "credentials_json", "TEST_CREDENTIALS"
        )
        template = yaml.safe_load((out / "data_sources.template.yml").read_text())
        assert template == {"data_sources": {"serve": source}}
        assert list(template["data_sources"]["serve"])[-1] == "connection"
        assert (
            out / "data_sources.credential"
        ).read_text() == "credentials_json TEST_CREDENTIALS\n"
        assert (out / "data_sources.yml").readlink() == Path(
            "/run/anfra_credentials/data_sources.yml"
        )
        assert not list(out.glob(".*.new"))
    assert next(iter(source)) == "connection"
