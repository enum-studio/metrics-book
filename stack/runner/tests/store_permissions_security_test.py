"""What bootstrap does with run folders a step made under the old marts root.

The old root (mode 3770) let a step create entries of its own there. Bootstrap
removes them: the step identity empties its own folders, and the root's owner
removes the empty folders and loose entries, neither with a capability. What
stays goes to the guard. Such an entry is harmless while the kernel refuses a
step's hardlink to a file it neither owns nor can write (`fs.protected_hardlinks`);
with that off a step could link sealed inodes into one, which makes rollback and
sync reads refuse. The Docker proof on a real volume is in
jobs/store_setup_security_test.py."""

import os
from pathlib import Path

import pytest

from metrics_book_runner.store_permissions import (
    MAX_STEP_ENTRY_DEPTH,
    empty_step_entries,
    remove_emptied_step_entries,
    settle_marts_root,
)
from metrics_book_runner.store_permissions import (
    refuse_foreign_entries_without_protected_hardlinks as guard,
)


def setting(tmp_path: Path, value: str) -> str:
    path = tmp_path / "protected_hardlinks"
    path.write_text(value)
    return str(path)


@pytest.mark.parametrize("value", ["0\n", "2\n", ""])
def test_foreign_entries_refuse_start_unless_protected_hardlinks_is_one(
    tmp_path: Path, value: str
) -> None:
    root = tmp_path / "marts"
    root.mkdir()
    (root / "step_run").mkdir()
    with pytest.raises(PermissionError, match="protected_hardlinks"):
        guard(str(root), os.getuid() + 1, setting=setting(tmp_path, value))


def test_a_missing_setting_refuses_like_a_zero(tmp_path: Path) -> None:
    root = tmp_path / "marts"
    root.mkdir()
    (root / "step_run").mkdir()
    with pytest.raises(PermissionError, match="protected_hardlinks"):
        guard(
            str(root),
            os.getuid() + 1,
            setting=str(tmp_path / "absent"),
        )


def test_foreign_entries_are_allowed_where_protected_hardlinks_is_one(
    tmp_path: Path,
) -> None:
    root = tmp_path / "marts"
    root.mkdir()
    (root / "step_run").mkdir()
    assert guard(str(root), os.getuid() + 1, setting=setting(tmp_path, "1\n")) == [
        "step_run"
    ]


def test_a_root_the_owner_holds_alone_needs_no_setting(tmp_path: Path) -> None:
    root = tmp_path / "marts"
    root.mkdir()
    (root / "mine").mkdir()
    assert guard(str(root), os.getuid(), setting=str(tmp_path / "absent")) == []


def held(path: Path) -> int:
    return os.open(path, os.O_RDONLY | os.O_DIRECTORY)


def legacy_root(tmp_path: Path) -> tuple[Path, Path]:
    """A marts root holding a sealed generation outside it and a step's run folder
    with read-only, unreadable and sticky subfolders and links that point out."""
    outside = tmp_path / "sealed"
    outside.mkdir()
    (outside / "0.parquet").write_text("sealed")
    root = tmp_path / "marts"
    step = root / "step_run"
    (step / "read_only/inner").mkdir(parents=True)
    (step / "read_only/inner/file").write_text("x")
    (step / "read_only").chmod(0o500)
    (step / "locked/inner").mkdir(parents=True)
    (step / "locked/inner/file").write_text("x")
    (step / "locked").chmod(0)
    (step / "sticky").mkdir()
    (step / "sticky/file").write_text("x")
    (step / "sticky").chmod(0o1500)
    (step / "to_folder").symlink_to(outside)
    (step / "to_file").symlink_to(outside / "0.parquet")
    os.link(outside / "0.parquet", step / "hardlink")
    step.chmod(0o1500)
    (root / "loose").write_text("x")
    (root / "link_to_sealed").symlink_to(outside)
    (root / "locked_run/inner").mkdir(parents=True)
    (root / "locked_run").chmod(0)
    return root, outside


def test_bootstrap_removes_a_steps_legacy_entries_and_follows_no_link(
    tmp_path: Path,
) -> None:
    root, outside = legacy_root(tmp_path)
    descriptor = held(root)
    try:
        assert empty_step_entries(descriptor) == []
        assert os.listdir(root / "step_run") == []
        removed = remove_emptied_step_entries(descriptor, step=os.getuid())
    finally:
        os.close(descriptor)
    assert removed == ["link_to_sealed", "locked_run", "loose", "step_run"]
    assert os.listdir(root) == []
    # Nothing a link named was touched: the sealed file keeps its bytes.
    assert (outside / "0.parquet").read_text() == "sealed"
    assert (outside / "0.parquet").stat().st_nlink == 1
    assert guard(str(root), os.getuid(), setting=str(tmp_path / "absent")) == []


def test_the_owner_removes_no_folder_the_step_left_full(tmp_path: Path) -> None:
    """A step folder the step identity could not empty stays for the guard: the
    root's owner only removes empty folders, and never another owner's entries."""
    root = tmp_path / "marts"
    (root / "full").mkdir(parents=True)
    (root / "full/file").write_text("x")
    (root / "theirs").write_text("x")
    descriptor = held(root)
    try:
        assert remove_emptied_step_entries(descriptor, step=os.getuid() + 1) == []
        assert remove_emptied_step_entries(descriptor, step=os.getuid()) == ["theirs"]
    finally:
        os.close(descriptor)
    assert (root / "full/file").read_text() == "x"
    with pytest.raises(PermissionError, match="protected_hardlinks"):
        guard(str(root), os.getuid() + 1, setting=setting(tmp_path, "0\n"))


def test_a_folder_deeper_than_the_bound_is_left_for_the_guard(tmp_path: Path) -> None:
    root = tmp_path / "marts"
    deep = root / "deep"
    for level in range(MAX_STEP_ENTRY_DEPTH + 2):
        deep = deep / str(level)
    deep.mkdir(parents=True)
    descriptor = held(root)
    try:
        assert empty_step_entries(descriptor) == ["deep"]
        assert remove_emptied_step_entries(descriptor, step=os.getuid()) == []
    finally:
        os.close(descriptor)
    assert (root / "deep").is_dir()


def test_settling_refuses_what_stays_unless_protected_hardlinks_is_one(
    tmp_path: Path,
) -> None:
    """Bootstrap's last word: after removing what it can, the owner's helper still
    runs the guard on the root it holds."""
    root = tmp_path / "marts"
    (root / "full").mkdir(parents=True)
    (root / "full/file").write_text("x")
    (root / "loose").write_text("x")
    descriptor = held(root)
    try:
        with pytest.raises(PermissionError, match="protected_hardlinks"):
            settle_marts_root(
                descriptor,
                str(root),
                os.getuid() + 1,
                step=os.getuid(),
                setting=setting(tmp_path, "0\n"),
            )
        assert os.listdir(root) == ["full"]
        assert (
            settle_marts_root(
                descriptor,
                str(root),
                os.getuid() + 1,
                step=os.getuid(),
                setting=setting(tmp_path, "1\n"),
            )
            == []
        )
    finally:
        os.close(descriptor)
