import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
from atomic_support import immutable

from metrics_book.output.dry_run import atomic_applied

DRIVER = r"""
import json, os, signal, sys
from pathlib import Path
from metrics_book.output.dry_run import atomic_applied
root, fault = Path(sys.argv[1]), sys.argv[2]
replace, rmdir = os.replace, os.rmdir
def plan(pending):
    (pending / "nested/empty/file").unlink()
    (pending / "z.txt").write_text("new\n")
def landed(source, target):
    result = replace(source, target)
    if Path(target) == root / "z.txt" and fault == "permission":
        (root / "nested").chmod(0o555)
    return result
def pruned(path, *args, **kwargs):
    result = rmdir(path, *args, **kwargs)
    if Path(path) == root / "nested/empty" and fault == "signal":
        os.kill(os.getpid(), signal.SIGTERM)
    return result
os.replace, os.rmdir = landed, pruned
outcome, changed = atomic_applied(root, plan)
print(json.dumps({"changed": changed}))
"""


def project(root: Path) -> Path:
    (root / "nested/empty").mkdir(parents=True)
    (root / "nested/empty/file").write_text("old\n")
    (root / "z.txt").write_text("old\n")
    return root


def test_unremovable_empty_parent_does_not_refuse_a_completed_landing(
    tmp_path: Path,
) -> None:
    root = project(tmp_path / "project")
    try:
        result = subprocess.run(
            [sys.executable, "-c", DRIVER, str(root), "permission"],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout)["changed"] == ["nested/empty/file", "z.txt"]
        assert not (root / "nested/empty/file").exists()
        assert (root / "nested/empty").is_dir()
        assert (root / "z.txt").read_text() == "new\n"
    finally:
        (root / "nested").chmod(0o755)


def test_signal_between_nested_parent_removals_cannot_leave_one_parent(
    tmp_path: Path,
) -> None:
    root = project(tmp_path / "project")
    result = subprocess.run(
        [sys.executable, "-c", DRIVER, str(root), "signal"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode in (-signal.SIGTERM, 128 + signal.SIGTERM)
    assert (root / "z.txt").read_text() == "new\n"
    assert not (root / "nested").exists()
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))


@pytest.mark.parametrize("locked", ["notes.txt", "z.txt", "nested/empty"])
def test_locked_staging_cannot_hide_landing_or_the_original_prepare_error(
    tmp_path: Path, locked: str
) -> None:
    root = project(tmp_path / "project")
    (root / "notes.txt").write_text("personal notes\n")

    def plan(pending: Path) -> None:
        (pending / "z.txt").write_text("new\n")
        (pending / "nested/empty/file").unlink()

    with immutable(root / locked):
        if locked == "notes.txt":
            assert atomic_applied(root, plan)[1] == ("nested/empty/file", "z.txt")
            assert (root / "z.txt").read_text() == "new\n"
        else:
            with pytest.raises(OSError) as failure:
                atomic_applied(root, plan)
            assert failure.value.filename == str(
                root / ("nested/empty/file" if locked == "nested/empty" else locked)
            )
            assert (root / "z.txt").read_text() == "old\n"
            assert (root / "nested/empty/file").read_text() == "old\n"
        assert tuple((root / ".metrics_book/state").glob("atomic-*"))


@pytest.mark.parametrize("mode", [0o500, 0o000])
def test_old_staging_with_read_only_folders_is_removed(
    tmp_path: Path, mode: int
) -> None:
    root = project(tmp_path / "project")
    old = root / ".metrics_book/state/atomic-abcdefgh"
    inner = old / "project/read_only"
    inner.mkdir(parents=True)
    (inner / "invented.txt").write_text("invented fixture\n")
    inner.chmod(mode)
    past = time.time() - 7200
    os.utime(old, (past, past))
    try:
        atomic_applied(root, lambda pending: (pending / "z.txt").write_text("new\n"))
        assert not old.exists()
    finally:
        if inner.exists():
            inner.chmod(0o700)
