import errno
import os
import signal
from pathlib import Path
from typing import Any

import pytest
from upgrade_support import snapshot

from metrics_book.output.refusal import RefusalError
from metrics_book.upgrade.files import write_changes


def test_signals_are_blocked_from_first_rename_through_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "file").write_bytes(b"old")
    replace, unlink = os.replace, os.unlink
    observations = []

    def observe_replace(source: str, target: str, **options: Any) -> None:
        observations.append(signal.pthread_sigmask(signal.SIG_BLOCK, []))
        replace(source, target, **options)

    def observe_unlink(path: str, **options: Any) -> None:
        observations.append(signal.pthread_sigmask(signal.SIG_BLOCK, []))
        unlink(path, **options)

    mask = signal.pthread_sigmask(signal.SIG_BLOCK, [])
    monkeypatch.setattr(os, "replace", observe_replace)
    monkeypatch.setattr(os, "unlink", observe_unlink)
    write_changes(tmp_path, ("file",), {"file": b"new"}, dry_run=False)
    assert observations and all(
        {signal.SIGINT, signal.SIGTERM} <= blocked for blocked in observations
    )
    assert signal.pthread_sigmask(signal.SIG_BLOCK, []) == mask
    assert (tmp_path / "file").read_bytes() == b"new"


def test_failed_staging_removes_created_folders(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = snapshot(tmp_path)

    def fail(descriptor: int) -> None:
        raise OSError(errno.ENOSPC, "disk full")

    monkeypatch.setattr(os, "fsync", fail)
    with pytest.raises(OSError, match="disk full"):
        write_changes(
            tmp_path, ("new/nested/file",), {"new/nested/file": b"new"}, dry_run=False
        )
    assert snapshot(tmp_path) == before


def test_snapshot_compares_folders_modes_and_link_targets(tmp_path: Path) -> None:
    path = tmp_path / "file"
    path.write_bytes(b"original")
    before = snapshot(tmp_path)
    path.chmod(0o600)
    assert snapshot(tmp_path) != before
    before = snapshot(tmp_path)
    (tmp_path / "empty").mkdir()
    assert snapshot(tmp_path) != before
    before = snapshot(tmp_path)
    (tmp_path / "empty").chmod(0o700)
    assert snapshot(tmp_path) != before
    path.unlink()
    path.symlink_to("missing")
    before = snapshot(tmp_path)
    path.unlink()
    path.symlink_to("other")
    assert snapshot(tmp_path) != before


def test_signal_reports_written_and_deleted_separately(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "deleted").touch()
    replace = os.replace

    def interrupt(source: str, target: str, **options: Any) -> None:
        replace(source, target, **options)
        signal.raise_signal(signal.SIGTERM)

    monkeypatch.setattr(os, "replace", interrupt)
    with pytest.raises(RefusalError) as failure:
        write_changes(
            tmp_path, ("written", "deleted"), {"written": b"new"}, dry_run=False
        )
    assert failure.value.details["written"] == ["written"]
    assert failure.value.details["deleted"] == ["deleted"]
    assert (tmp_path / "written").read_bytes() == b"new"
    assert not (tmp_path / "deleted").exists()
